import assert from "node:assert/strict";
import { Terminal } from "@xterm/headless";
import { applyLineInput, emptyLineEditorState, redrawToText } from "../src/lib/client/line-editor";

async function main() {
  const term = new Terminal({ cols: 12, rows: 20, allowProposedApi: true });
  const write = (text: string) => new Promise<void>((resolve) => term.write(text, resolve));
  const prompt = "$ ";
  let previous = emptyLineEditorState();
  await write(prompt);
  const run = async (input: string) => {
    const result = applyLineInput(previous, input, []);
    for (const action of result.actions) {
      if (action.kind === "redraw") {
        await write(redrawToText(prompt, action.state, term.cols, previous));
        previous = action.state;
      }
    }
    return result;
  };
  const command = "printf 'hello world from a long command'";
  const outcome = await run(command);
  assert.equal(outcome.actions.length, 1, "a paste produces one redraw");
  const text = () => Array.from({ length: 6 }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true) ?? "").join("");
  assert.equal(text(), prompt + command, "wrapped pasted command appears exactly once");
  await run("\x01");
  await run("\x0b");
  assert.equal(text().trimEnd(), prompt.trimEnd(), "deleting a wrapped line clears every old row");
  await run("echo fixed");
  assert.equal(text(), prompt + "echo fixed", "subsequent input does not leave duplicated text");
  term.dispose();
  console.log("Terminal paste rendering tests passed.");
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
