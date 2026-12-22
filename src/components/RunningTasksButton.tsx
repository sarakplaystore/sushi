"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Loader2, RotateCw, X } from "lucide-react";
import type { ConnectionCredentials, HostTask } from "@/types/connection";
import { getAuthHeaders, resolveGatewayHttpBase, type GatewaySettings } from "@/lib/client/gateway";

/**
 * One server's answer. Status 0 means the browser got none: fetch then only says "Load failed" or
 * "Failed to fetch", whether the server is offline, blocks this origin or fails the CORS preflight.
 */
async function requestTasks(base: string, init: RequestInit, cancelled: AbortSignal) {
  const request = new AbortController();
  const abort = () => request.abort();
  const timer = setTimeout(abort, 20000);
  cancelled.addEventListener("abort", abort);
  try {
    const res = await fetch(`${base}/api/ssh/tasks`, { ...init, signal: request.signal });
    const data = (await res.json().catch(() => ({}))) as { tasks?: HostTask[]; error?: string };
    if (request.signal.aborted) return { status: 0, timedOut: true };
    return { status: res.status, tasks: res.ok ? data.tasks : undefined, error: data.error };
  } catch {
    return { status: 0, timedOut: request.signal.aborted };
  } finally {
    clearTimeout(timer);
    cancelled.removeEventListener("abort", abort);
  }
}

/** Toolbar button that lists the processes running on this session's host. */
export function RunningTasksButton({ profile, gatewaySettings }: {
  profile: ConnectionCredentials;
  gatewaySettings: GatewaySettings;
}) {
  const [open, setOpen] = useState(false);
  const [tasks, setTasks] = useState<HostTask[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [showSystem, setShowSystem] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setError("");
    const apiBase = resolveGatewayHttpBase(gatewaySettings.gatewayUrl);
    const { host, port, username, authMethod, password, privateKey, passphrase } = profile;
    const init = {
      method: "POST",
      headers: getAuthHeaders(gatewaySettings),
      body: JSON.stringify({
        credentials: { host, port, username, authMethod, password, privateKey, passphrase },
      }),
    };
    // The gateway may be the only machine that can reach the host, so it goes first. If it gives no
    // answer or predates this route, list from this site instead, with a time limit of its own.
    let answer = await requestTasks(apiBase, init, controller.signal);
    let gatewayProblem = "";
    if (controller.signal.aborted) return;
    if (apiBase && (answer.status === 0 || answer.status === 404)) {
      gatewayProblem =
        answer.status === 404 ? "Update the attached gateway to list tasks."
        : answer.timedOut ? "The attached gateway took too long to answer."
        : "The attached gateway did not answer: it may be offline, out of date or blocking this site (ALLOWED_ORIGIN).";
      answer = await requestTasks("", init, controller.signal);
      if (controller.signal.aborted) return;
    }
    setLoading(false);
    if (answer.tasks) {
      setTasks(answer.tasks);
      return;
    }
    const reason =
      answer.timedOut ? "The host took too long to answer."
      : answer.status === 0 ? "Could not reach Sushi. Check your connection and try again."
      : answer.error || `HTTP ${answer.status}`;
    setError(gatewayProblem ? `${gatewayProblem} This site could not list them either: ${reason}` : reason);
  }, [gatewaySettings, profile]);

  const close = useCallback(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    setOpen(false);
    setTasks(null);
    setFilter("");
    setLoading(false);
  }, []);

  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  const query = filter.trim().toLowerCase();
  const visible = (tasks || []).filter((task) =>
    (showSystem || !task.system) &&
    (!query || `${task.name} ${task.command} ${task.user} ${task.pid}`.toLowerCase().includes(query))
  );

  return (
    <>
      <button
        type="button"
        onClick={() => { setOpen(true); void load(); }}
        className="flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-xs text-emerald-200 transition hover:bg-emerald-500/20"
        title="Show all running tasks on this server"
      >
        <Activity className="h-3.5 w-3.5" />
        <span>Running tasks</span>
      </button>

      {open && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-3"
          onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label="Running tasks"
            className="flex max-h-[90dvh] w-full max-w-4xl flex-col gap-3 rounded-2xl border border-white/10 bg-[#151b26] p-4 text-slate-100 shadow-2xl"
          >
            <div className="flex items-center gap-2">
              <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
                Running tasks · {profile.username}@{profile.host}
              </h2>
              <button type="button" onClick={() => void load()} disabled={loading} title="Refresh" aria-label="Refresh" className="p-1 text-slate-400 hover:text-white disabled:opacity-40">
                {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
              </button>
              <button type="button" onClick={close} title="Close" aria-label="Close" className="p-1 text-slate-400 hover:text-white">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="Search name, command, user or PID"
                className="min-w-0 flex-1 rounded-lg border border-white/10 bg-[#0c1017] px-2 py-1.5 text-white outline-none focus:border-sky-400"
              />
              <label className="flex items-center gap-1.5 text-slate-300">
                <input type="checkbox" checked={showSystem} onChange={(event) => setShowSystem(event.target.checked)} />
                System threads
              </label>
              {tasks && <span className="text-slate-400">{visible.length} task{visible.length === 1 ? "" : "s"}</span>}
            </div>
            {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
            {!tasks && loading && <p className="text-xs text-slate-400">Reading tasks…</p>}
            {tasks && (
              <div className="min-h-0 overflow-auto rounded-lg border border-white/10">
                <table className="w-full min-w-[520px] table-fixed text-left text-xs">
                  <thead className="sticky top-0 bg-[#0f131b] text-slate-400">
                    <tr>
                      <th className="px-2 py-1.5">Name</th>
                      <th className="w-16 px-2 py-1.5">PID</th>
                      <th className="w-20 px-2 py-1.5">User</th>
                      <th className="w-16 px-2 py-1.5">CPU %</th>
                      <th className="w-16 px-2 py-1.5">RAM %</th>
                      <th className="w-24 px-2 py-1.5">Running for</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((task) => (
                      <tr key={task.pid} className="border-t border-white/5 align-top">
                        <td className="px-2 py-1.5">
                          <div className="truncate font-semibold">{task.name}</div>
                          <div className="truncate font-mono-code text-[10px] text-slate-500" title={task.command}>{task.command}</div>
                        </td>
                        <td className="px-2 py-1.5">{task.pid}</td>
                        <td className="truncate px-2 py-1.5">{task.user}</td>
                        <td className="px-2 py-1.5">{task.cpu.toFixed(1)}</td>
                        <td className="px-2 py-1.5">{task.memory.toFixed(1)}</td>
                        <td className="px-2 py-1.5">{task.elapsed}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
