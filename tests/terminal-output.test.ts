import assert from "node:assert/strict";
import { Terminal } from "@xterm/headless";
import { writeBelowOutput, writeLogExcerpt } from "../src/lib/client/terminal-output";

async function main() {
  const makeTerm = () => new Terminal({ cols: 48, rows: 8, scrollback: 100, allowProposedApi: true });
  const write = (term: Terminal, text: string) =>
    new Promise<void>((resolve) => term.write(text, resolve));
  const allLines = (term: Terminal) => {
    const screen = term.buffer.active;
    return Array.from({ length: screen.length }, (_, i) => screen.getLine(i)?.translateToString(true) ?? "");
  };
  const viewportLines = (term: Terminal) => {
    const screen = term.buffer.active;
    return Array.from({ length: term.rows }, (_, i) => screen.getLine(screen.baseY + i)?.translateToString(true) ?? "");
  };

  // A progress display that redraws itself by moving the cursor up: Sushi's own line
  // belongs below the whole block, not wherever the cursor was left.
  {
    const term = makeTerm();
    await write(term, "build step 1\r\nbuild step 2\r\nbuild step 3");
    await write(term, "\x1b[2A\rBUILD STEP 1 DONE\r\nBUILD STEP 2");
    await writeBelowOutput(term, "command finished on the host");
    const lines = allLines(term).map((l) => l.trimEnd());
    const finishedAt = lines.findIndex((l) => l.includes("command finished on the host"));
    assert.ok(finishedAt > 0, JSON.stringify(lines));
    assert.ok(lines.slice(0, finishedAt).some((l) => l.includes("BUILD STEP 1 DONE")), JSON.stringify(lines));
    assert.ok(lines.slice(0, finishedAt).some((l) => l.includes("BUILD STEP 2")), JSON.stringify(lines));
    assert.ok(lines.slice(0, finishedAt).some((l) => l.includes("build step 3")), JSON.stringify(lines));
    term.dispose();
  }

  // A killed full-screen program: the message goes back to the normal buffer, below
  // what was there before it started.
  {
    const term = makeTerm();
    await write(term, "before the editor");
    await write(term, "\r\n\x1b[?1049hEDITOR LINE 1\r\nEDITOR LINE 2\x1b[A");
    assert.equal(term.buffer.active.type, "alternate");
    await writeBelowOutput(term, "ended · exit code unknown");
    assert.notEqual(term.buffer.active.type, "alternate");
    const lines = allLines(term).join("\n");
    assert.ok(lines.includes("before the editor"), lines);
    assert.ok(lines.includes("ended · exit code unknown"), lines);
    assert.ok(!lines.includes("EDITOR LINE 1"), lines);
    term.dispose();
  }

  // A log excerpt that does not continue the screen: it starts on a fresh screen with
  // the old content kept above in the scrollback, and its first (partial) line dropped.
  {
    const term = makeTerm();
    await write(term, "old line one\r\nold line two");
    writeLogExcerpt(term, "partial-junk\r\nlog line one\r\nlog line two");
    await write(term, "");
    const view = viewportLines(term).join("\n");
    const all = allLines(term).join("\n");
    assert.ok(view.includes("log line one"), view);
    assert.ok(view.includes("log line two"), view);
    assert.ok(!view.includes("partial-junk"), view);
    assert.ok(!view.includes("old line"), view);
    assert.ok(all.includes("old line one"), all);
    assert.ok(all.includes("old line two"), all);
    term.dispose();
  }

  console.log("terminal-output tests passed");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
