import type { IDisposable, ILink, Terminal } from "@xterm/xterm";

/** A copyable IPv4 address found on one terminal line (0-based string indexes). */
export interface CopyableIpMatch {
  ip: string;
  /** JS string index of the first IP character. */
  start: number;
  /** JS string index just past the last IP character. */
  end: number;
}

/** The slice of the xterm API this module needs (accepts the headless build too). */
export type IpLinkTerminal = Pick<Terminal, "buffer" | "element" | "registerLinkProvider">;

export function isValidIpv4(text: string): boolean {
  const parts = text.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  );
}

/**
 * Finds the IPv4 addresses on one terminal line that are worth highlighting:
 * plain addresses (the `user@host:port` banner, prompts, `ping` output, …).
 * Addresses inside a URL are skipped — the WebLinks addon owns those — and
 * version-like dotted numbers, invalid octets and sentence punctuation are
 * not mistaken for addresses.
 */
export function findCopyableIpMatches(text: string): CopyableIpMatch[] {
  const pattern = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?!\d)(?!\.\d)/g;
  const matches: CopyableIpMatch[] = [];
  for (const match of text.matchAll(pattern)) {
    const ip = match[0];
    const index = match.index;
    if (index === undefined || !isValidIpv4(ip)) continue;
    // Inside a URL token (http://10.0.0.1/…): leave it to the WebLinks addon.
    const before = text.slice(0, index);
    const tokenStart = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\t"));
    if (before.slice(tokenStart + 1).includes("://")) continue;
    matches.push({ ip, start: index, end: index + ip.length });
  }
  return matches;
}

interface IpLinkCallbacks {
  onCopy: (ip: string) => void;
  showHover: (event: MouseEvent, ip: string) => void;
  hideHover: () => void;
}

/**
 * Builds the xterm links for one buffer line (undefined when the line has no
 * IP). `bufferLineNumber` is the 1-based y xterm passes to link providers.
 */
export function buildIpLinksForLine(
  term: Pick<Terminal, "buffer">,
  bufferLineNumber: number,
  callbacks: IpLinkCallbacks
): ILink[] | undefined {
  const line = term.buffer.active.getLine(bufferLineNumber - 1);
  if (!line) return undefined;
  const matches = findCopyableIpMatches(line.translateToString(true));
  if (!matches.length) return undefined;
  return matches.map((match) => ({
    range: {
      start: { x: match.start + 1, y: bufferLineNumber },
      end: { x: match.end, y: bufferLineNumber },
    },
    text: match.ip,
    decorations: { pointerCursor: true, underline: true },
    activate: (_event, text) => {
      callbacks.onCopy(text);
    },
    hover: (event, text) => {
      callbacks.showHover(event, text);
    },
    leave: () => {
      callbacks.hideHover();
    },
  }));
}

/**
 * Highlights every bare IPv4 address in the terminal as a link; activating one
 * copies the address (the caller confirms with its own feedback). A small
 * "Click to copy …" tooltip follows the mouse while hovering.
 */
export function registerCopyableIpLinks(
  term: IpLinkTerminal,
  onCopy: (ip: string) => void
): IDisposable {
  let tooltip: HTMLDivElement | null = null;
  const hideHover = () => {
    tooltip?.remove();
    tooltip = null;
  };
  const showHover = (event: MouseEvent, ip: string) => {
    const host = term.element;
    if (!host) return;
    if (!tooltip) {
      tooltip = document.createElement("div");
      tooltip.className = "xterm-hover";
      tooltip.style.position = "absolute";
      tooltip.style.zIndex = "999";
      tooltip.style.pointerEvents = "none";
      tooltip.style.background = "#1f2937";
      tooltip.style.color = "#e5e7eb";
      tooltip.style.border = "1px solid rgba(255,255,255,0.18)";
      tooltip.style.borderRadius = "4px";
      tooltip.style.padding = "2px 6px";
      tooltip.style.fontSize = "11px";
      tooltip.style.whiteSpace = "nowrap";
      host.appendChild(tooltip);
    }
    tooltip.textContent = `Click to copy ${ip}`;
    const rect = host.getBoundingClientRect();
    tooltip.style.left = `${Math.max(0, event.clientX - rect.left)}px`;
    tooltip.style.top = `${Math.max(0, event.clientY - rect.top) + 16}px`;
  };
  const disposable = term.registerLinkProvider({
    provideLinks: (bufferLineNumber, callback) => {
      callback(buildIpLinksForLine(term, bufferLineNumber, { onCopy, showHover, hideHover }));
    },
  });
  return {
    dispose() {
      hideHover();
      disposable.dispose();
    },
  };
}
