import type { ConnectionCredentials } from "@/types/connection";
import { getAuthHeaders, resolveGatewayHttpBase, type GatewaySettings } from "./gateway";

/**
 * Client side of "is my command still running?" (`/api/ssh/exec/run`).
 *
 * A run that used No timeout keeps running on the host after the tab is closed or
 * reloaded. Its keystroke FIFO and `/tmp` log are still there, so one request answers
 * whether it is alive and returns the log tail — that is what lets a reopened session
 * (or the "go back?" prompt) show where the command got to without re-running it.
 *
 * Uses the same origin as the serverless exec and key-delivery routes, so a saved
 * gateway setting cannot redirect a run probe to a different server.
 */

export interface RunStatusResult {
  ok: boolean;
  /** The wrapper is still on the host, i.e. the command has not finished. */
  running: boolean;
  /** The output log is still readable (kept after the command ends). */
  logExists: boolean;
  logBytes: number;
  /** Part of the log as the host wrote it (may contain control sequences). */
  output: string;
  /** Position of `output` in the log, and the position to read on from (in bytes). */
  fromByte: number;
  nextByte: number;
  /** Plain-text last lines, for a one-glance preview. */
  preview: string[];
  /** Set once the command has ended by itself; a run that was cut off has none. */
  exitCode?: number;
  /** Working directory the command ended in. */
  cwd?: string;
  error?: string;
}

/** The line shown in the terminal once a command that was followed there is over. */
export function describeRunEnd(
  status: Pick<RunStatusResult, "logExists" | "exitCode">,
  runLog?: string
): string {
  if (!status.logExists) {
    return "\x1b[33m● This command is no longer running on the host, and its log is gone.\x1b[0m";
  }
  const log = runLog ? `\x1b[90m The full log is on the host: ${runLog}\x1b[0m` : "";
  if (status.exitCode === undefined) {
    return `\x1b[33m● This command was stopped before it finished.\x1b[0m${log}`;
  }
  return status.exitCode === 0
    ? `\x1b[32m● Finished on the host.\x1b[0m${log}`
    : `\x1b[31m● Finished on the host with exit code ${status.exitCode}.\x1b[0m${log}`;
}

export interface RunStatusTarget {
  credentials: ConnectionCredentials;
  keyChannel?: string;
  runLog?: string;
  tailBytes?: number;
  /** Read on from this position in the log instead of returning its tail. */
  fromByte?: number;
}

/** Never throws: a failed probe reports `ok: false` and the UI keeps its state. */
export async function fetchRunStatus(
  target: RunStatusTarget,
  settings: GatewaySettings,
  options: { timeoutMs?: number } = {}
): Promise<RunStatusResult> {
  const empty: RunStatusResult = {
    ok: false,
    running: false,
    logExists: false,
    logBytes: -1,
    output: "",
    fromByte: 0,
    nextByte: 0,
    preview: [],
  };
  if (!target.keyChannel && !target.runLog) return empty;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15000);
  try {
    const res = await fetch("/api/ssh/exec/run", {
      method: "POST",
      headers: getAuthHeaders(settings),
      signal: controller.signal,
      body: JSON.stringify({
        credentials: target.credentials,
        keyChannel: target.keyChannel,
        runLog: target.runLog,
        ...(target.tailBytes ? { tailBytes: target.tailBytes } : {}),
        ...(target.fromByte === undefined ? {} : { fromByte: target.fromByte }),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Partial<RunStatusResult> & {
      error?: string;
    };
    if (!res.ok || data.ok === false) {
      return { ...empty, error: data.error || `HTTP ${res.status}` };
    }
    return {
      ok: true,
      running: Boolean(data.running),
      logExists: Boolean(data.logExists),
      logBytes: Number(data.logBytes ?? -1),
      output: typeof data.output === "string" ? data.output : "",
      fromByte: Number(data.fromByte ?? 0),
      nextByte: Number(data.nextByte ?? 0),
      preview: Array.isArray(data.preview) ? data.preview.filter((line) => typeof line === "string") : [],
      ...(typeof data.exitCode === "number" ? { exitCode: data.exitCode } : {}),
      ...(typeof data.cwd === "string" && data.cwd ? { cwd: data.cwd } : {}),
    };
  } catch (err) {
    return {
      ...empty,
      error: err instanceof Error ? err.message : "Could not check the run on the host.",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface StopHostBackgroundResult {
  ok: boolean;
  stoppedCount: number;
  cleanedChannels: number;
  processes: string[];
  error?: string;
}

/**
 * Stops all background SSH processes and detached Sushi runs on a remote host.
 */
export async function stopHostBackgroundProcesses(
  credentials: ConnectionCredentials,
  settings: GatewaySettings,
  options: { timeoutMs?: number } = {}
): Promise<StopHostBackgroundResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000);
  try {
    const apiBase = resolveGatewayHttpBase(settings.gatewayUrl);
    const res = await fetch(
      apiBase ? `${apiBase}/api/ssh/exec/stop` : "/api/ssh/exec/stop",
      {
        method: "POST",
        headers: getAuthHeaders(settings),
        signal: controller.signal,
        body: JSON.stringify({ credentials }),
      }
    );
    const data = (await res.json().catch(() => ({}))) as Partial<StopHostBackgroundResult>;
    if (!res.ok || data.ok === false) {
      return {
        ok: false,
        stoppedCount: 0,
        cleanedChannels: 0,
        processes: [],
        error: data.error || `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      stoppedCount: Number(data.stoppedCount ?? 0),
      cleanedChannels: Number(data.cleanedChannels ?? 0),
      processes: Array.isArray(data.processes)
        ? data.processes.filter((p): p is string => typeof p === "string")
        : [],
    };
  } catch (err) {
    return {
      ok: false,
      stoppedCount: 0,
      cleanedChannels: 0,
      processes: [],
      error:
        err instanceof Error
          ? err.message
          : "Could not stop background SSH processes.",
    };
  } finally {
    clearTimeout(timer);
  }
}
