"use client";

import React, { useEffect, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { copyTextToClipboard } from "@/lib/client/clipboard";

// One command that detects the existing install method (Docker prebuilt, source
// build or Node.js), pulls the latest image or source, restarts Sushi and keeps
// the saved port, .env, vault and data — no prompts, so it works unattended
// over SSH (`curl … | bash`).
const UPGRADE_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/sarakplaystore/sushi/main/scripts/install-vps.sh | bash -s -- --upgrade --dir ~/sushi";

const methods = [
  {
    label: "Docker Compose · prebuilt image",
    command: "docker compose -f docker-compose.prebuilt.yml pull && docker compose -f docker-compose.prebuilt.yml up -d",
    note: "Use for the prebuilt Compose installation. This pulls the image before recreating the services.",
  },
  {
    label: "Docker Compose · source build",
    command: "git pull --ff-only && docker compose up -d --build",
    note: "Use for a source-built Compose installation on a clean checkout. Review local changes before updating.",
  },
  {
    label: "Node.js · source checkout",
    command: "git pull --ff-only && npm ci && npm run build",
    note: "After the build succeeds, restart Sushi using your existing service manager or startup method. Do not start a second instance on the same port.",
  },
] as const;

export function VpsUpgradeModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState<number | null>(null);
  const [copyError, setCopyError] = useState(false);
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);
  if (!isOpen) return null;

  return (
    <div className="modal-safe-area fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="vps-upgrade-title" className="max-h-full w-full max-w-2xl overflow-y-auto rounded-2xl border border-white/10 bg-[#0f131b] p-5 shadow-2xl">
        <div className="flex items-center justify-between gap-3">
          <h2 id="vps-upgrade-title" className="text-base font-semibold text-white">Upgrade Sushi on your VPS</h2>
          <button type="button" onClick={onClose} aria-label="Close upgrade guide" className="rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-white"><X className="h-4 w-4" /></button>
        </div>
        <p className="mt-3 text-sm text-slate-300">Run the command in an independent SSH session on the VPS, from your existing Sushi installation directory. This guide does not run commands automatically.</p>
        <section className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3">
          <h3 className="text-sm font-semibold text-emerald-200">One command (recommended)</h3>
          <p className="mt-1 text-xs text-slate-400">Detects your existing install method, pulls the latest image or source, restarts Sushi, and keeps your port, .env, vault and data. No port, method or domain prompts.</p>
          <div className="mt-2 flex items-start gap-2">
            <code className="min-w-0 flex-1 select-all break-all rounded-lg bg-black/30 p-2 text-xs text-slate-200">{UPGRADE_COMMAND}</code>
            <button type="button" onClick={async () => { const ok = await copyTextToClipboard(UPGRADE_COMMAND); setCopied(ok ? -1 : null); setCopyError(!ok); }} className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-2 text-xs text-slate-200 hover:bg-white/10" aria-label="Copy the one-command upgrade">
              {copied === -1 ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied === -1 ? "Copied" : "Copy"}
            </button>
          </div>
        </section>
        <p className="mt-4 rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100">Back up your encrypted vault, configuration and server data first. Restarting Sushi disconnects active terminals and shared sessions; running commands may stop. Do not remove Docker volumes. Use a maintenance window.</p>
        <div className="mt-4 space-y-4">
          <h3 className="text-sm font-semibold text-white">Or run the upgrade manually</h3>
          {methods.map((method, index) => (
            <section key={method.label} className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
              <h3 className="text-sm font-semibold text-white">{method.label}</h3>
              <p className="mt-1 text-xs text-slate-400">{method.note}</p>
              <div className="mt-2 flex items-start gap-2">
                <code className="min-w-0 flex-1 select-all break-all rounded-lg bg-black/30 p-2 text-xs text-slate-200">{method.command}</code>
                <button type="button" onClick={async () => { const ok = await copyTextToClipboard(method.command); setCopied(ok ? index : null); setCopyError(!ok); }} className="inline-flex items-center gap-1 rounded-lg border border-white/10 px-2 py-2 text-xs text-slate-200 hover:bg-white/10" aria-label={`Copy ${method.label} upgrade command`}>
                  {copied === index ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied === index ? "Copied" : "Copy"}
                </button>
              </div>
            </section>
          ))}
        </div>
        {copyError && <p role="alert" className="mt-2 text-xs text-rose-300">Copy failed. Select and copy the command manually.</p>}
        <p className="mt-4 text-xs text-slate-400">For other installation methods, custom services or an attached gateway, follow your deployment's upgrade procedure. After restarting, verify Sushi is healthy and reload this page.</p>
        <a href="https://github.com/sarakplaystore/sushi#quick-start" target="_blank" rel="noreferrer" className="mt-3 inline-block text-xs text-sky-300 underline">Installation and upgrade documentation</a>
      </div>
    </div>
  );
}
