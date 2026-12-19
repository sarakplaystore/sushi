"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

/** Keep the reveal control visible while the toolbar is collapsed. */
export function TerminalToolbar({ id, children, onToggle }: {
  id: string;
  children: ReactNode;
  onToggle?: () => void;
}) {
  const [visible, setVisible] = useState(true);
  return (
    <div className="relative min-h-11 border-b border-white/8 bg-[#0f131b] px-2.5 py-1.5 sm:px-4 sm:py-2">
      <button
        type="button"
        onClick={() => { setVisible((value) => !value); onToggle?.(); }}
        aria-expanded={visible}
        aria-controls={id}
        aria-label={visible ? "Hide terminal tools" : "Show terminal tools"}
        className="absolute bottom-1.5 right-2.5 inline-flex h-8 w-8 items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-white focus-visible:outline-2 focus-visible:outline-sky-400"
        title={visible ? "Hide terminal tools" : "Show terminal tools"}
      >
        {visible ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
      </button>
      <div id={id} className={visible ? "flex min-w-0 flex-wrap items-center justify-between gap-1.5 pr-10 sm:gap-2" : "hidden"}>
        {children}
      </div>
    </div>
  );
}
