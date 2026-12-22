import { StringDecoder } from "node:string_decoder";
import type { ClientChannel } from "ssh2";
import { NextRequest, NextResponse } from "next/server";
import type { ConnectionCredentials } from "@/types/connection";
import { shellQuote } from "@/lib/server/ssh-client";
import { acquireSsh, openExecChannel, runSshCommand, type SshLease } from "@/lib/server/ssh-pool";
import { getCorsHeaders, verifyRequestAccess } from "@/lib/server/security";
import { META_REGEX, PROMPT_HINT_RE, splitEmittable } from "@/lib/server/exec-stream";
import { pumpExecInput, readExecStart } from "@/lib/server/exec-input";
import {
  buildExecScript,
  buildKeyDeliveryScript,
  createKeyChannelPath,
  createRunLogPath,
  createSudoAnswerer,
  parseKeyDeliveryResult,
  type ExecElevation,
} from "@/lib/server/exec-script";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Long installs (`apt install docker`, `npm ci`, builds) are common in a terminal,
// so give the exec the full window the platform allows instead of cutting it at 60 s.
export const maxDuration = 300;


export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(req.headers.get("origin")),
  });
}

export async function POST(req: NextRequest) {
  const cors = getCorsHeaders(req.headers.get("origin"));
  const auth = await verifyRequestAccess(req.headers);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: 401, headers: cors });
  }

  let body: {
    credentials?: ConnectionCredentials;
    command?: string;
    cwd?: string;
    cols?: number;
    rows?: number;
    /** Run the command through sudo (used to emulate `sudo su` / `sudo <cmd>`). */
    elevate?: ExecElevation;
    /**
     * Text piped into the command's stdin once the channel is open. Lets the UI
     * re-run something that asked a question ("Do you want to continue? [Y/n]")
     * when the browser cannot stream live keystrokes.
     */
    stdin?: string;
    /**
     * Ask for a keystroke FIFO on the remote host (see `buildExecScript`). Used when
     * the browser cannot stream keystrokes into the running command: every key press
     * then arrives as its own tiny exec that writes into the FIFO, so terminal menus
     * (whiptail / debconf / ncurses) stay answerable.
     */
    keyChannel?: boolean;
    /**
     * No-timeout run (needs a key channel): the command ignores SIGHUP, so an
     * internet blip that closes this request does not kill it on the host; the
     * session is also logged to a file and the FIFO stays open for a day, so a
     * prompt like `Confirm to continue? [y/n]` can still be answered afterwards
     * via `/api/ssh/exec/keys`. The log path is returned in the `ready` event.
     */
    noTimeout?: boolean;
  };

  // Two request shapes: a plain JSON body (fire-and-run) or a streaming NDJSON body
  // that stays open and becomes the command's stdin, so prompts can be answered.
  const isStreamedBody = (req.headers.get("content-type") || "").includes(
    "application/x-ndjson"
  );
  let inputReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let inputCarry = "";

  if (isStreamedBody) {
    if (!req.body) {
      return NextResponse.json(
        { ok: false, error: "This request has no streamed body." },
        { status: 400, headers: cors }
      );
    }
    inputReader = req.body.getReader();
    try {
      const { start, carry, timedOut } = await readExecStart(inputReader);
      inputCarry = carry;
      if (timedOut) {
        void inputReader.cancel().catch(() => {});
        return NextResponse.json(
          {
            ok: false,
            error:
              "The exec request body did not arrive in time (this deployment may buffer request bodies). Retry with a plain JSON body.",
            code: "streamed_body_timeout",
          },
          { status: 408, headers: cors }
        );
      }
      if (!start) {
        void inputReader.cancel().catch(() => {});
        return NextResponse.json(
          { ok: false, error: "Streamed exec needs a {type:\"start\"} line first." },
          { status: 400, headers: cors }
        );
      }
      body = start;
    } catch {
      void inputReader.cancel().catch(() => {});
      return NextResponse.json(
        { ok: false, error: "Could not read the exec request body." },
        { status: 400, headers: cors }
      );
    }
  } else {
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { ok: false, error: "Invalid JSON payload." },
        { status: 400, headers: cors }
      );
    }
  }

  const creds = body.credentials;
  const command = body.command ?? "";
  if (!creds?.host || !creds?.username) {
    if (inputReader) void inputReader.cancel().catch(() => {});
    return NextResponse.json(
      { ok: false, error: "SSH host and username are required." },
      { status: 400, headers: cors }
    );
  }

  const cols = Math.max(40, Math.min(300, Number(body.cols || 100)));
  const rows = Math.max(10, Math.min(120, Number(body.rows || 30)));
  const cwd = body.cwd?.trim() || "";
  const noTimeout = Boolean(body.noTimeout);

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const sendEvent = (payload: Record<string, unknown>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));
        } catch {
          closed = true;
        }
      };

      // A connection handed over by the pool (no handshake) or a fresh one.
      let lease: SshLease | null = null;
      let activeChannel: ClientChannel | null = null;
      /** Keystroke FIFO of this command, so Ctrl+C can reach it (see below). */
      let keyChannelPath: string | null = null;

      /**
       * Cancels the running command without killing the connection: the next command
       * reuses it. `^C` goes to the command's terminal, or into its keystroke FIFO
       * when the command owns one, so the process stops instead of hanging around.
       */
      const onAbort = () => {
        closed = true;
        // A no-timeout run ignores SIGHUP on the host (the wrapper traps it), so we
        // only close the channel here — no Ctrl+C — and the command keeps running
        // there, still answerable through its keystroke FIFO after the reconnect.
        if (!noTimeout) {
          try {
            activeChannel?.write("\x03");
          } catch {
            // channel already gone
          }
          if (keyChannelPath && lease) {
            try {
              lease.session.client.exec(
                buildKeyDeliveryScript(keyChannelPath, "\x03"),
                () => {
                  // fire and forget: this request is already cancelled
                }
              );
            } catch {
              // connection already gone
            }
          }
        }
        try {
          activeChannel?.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", onAbort, { once: true });

      try {
        // A warm connection costs no handshake at all; the first command in a
        // session opens one, every command after it reuses it.
        lease = await acquireSsh(creds, { timeoutMs: 14000, exclusive: true });

        const keyChannel = body.keyChannel ? createKeyChannelPath() : null;
        keyChannelPath = keyChannel;
        // Created here (before the ready event) so the client learns the log path up
        // front; passed into buildExecScript so both use the same path.
        const runLog = noTimeout && keyChannel ? createRunLogPath() : null;
        sendEvent({
          type: "ready",
          fingerprint: lease.session.fingerprint,
          banner: lease.session.serverBanner,
          // How this command reached the host: reused = no SSH handshake.
          reused: lease.reused,
          connectMs: lease.connectMs,
          ...(keyChannel ? { keyChannel } : {}),
          // No-timeout runs tell the client where the session log lives, so the
          // output can still be read after the starting request died.
          ...(runLog ? { runLog } : {}),
        });

        const { script, feedPassword, ptyModes } = buildExecScript({
          command,
          cwd,
          elevate: body.elevate,
          keyChannel,
          // With a key channel the piped answer travels through the FIFO instead of
          // the SSH channel's stdin (that stdin belongs to `script(1)`, not the
          // command), so it must be part of the remote script.
          pipedInput: keyChannel ? body.stdin ?? null : null,
          noTimeout: keyChannel ? noTimeout : false,
          runLogPath: runLog,
        });

        const ptyOptions = {
          term: "xterm-256color",
          cols,
          rows,
          ...(ptyModes ? { modes: ptyModes } : {}),
        };

        await new Promise<void>((resolve) => {
          openExecChannel(lease!, creds, {
            script,
            pty: ptyOptions,
            timeoutMs: 14000,
          }).then(
            ({ channel: ch, lease: activeLease }) => {
              lease = activeLease;
              activeChannel = ch;

              let carry = "";
              let parsedMeta = false;
              // Keeps multi-byte UTF-8 characters intact across SSH packets
              const utf8 = new StringDecoder("utf8");

              const sudoAnswerer = createSudoAnswerer();
              let finished = false;
              let channelClosed = false;

              // Keystrokes from the browser become this command's stdin. With a PTY
              // allocated, SSH_MSG_CHANNEL_DATA is what a real keyboard would do, so
              // `[Y/n]`, passphrase and sudo prompts all work — and SIGINT lets
              // Ctrl+C interrupt the command instead of killing the connection.
              if (inputReader) {
                const chRef = ch;
                const writeChannel = (data: string) => {
                  try {
                    chRef.write(data);
                  } catch {
                    // channel already closed
                  }
                };
                // With a key channel the command reads the FIFO, not this SSH
                // channel's stdin, so typed input has to be written there. It rides
                // on the same connection; keys typed during a write go out together.
                let pendingKeys = "";
                let forwarding = false;
                const forwardKeys = async (path: string) => {
                  if (forwarding) return;
                  forwarding = true;
                  while (pendingKeys && !finished) {
                    const keys = pendingKeys.slice(0, 512);
                    pendingKeys = pendingKeys.slice(keys.length);
                    try {
                      const { output } = await runSshCommand(creds, {
                        script: buildKeyDeliveryScript(path, keys),
                        timeoutMs: 12000,
                        maxWaitMs: 8000,
                      });
                      // No FIFO on this host: the command reads the channel itself.
                      if (parseKeyDeliveryResult(output) === "missing") writeChannel(keys);
                    } catch {
                      // the connection dropped; the client can retry via /keys
                    }
                  }
                  forwarding = false;
                };
                void pumpExecInput(inputReader, inputCarry, {
                  onInput: (data) => {
                    if (!keyChannel) {
                      writeChannel(data);
                      return;
                    }
                    pendingKeys += data;
                    void forwardKeys(keyChannel);
                  },
                  onSignal: (signal) => {
                    if (keyChannel && signal === "INT") {
                      pendingKeys += "\x03";
                      void forwardKeys(keyChannel);
                      return;
                    }
                    try {
                      chRef.signal(signal);
                    } catch {
                      // fall back to the terminal's own interrupt character
                      try {
                        if (signal === "INT") chRef.write("\x03");
                      } catch {
                        // channel already closed
                      }
                    }
                  },
                  isClosed: () => finished || channelClosed,
                }).catch(() => {
                  // the browser closed the body (navigated away / command finished)
                });
              }

              let passwordWritten = false;
              const sendPassword = () => {
                if (!feedPassword || passwordWritten || finished) return;
                passwordWritten = true;
                try {
                  ch.write(`${feedPassword}\n`);
                } catch {
                  // channel already closed
                }
              };

              /** Answers sudo's prompt once, hiding it and the password from the stream. */
              const answerSudo = (text: string): string => {
                if (!feedPassword) return text;
                const answer = sudoAnswerer.answer(text);
                if (answer.sendPassword) sendPassword();
                if (answer.gaveUp) {
                  // sudo asked again → wrong password; fail fast instead of hanging
                  finished = true;
                  try {
                    ch.close();
                  } catch {
                    // already closed
                  }
                }
                return answer.text;
              };

              // Some sudo builds phrase the prompt differently: if nothing matched and
              // the command has not finished, answer once anyway (echo is disabled).
              const passwordFallback = feedPassword
                ? setTimeout(sendPassword, 3500)
                : null;

              // Piped stdin: written once the PTY is up, so a re-run of an interactive
              // command can answer its question without live keystrokes.
              const pipedInput =
                typeof body.stdin === "string" && body.stdin.length > 0
                  ? body.stdin.slice(0, 4096)
                  : null;
              let pipedWritten = Boolean(keyChannel);
              const writePipedInput = () => {
                if (!pipedInput || pipedWritten || finished) return;
                pipedWritten = true;
                try {
                  ch.write(pipedInput);
                } catch {
                  // channel already gone
                }
              };
              // A question probably showed up: answer it now. Otherwise answer after
              // ~1 s so slow starters (`apt` printing package lists) still get it.
              let promptAnnounced = false;
              const maybeAnswerPrompt = (text: string) => {
                if (!PROMPT_HINT_RE.test(text)) return;
                if (pipedInput) {
                  writePipedInput();
                  return;
                }
                // Let the UI show an answer bar / enable typed answers right away.
                if (!promptAnnounced && !inputReader) {
                  promptAnnounced = true;
                  sendEvent({ type: "prompt", kind: "input" });
                }
              };
              const pipedFallback = pipedInput ? setTimeout(writePipedInput, 1000) : null;

              // Without live keystrokes, a command that reads stdin would wait forever
              // (a PTY never reports EOF on its own), so stdin is closed eventually to
              // keep the terminal usable. The window matters: the user needs time to
              // type an answer, which Sushi replays by re-running the command with that
              // answer piped in. A piped answer only needs a moment; an unanswerable
              // prompt gets a generous grace period instead of being killed instantly.
              // A no-timeout command waits at its prompt forever — never send the
              // Ctrl-D that would close stdin and abort e.g. an installer's [y/n].
              const stdinCloseTimer =
                noTimeout || inputReader || feedPassword
                  ? null
                  : setTimeout(() => {
                      if (finished) return;
                      writePipedInput();
                      try {
                        // Ctrl-D: in a PTY that means "end of input", so a blocked
                        // `read` returns immediately (channel.close() would kill the
                        // command's output too).
                        ch.write("\x04");
                      } catch {
                        // channel already gone
                      }
                    }, pipedInput ? 2500 : 20000);

              const flushText = (text: string) => {
                if (!text) return;
                sendEvent({
                  type: "data",
                  data: Buffer.from(text, "utf8").toString("base64"),
                });
              };

              ch.on("data", (chunk: Buffer) => {
                maybeAnswerPrompt(chunk.toString("utf8"));
                carry += utf8.write(chunk);
                const match = META_REGEX.exec(carry);
                if (match) {
                  const before = carry.slice(0, match.index);
                  const after = carry.slice(match.index + match[0].length);
                  flushText(answerSudo(before));
                  parsedMeta = true;
                  sendEvent({
                    type: "meta",
                    exitCode: Number(match[1] || 0),
                    cwd: match[2] || cwd || "~",
                  });
                  carry = after;
                } else {
                  // Emit everything except a tail that may be a split META marker
                  const [emitPart, held] = splitEmittable(carry);
                  carry = held;
                  flushText(answerSudo(emitPart));
                }
              });

              ch.stderr.on("data", (chunk: Buffer) => {
                sendEvent({
                  type: "data",
                  data: chunk.toString("base64"),
                });
              });

              ch.on("close", (code: number | null) => {
                finished = true;
                channelClosed = true;
                if (inputReader) void inputReader.cancel().catch(() => {});
                if (passwordFallback) clearTimeout(passwordFallback);
                if (pipedFallback) clearTimeout(pipedFallback);
                if (stdinCloseTimer) clearTimeout(stdinCloseTimer);
                carry += utf8.end();
                if (carry) {
                  const match = META_REGEX.exec(carry);
                  if (match) {
                    flushText(answerSudo(carry.slice(0, match.index)));
                    parsedMeta = true;
                    sendEvent({
                      type: "meta",
                      exitCode: Number(match[1] ?? code ?? 0),
                      cwd: match[2] || cwd || "~",
                    });
                  } else {
                    flushText(carry);
                  }
                  carry = "";
                }
                if (!parsedMeta) {
                  sendEvent({
                    type: "meta",
                    exitCode: code ?? 0,
                    cwd: cwd || "~",
                  });
                }
                resolve();
              });
            },
            (err: Error) => {
              // The channel could not be opened on a fresh connection either.
              sendEvent({
                type: "error",
                message: err?.message || "SSH execution failed.",
              });
              resolve();
            }
          );
        });
      } catch (err) {
        sendEvent({
          type: "error",
          message: err instanceof Error ? err.message : "SSH execution failed.",
        });
      } finally {
        req.signal.removeEventListener("abort", onAbort);
        // Give the connection back instead of closing it: the next command in this
        // session (and the next keystroke) runs without a new SSH handshake.
        lease?.release();
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        }
      }
    },
  });

  return new NextResponse(stream, {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
