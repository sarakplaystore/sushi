/**
 * Helpers for the serverless SSH exec stream (`/api/ssh/exec`).
 *
 * Every command is wrapped so the remote shell prints an OSC marker with the exit
 * code and working directory when it finishes:
 *   "\n" ESC "]777;SUSHI_META;<exit>;<pwd>" BEL
 */
export const META_REGEX = /\r?\n?\x1b\]777;SUSHI_META;(-?\d+);([^\x07]*)\x07/;
export const META_PREFIX = "\x1b]777;SUSHI_META;";

/**
 * Printed by a no-timeout run right before it starts to show its run log: every byte
 * after it is a byte of that log (see `buildDetachedRunner`).
 */
export const RUN_LOG_MARKER = "\x1b]777;SUSHI_LOG\x07";

/**
 * Splits buffered output into the part that is safe to send now and a tail that
 * must be held back because it could still turn into a (possibly packet-split)
 * marker. Only a genuine marker prefix — plus the line break the marker
 * regex swallows — is held, so short prompts such as "[sudo] password for user: "
 * or "Continue? [Y/n] " reach the browser immediately instead of being stuck in
 * the buffer while the command waits.
 */
export function splitEmittable(buffer: string): [emit: string, hold: string] {
  let holdFrom = buffer.length;
  const esc = buffer.lastIndexOf("\x1b");
  if (esc !== -1) {
    const tail = buffer.slice(esc);
    const couldBeMarker =
      META_PREFIX.startsWith(tail) ||
      RUN_LOG_MARKER.startsWith(tail) ||
      (tail.startsWith(META_PREFIX) && !tail.includes("\x07"));
    if (couldBeMarker) holdFrom = esc;
  }
  if (holdFrom > 0 && buffer[holdFrom - 1] === "\n") holdFrom--;
  if (holdFrom > 0 && buffer[holdFrom - 1] === "\r") holdFrom--;
  return [buffer.slice(0, holdFrom), buffer.slice(holdFrom)];
}

/** Length of `bytes` without a last UTF-8 character that has only arrived in part. */
export function completeUtf8Length(bytes: Uint8Array): number {
  const end = bytes.length;
  for (let back = 1; back <= Math.min(3, end); back += 1) {
    const byte = bytes[end - back];
    if (byte < 0x80) return end;
    if (byte >= 0xc0) {
      const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : 2;
      return needed > back ? end - back : end;
    }
  }
  return end;
}

/** A piece of a command's output: something to show, or the marker at its end. */
export type ExecOutputPart =
  | {
      type: "data";
      /** One character per byte (latin1), so that no byte is lost or counted twice. */
      bytes: string;
      /** Position in the run log right after these bytes, or -1 outside that log. */
      logBytes: number;
    }
  | { type: "meta"; exitCode: number; cwd: string };

/**
 * Takes the markers out of a command's raw output and keeps count of how much of the run
 * log it contained. The count is what lets the browser carry on reading that log at the
 * very next byte when the request ends before the command does.
 */
export function createExecOutputReader() {
  let carry = "";
  let logBytes = -1;

  const data = (bytes: string): ExecOutputPart[] => {
    if (!bytes) return [];
    if (logBytes >= 0) logBytes += bytes.length;
    return [{ type: "data", bytes, logBytes }];
  };

  const takeMarkers = (): ExecOutputPart[] => {
    const parts: ExecOutputPart[] = [];
    const logStart = logBytes < 0 ? carry.indexOf(RUN_LOG_MARKER) : -1;
    if (logStart !== -1) {
      parts.push(...data(carry.slice(0, logStart)));
      carry = carry.slice(logStart + RUN_LOG_MARKER.length);
      logBytes = 0;
    }
    const match = META_REGEX.exec(carry);
    if (match) {
      parts.push(...data(carry.slice(0, match.index)));
      if (logBytes >= 0) logBytes += match[0].length;
      parts.push({
        type: "meta",
        exitCode: Number(match[1]),
        cwd: Buffer.from(match[2], "latin1").toString("utf8"),
      });
      carry = carry.slice(match.index + match[0].length);
    }
    return parts;
  };

  return {
    /** The output is the run log, so the command does not depend on this connection. */
    get followsLog(): boolean {
      return logBytes >= 0;
    },
    push(chunk: Buffer): ExecOutputPart[] {
      carry += chunk.toString("latin1");
      const parts = takeMarkers();
      // Emit everything except a tail that may be a split marker or a split character.
      let [emit, held] = splitEmittable(carry);
      if (!held) {
        const complete = completeUtf8Length(Buffer.from(emit, "latin1"));
        held = emit.slice(complete);
        emit = emit.slice(0, complete);
      }
      carry = held;
      parts.push(...data(emit));
      return parts;
    },
    /** What is left when the channel closes. */
    end(): ExecOutputPart[] {
      const parts = takeMarkers();
      parts.push(...data(carry));
      carry = "";
      return parts;
    },
  };
}

/**
 * Output that usually means a command is sitting on a question it wants answered
 * (`[Y/n]`, `(yes/no)`, a password prompt at the end of the line). Used to offer the
 * user an answer affordance and to replay a typed answer into a re-run command.
 */
export const PROMPT_HINT_RE =
  /\[[Yy]\/[Nn]\]|\(yes\/no\)|\[[Yy]\/N\]|\[y\/N\]|password[^\n]{0,30}:\s*$/i;
