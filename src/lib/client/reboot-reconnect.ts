/** Conservative command recognition: do not treat compound or delayed commands as a reboot. */
const REBOOT_COMMANDS = [
  "reboot", "sudo reboot", "/sbin/reboot", "sudo /sbin/reboot",
  "systemctl reboot", "sudo systemctl reboot",
  "shutdown -r now", "sudo shutdown -r now",
];
export const REBOOT_RECONNECT_WINDOW_MS = 120_000;

export function isRebootCommand(command: string): boolean {
  return REBOOT_COMMANDS.includes(command.trim().replace(/\s+/g, " "));
}

/** Observe simple PTY input without retaining arbitrary commands or passwords. */
export class RebootInputTracker {
  private candidate = "";
  private invalid = false;

  feed(data: string): boolean {
    let reboot = false;
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") {
        if (!this.invalid && isRebootCommand(this.candidate)) reboot = true;
        this.candidate = "";
        this.invalid = false;
      } else if (ch === "\x03") {
        this.candidate = "";
        this.invalid = false;
      } else if (ch === "\x7f" || ch === "\b") {
        if (!this.invalid) this.candidate = this.candidate.slice(0, -1);
      } else if (!this.invalid) {
        const next = this.candidate + ch;
        if (REBOOT_COMMANDS.some((command) => command.startsWith(next))) this.candidate = next;
        else { this.candidate = ""; this.invalid = true; }
      }
    }
    return reboot;
  }
}
