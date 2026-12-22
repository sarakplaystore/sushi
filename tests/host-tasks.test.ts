import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildHostTaskStopScript, buildHostTasksScript, parseHostTaskStopOutput, parseHostTasksOutput, taskName } from "../src/lib/server/host-tasks";
import { criticalHostTaskReason } from "../src/lib/client/host-task-safety";

assert.equal(taskName("bash", "bash ./install.sh --yes"), "install.sh");
assert.equal(taskName("bash", "bash -c echo hi"), "bash");
assert.equal(taskName("node", "node /srv/app/server.js"), "server.js");
assert.equal(taskName("tmux: server", "tmux new -d"), "tmux: server");
assert.equal(taskName("containerd-shim", "/usr/bin/containerd-shim-runc-v2 -id a"), "containerd-shim-runc-v2");
assert.throws(() => parseHostTasksOutput("sh: ps: not found"));

// ---- strict protection: core system tasks must never be terminable here --------
const sampleTask = (over: Partial<Parameters<typeof criticalHostTaskReason>[0]> = {}) => ({
  pid: 4242,
  name: "example",
  command: "/usr/bin/example",
  user: "ubuntu",
  system: false,
  ...over,
});
assert.match(
  criticalHostTaskReason(sampleTask({ name: "sshd", command: "sshd: ubuntu [priv]", user: "root" })) || "",
  /lock you out/,
  "sshd is protected (killing it severs the session)",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "dockerd", command: "/usr/bin/dockerd --group docker", user: "root" })) || "",
  /container/,
  "the container runtime is protected",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "containerd-shim-runc-v2", command: "/usr/bin/containerd-shim-runc-v2 -id abc", user: "root" })) || "",
  /container/,
  "container shims are protected with the runtime",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "systemd-journald", command: "/lib/systemd/systemd-journald", user: "root" })) || "",
  /whole system/,
  "systemd core units are protected",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "unity-greeter", command: "/usr/sbin/unity-greeter", user: "lightdm" })) || "",
  /desktop/,
  "the display manager is protected",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "multipathd", command: "/sbin/multipathd -d -s", user: "root" })) || "",
  /storage/,
  "storage services are protected",
);
assert.match(
  criticalHostTaskReason(sampleTask({ name: "NetworkManager", command: "/usr/sbin/NetworkManager --no-daemon", user: "root" })) || "",
  /networking/,
  "networking services are protected",
);
assert.match(criticalHostTaskReason(sampleTask({ pid: 1, name: "systemd" })) || "", /init system/, "PID 1 is protected");
assert.match(
  criticalHostTaskReason(sampleTask({ name: "[kworker/0:1H]", command: "[kworker/0:1H]", system: true })) || "",
  /kernel\/OS thread/,
  "kernel threads are protected",
);
// Ordinary (even root-owned) workloads stay terminable: protection is about
// the host's core, not about making the list read-only.
for (const ordinary of [
  sampleTask({ name: "myst", command: "/usr/bin/myst --config-dir=/var/lib/mysterium-node", user: "root" }),
  sampleTask({ name: "cloudflared", command: "/usr/bin/cloudflared tunnel run --token x", user: "root" }),
  sampleTask({ name: "p2pclient", command: "p2pclient -l user@example.com", user: "root" }),
  sampleTask({ name: "server.js", command: "node server.js" }),
  sampleTask({ name: "worker", command: "python3 worker.py" }),
]) {
  assert.equal(criticalHostTaskReason(ordinary), null, `${ordinary.name} is an ordinary task and stays terminable`);
}

// The parser flags protected rows (with the strict reason) for the dialog/route.
const synthetic = [
  "SUSHI_TASK_SELF=9999",
  "SUSHI_TASK_NAMES",
  " 1 systemd",
  " 420 systemd-journald",
  " 2422 dockerd",
  " 976074 sshd",
  " 42 node",
  "SUSHI_TASK_ROWS",
  " 1 0 root 0.0 0.1 3-13:41:00 /lib/systemd/systemd",
  " 420 1 root 0.0 1.8 3-13:41:33 /lib/systemd/systemd-journald",
  " 2422 1 root 0.2 3.7 3-13:38:58 /usr/bin/dockerd --group docker",
  " 976074 1090 root 2.0 0.9 00:01 sshd: ubuntu [priv]",
  " 42 1 ubuntu 1.0 2.0 01:00 node server.js",
  "SUSHI_TASK_END",
].join("\n");
const parsed = parseHostTasksOutput(synthetic);
assert.equal(parsed.find((t) => t.pid === 1)?.critical, true, "PID 1 flagged critical");
assert.equal(parsed.find((t) => t.pid === 2422)?.critical, true, "dockerd flagged critical");
assert.match(parsed.find((t) => t.pid === 2422)?.criticalReason || "", /container/, "dockerd carries its strict reason");
assert.equal(parsed.find((t) => t.pid === 976074)?.critical, true, "the sshd session process is flagged critical");
assert.equal(parsed.find((t) => t.pid === 42)?.critical, undefined, "an ordinary app is not flagged");

// The stop route refuses protected tasks on the fresh listing, before any stop script runs.
const route = readFileSync(resolve(process.cwd(), "src/app/api/ssh/tasks/route.ts"), "utf8");
const criticalCheck = route.indexOf("current.critical");
assert.ok(criticalCheck > 0, "the stop route checks the protected flag");
assert.ok(criticalCheck < route.indexOf("buildHostTaskStopScript(pid)"), "the refusal happens before the stop script is built/run");

// Against this machine's real `ps`: our own process is listed, the listing is not.
const tasks = parseHostTasksOutput(execFileSync("sh", ["-c", buildHostTasksScript()], { encoding: "utf8" }));
assert.ok(tasks.some((task) => task.pid === process.pid && task.name && task.user));
assert.ok(!tasks.some((task) => task.command.startsWith("sh -c echo \"SUSHI_TASK_SELF")));
assert.ok(!tasks.some((task) => task.command.startsWith("ps -A")));
assert.ok(!tasks.some((task) => task.command.startsWith("cut -c1-600")));

console.log("host-tasks tests passed");

// ---- terminating a task ---------------------------------------------------
assert.throws(() => buildHostTaskStopScript(1), "PID 1 is never a stoppable task");
assert.throws(() => buildHostTaskStopScript(0));
assert.throws(() => buildHostTaskStopScript(2.5));
assert.deepEqual(
  parseHostTaskStopOutput("SUSHI_TASK_STOPPED pid=42 count=3 left=0", 42),
  { pid: 42, ok: true, signalled: 3, reason: "", left: 0 },
);
assert.equal(parseHostTaskStopOutput("SUSHI_TASK_STOP_ERROR pid=42 reason=refused", 42).reason, "refused");
assert.equal(parseHostTaskStopOutput("unrelated output", 42).reason, "failed", "no marker is a failure, not a silent success");

void (async () => {
  const runStop = (pid: number) =>
    execFileSync("sh", ["-c", buildHostTaskStopScript(pid)], { encoding: "utf8" });
  const stateOf = (pid: number) => {
    try {
      return execFileSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  const waitGone = async (pid: number) => {
    for (let i = 0; i < 50; i++) {
      const state = stateOf(pid);
      if (!state || state.includes("Z")) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };

  // Never the session running the script (this test process is its ancestor)…
  assert.equal(parseHostTaskStopOutput(runStop(process.pid), process.pid).reason, "refused");
  // …and a PID that is not there is reported, not invented.
  assert.equal(parseHostTaskStopOutput(runStop(4194303), 4194303).reason, "not-running");

  // A real tree (sh -> sleep): stopping the parent takes the child with it.
  const tree = spawn("sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
  try {
    const treePid = tree.pid!;
    await new Promise((resolve) => setTimeout(resolve, 300));
    const childPid = Number(execFileSync("pgrep", ["-P", String(treePid), "sleep"], { encoding: "utf8" }).trim());
    assert.ok(childPid > 0, "the tree has its sleep child");
    const result = parseHostTaskStopOutput(runStop(treePid), treePid);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.signalled >= 2, `expected the whole tree signalled, got ${result.signalled}`);
    assert.ok(await waitGone(childPid), "the child sleep is gone too");
    assert.ok(await waitGone(treePid), "the parent sh is gone");
  } finally {
    try { tree.kill("SIGKILL"); } catch { /* already gone */ }
  }
  console.log("host-tasks stop tests passed");
})().catch((error) => { console.error(error); process.exitCode = 1; });
