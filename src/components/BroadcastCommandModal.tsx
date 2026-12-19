"use client";

import { useEffect, useState } from "react";
import type { SessionTab } from "@/types/connection";

/** Select explicit session IDs, not host names: a host can have several shells. */
export function BroadcastCommandModal({ open, tabs, onClose, onSend }: {
  open: boolean;
  tabs: SessionTab[];
  onClose: () => void;
  onSend: (command: string, tabIds: string[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [command, setCommand] = useState("");
  useEffect(() => {
    if (open) { setSelected([]); setCommand(""); }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [open, onClose]);
  if (!open) return null;
  const sshTabs = tabs.filter((tab) => tab.protocol === "ssh");
  const currentSelected = selected.filter((id) => sshTabs.some((tab) => tab.id === id));
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="broadcast-title" className="flex max-h-[90dvh] w-full max-w-lg flex-col rounded-2xl border border-white/10 bg-[#151b26] p-5 text-slate-100 shadow-2xl">
        <h2 id="broadcast-title" className="text-base font-semibold">Broadcast command</h2>
        <p className="mt-2 text-xs leading-relaxed text-slate-300">Select the SSH sessions to receive this command. It is sent immediately and may run in an active program or shell.</p>
        <div className="mt-4 flex items-center justify-between gap-2">
          <span className="text-sm font-medium">SSH sessions ({currentSelected.length} selected)</span>
          <button type="button" className="text-xs text-sky-300 hover:text-sky-200" onClick={() => setSelected(currentSelected.length === sshTabs.length ? [] : sshTabs.map((tab) => tab.id))}>
            {sshTabs.length > 0 && currentSelected.length === sshTabs.length ? "Clear selection" : "Select all"}
          </button>
        </div>
        <div className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-lg border border-white/10 p-2">
          {sshTabs.length === 0 && <p className="p-2 text-xs text-slate-400">No open SSH sessions.</p>}
          {sshTabs.map((tab) => (
            <label key={tab.id} className="flex cursor-pointer items-start gap-3 rounded-lg p-2 hover:bg-white/5">
              <input type="checkbox" className="mt-1 accent-[#ff6b57]" checked={currentSelected.includes(tab.id)} onChange={(event) => { const checked = event.target.checked; setSelected((previous) => checked ? [...previous.filter((id) => id !== tab.id), tab.id] : previous.filter((id) => id !== tab.id)); }} />
              <span className="min-w-0"><span className="block break-words text-sm font-medium">{tab.title}</span><span className="block break-all text-xs text-slate-400">{tab.profile.username}@{tab.profile.host}:{tab.profile.port}</span></span>
            </label>
          ))}
        </div>
        <label htmlFor="broadcast-command" className="mt-4 text-sm font-medium">Command</label>
        <textarea id="broadcast-command" rows={3} value={command} onChange={(event) => setCommand(event.target.value)} placeholder="Enter a command" className="mt-2 w-full resize-y rounded-lg border border-white/10 bg-[#0c1017] p-2 font-mono text-sm text-white outline-none focus:border-sky-400" />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-white/10 px-3 py-2 text-sm text-slate-300 hover:bg-white/5">Cancel</button>
          <button type="button" disabled={!command.trim() || currentSelected.length === 0} onClick={() => onSend(command.trim(), currentSelected)} className="rounded-lg bg-[#ff6b57] px-3 py-2 text-sm font-medium text-white hover:bg-[#ff7f6e] disabled:cursor-not-allowed disabled:opacity-40">Send to {currentSelected.length} session{currentSelected.length === 1 ? "" : "s"}</button>
        </div>
      </section>
    </div>
  );
}
