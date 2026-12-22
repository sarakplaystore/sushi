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

  // The run log is flushed live, so a resumed session shows the question and echo.
  const run = buildExecScript({
    command: "./install.sh",
    keyChannel: "/tmp/.sushi-keys-0123456789abcdef01",
    noTimeout: true,
  });
  assert.match(run.script, /script -q -f -c /);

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
