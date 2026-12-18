import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isRebootCommand, RebootInputTracker } from "../src/lib/client/reboot-reconnect";

for (const command of ["reboot", "sudo reboot", "systemctl reboot", "sudo shutdown -r now", "/sbin/reboot"]) {
  assert(isRebootCommand(command));
  const tracker = new RebootInputTracker();
  for (const ch of command) assert.equal(tracker.feed(ch), false);
  assert.equal(tracker.feed("\r"), true);
}
for (const command of ["exit", "echo reboot", "reboot; exit", "shutdown -r +5", "sudo reboot --help"]) {
  assert.equal(isRebootCommand(command), false);
  assert.equal(new RebootInputTracker().feed(`${command}\r`), false);
}
const tracker = new RebootInputTracker();
assert.equal(tracker.feed("rebooX\x7ft\r"), false); // ambiguous edits fail closed
assert.equal(tracker.feed("reboox\x03reboot\r"), true);
assert.equal(tracker.feed("sudo reboot\r\n"), true);
assert.equal(tracker.feed("password\r"), false);
const source = readFileSync("src/components/SshTerminalSession.tsx", "utf8");
assert.match(source, /canAutoResume \|\| \(!heldId && rebootPending\(\)\)/);
assert.match(source, /msg.code === "RESUME_NOT_FOUND" && rebootPending\(\)/);
assert.match(source, /forgotten && rebootPending\(\)/);
assert.match(source, /isRebootCommand\(rawCmd\) && result.exitCode === 0/);
assert.match(source, /if \(retryIn === null\) return/);
console.log("Reboot reconnect tests passed.");
