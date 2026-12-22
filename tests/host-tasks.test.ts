import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { buildHostTaskStopScript, buildHostTasksScript, parseHostTaskStopOutput, parseHostTasksOutput, taskName } from "../src/lib/server/host-tasks";

assert.equal(taskName("bash", "bash ./install.sh --yes"), "install.sh");
assert.equal(taskName("bash", "bash -c echo hi"), "bash");
assert.equal(taskName("node", "node /srv/app/server.js"), "server.js");
assert.equal(taskName("tmux: server", "tmux new -d"), "tmux: server");
assert.equal(taskName("containerd-shim", "/usr/bin/containerd-shim-runc-v2 -id a"), "containerd-shim-runc-v2");
assert.throws(() => parseHostTasksOutput("sh: ps: not found"));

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
