import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createKeyBatcher } from "../src/lib/client/exec-keys";
import { buildExecScript } from "../src/lib/server/exec-script";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // Keys typed while a delivery is in flight go out together, in order.
  const sent: string[] = [];
  let release = () => {};
  const batcher = createKeyBatcher((keys) => {
    sent.push(keys);
    return new Promise<void>((resolve) => (release = resolve));
  }, 5);
  batcher.push("a");
  await sleep(20);
  for (const ch of "bcd") batcher.push(ch);
  batcher.push("\r");
  batcher.flushNow();
  assert.deepEqual(sent, ["a"], "only one request at a time");
  release();
  await sleep(0);
  assert.deepEqual(sent, ["a", "bcd\r"]);
  release();

  // Continuous typing must not postpone delivery forever.
  const steady: string[] = [];
  const steadyBatcher = createKeyBatcher((keys) => void steady.push(keys), 20);
  for (let i = 0; i < 12; i += 1) {
    steadyBatcher.push("x");
    await sleep(5);
  }
  assert.ok(steady.length >= 2);
  steadyBatcher.dispose();

  // A long paste is split to fit the route's limit instead of being truncated.
  const pasted: string[] = [];
  const pasteBatcher = createKeyBatcher((keys) => void pasted.push(keys));
  pasteBatcher.push("y".repeat(1200));
  pasteBatcher.flushNow();
  assert.deepEqual(pasted.map((part) => part.length), [512, 512, 176]);

  // A no-timeout run is detached from the request's terminal and writes its own log:
  // it must not hand on a hangup, and it must not park a writer for a day.
  const run = buildExecScript({
    command: "./install.sh",
    keyChannel: "/tmp/.sushi-keys-0123456789abcdef01",
    noTimeout: true,
  });
  assert.equal(run.keyChannel, "/tmp/.sushi-keys-0123456789abcdef01");
  assert.match(run.runLog || "", /^\/tmp\/\.sushi-run-[0-9a-f]+\.log$/);
  assert.match(run.script, /setsid setsid/);
  assert.match(run.script, /SUSHI_LOG/);
  assert.match(run.script, /tail -c \+1/);
  assert.ok(!/sleep 86400/.test(run.script), "no day-long FIFO writer");
  assert.ok(!/tail -n \+1 -F/.test(run.script), "no tail variant that can drop the end of the log");

  // A followed run receives the keyboard; vercel.json must not cap the exec route.
  const session = readFileSync("src/components/SshTerminalSession.tsx", "utf8");
  assert.match(session, /followingRunRef\.current && keyChannelRef\.current\) \{\s*queueChannelKeysRef/);
  assert.equal(JSON.parse(readFileSync("vercel.json", "utf8")).functions, undefined);

  console.log("exec-keys tests passed");
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
