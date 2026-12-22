import type { Terminal } from "@xterm/xterm";

type OutputTerminal = Pick<Terminal, "buffer" | "rows" | "write">;

/**
 * Writes a line of Sushi's own below everything a command has drawn so far.
 *
 * Progress displays (Docker, npm) move the cursor up to redraw themselves, and a command
 * that is stopped half-way leaves the cursor there, usually hidden. Written at the cursor,
 * the line would end up in the middle of that display.
 */
export function writeBelowOutput(term: OutputTerminal, text: string): Promise<void> {
  return new Promise((resolve) => {
    // The callback runs once everything written before this has been drawn.
    term.write("", () => {
      const screen = term.buffer.active;
      let move = "";
      if (screen.type === "alternate") {
        move = "\x1b[?1049l\r\n"; // leave the full-screen program that was killed
      } else {
        const isBlank = (row: number) =>
          !screen.getLine(row)?.translateToString(true).trim();
        const cursor = screen.baseY + screen.cursorY;
        let last = screen.length - 1;
        while (last > cursor && isBlank(last)) last -= 1;
        if (last > cursor) move = `\x1b[${last - cursor}B`;
        move += isBlank(last) ? "\r" : "\r\n";
      }
      term.write(`${move}\x1b[0m\x1b[?25h${text}`, resolve);
    });
  });
}

/**
 * Shows a part of a run log that does not follow on from what is on the screen.
 *
 * It starts on an empty screen, with everything above kept in the scrollback: a progress
 * display that is cut in the middle first moves up by lines that are not there, and would
 * overwrite what stands above it.
 */
export function writeLogExcerpt(term: OutputTerminal, text: string): void {
  const firstLine = text.indexOf("\n") + 1;
  term.write(`${"\r\n".repeat(term.rows)}\x1b[H${text.slice(firstLine)}`);
}
