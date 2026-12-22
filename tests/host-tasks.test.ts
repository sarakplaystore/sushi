import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { buildHostTasksScript, parseHostTasksOutput, taskName } from "../src/lib/server/host-tasks";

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
