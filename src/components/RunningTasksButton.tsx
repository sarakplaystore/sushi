"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Loader2, RotateCw, X } from "lucide-react";
import type { ConnectionCredentials, HostTask } from "@/types/connection";
import { getAuthHeaders, resolveGatewayHttpBase, type GatewaySettings } from "@/lib/client/gateway";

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
    const timer = setTimeout(() => controller.abort(), 20000);
    setLoading(true);
    setError("");
    try {
      const apiBase = resolveGatewayHttpBase(gatewaySettings.gatewayUrl);
      const { host, port, username, authMethod, password, privateKey, passphrase } = profile;
      const res = await fetch(`${apiBase}/api/ssh/tasks`, {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        signal: controller.signal,
        body: JSON.stringify({
          credentials: { host, port, username, authMethod, password, privateKey, passphrase },
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { tasks?: HostTask[]; error?: string };
      if (!res.ok || !data.tasks) {
        throw new Error(
          data.error ||
            (res.status === 404 && apiBase ? "Update the attached gateway to list tasks." : `HTTP ${res.status}`)
        );
      }
      if (requestRef.current === controller) setTasks(data.tasks);
    } catch (err) {
      if (requestRef.current !== controller) return;
      setError(controller.signal.aborted ? "The host took too long to answer." : (err as Error).message);
    } finally {
      clearTimeout(timer);
      if (requestRef.current === controller) setLoading(false);
    }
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
