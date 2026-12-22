/**
 * Behind the "Running tasks" button: lists the processes of an SSH host and,
 * on request, terminates one task (see the stop script at the bottom).
 *
 * Listing is read-only, no root. `comm` can contain spaces ("tmux: server"), so it is listed
 * on its own and joined to the other columns by PID. Linux procps and macOS / BSD
 * `ps` both accept these options.
 */
import type { HostTask } from "@/types/connection";
import { criticalHostTaskReason } from "@/lib/client/host-task-safety";

const NAMES = "SUSHI_TASK_NAMES";
const ROWS = "SUSHI_TASK_ROWS";
const END = "SUSHI_TASK_END";
export const MAX_TASKS = 1500;

export function buildHostTasksScript(): string {
  return [
    // `exec sh -c` is not used: $$ must stay the PID of this listing so it can be hidden.
    'echo "SUSHI_TASK_SELF=$$"',
    `echo ${NAMES}`,
    "ps -A -o pid= -o comm= 2>/dev/null",
    `echo ${ROWS}`,
    `ps -A -ww -o pid= -o ppid= -o user= -o pcpu= -o pmem= -o etime= -o args= 2>/dev/null | cut -c1-600`,
    `echo ${END}`,
  ].join("\n");
}

/** Interpreters whose script says more about the task than their own name. */
const INTERPRETER_RE = /^-?(?:ba|da|z|k|a)?sh$|^(?:python[\d.]*|node|nodejs|perl|ruby|php[\d.]*)$/;

export function taskName(comm: string, args: string): string {
  const base = (value: string) => value.slice(value.lastIndexOf("/") + 1);
  const words = args.trim().split(/\s+/);
  const program = base(words[0] || "");
  const name = comm.startsWith("/") ? base(comm) : comm || program;
  if (INTERPRETER_RE.test(program)) {
    // `-c "…"` is inline code, not a script file: keep the interpreter's name.
    for (const word of words.slice(1)) {
      if (/^-[a-z]*c$/.test(word) || word === "-m" || word === "-e") break;
      if (!word.startsWith("-")) return base(word) || name;
    }
  }
  // Linux truncates `comm` to 15 characters; the program path has the full name.
  return name.length === 15 && program.startsWith(name) ? program : name;
}

export function parseHostTasksOutput(output: string): HostTask[] {
  const lines = output.split(/\r?\n/);
  const self = Number(output.match(/SUSHI_TASK_SELF=(\d+)/)?.[1] || 0);
  const names = lines.indexOf(NAMES);
  const rows = lines.indexOf(ROWS);
  const end = lines.lastIndexOf(END);
  if (names < 0 || rows < names || end < rows) {
    throw new Error("The host did not return a complete task list.");
  }

  const comms = new Map<number, string>();
  for (const line of lines.slice(names + 1, rows)) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (match) comms.set(Number(match[1]), match[2]);
  }

  const tasks: HostTask[] = [];
  for (const line of lines.slice(rows + 1, end)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+([\d.,]+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const [, pidText, ppidText, user, cpu, memory, elapsed, command] = match;
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    // The listing itself (and its ps / cut children) is not one of the user's tasks.
    if (self && (pid === self || ppid === self)) continue;
    const task: HostTask = {
      pid,
      user,
      cpu: Number(cpu.replace(",", ".")),
      memory: Number(memory.replace(",", ".")),
      elapsed,
      command: command.trim(),
      name: taskName(comms.get(pid) || "", command),
      system: /^\[.*\]$/.test(command.trim()),
    };
    // Core system tasks (sshd, systemd, dockerd, …) are strictly protected:
    // the flag (and its reason) travels to the dialog and the stop route.
    const criticalReason = criticalHostTaskReason(task);
    if (criticalReason) {
      task.critical = true;
      task.criticalReason = criticalReason;
    }
    tasks.push(task);
  }
  if (!tasks.length) {
    throw new Error("This host's `ps` command cannot list tasks.");
  }
  return tasks.sort((a, b) => b.cpu - a.cpu || b.memory - a.memory || a.pid - b.pid).slice(0, MAX_TASKS);
}

const STOPPED = "SUSHI_TASK_STOPPED";
const STOP_ERROR = "SUSHI_TASK_STOP_ERROR";

export interface HostTaskStopResult {
  pid: number;
  /** True when the terminator reports the task (and its children) were signalled. */
  ok: boolean;
  /** How many processes were signalled, when the host could count them. */
  signalled: number;
  /** Short machine reason when `ok` is false: refused, not-running or failed. */
  reason: string;
  /** Processes still listed after SIGKILL was sent (zombies do not die). */
  left: number;
}

/**
 * Script that terminates one task and its descendants: SIGTERM first, then
 * SIGKILL for whatever survives a short grace period. PIDs 1 and this
 * script's own ancestors are refused, so a stray click cannot take the host
 * (or the SSH session running the script) down with it. Processes owned by
 * someone else need root for the signal; passwordless sudo is tried when a
 * plain `kill` is refused. The outcome is one marker line the route parses:
 * `SUSHI_TASK_STOPPED pid=… count=…` or `SUSHI_TASK_STOP_ERROR pid=… reason=…`.
 */
export function buildHostTaskStopScript(pid: number): string {
  if (!Number.isInteger(pid) || pid < 2) {
    throw new Error("A task PID of 2 or more is required.");
  }
  return [
    `__sushi_pid=${pid}`,
    // Refuse this script's own ancestors (its shell, sshd, …): terminating
    // one of them would end the session that is doing the terminating.
    "__sushi_cur=$PPID; __sushi_step=0",
    'while [ -n "$__sushi_cur" ] && [ "$__sushi_cur" -gt 1 ] 2>/dev/null && [ "$__sushi_step" -lt 16 ]; do',
    '  if [ "$__sushi_cur" = "$__sushi_pid" ]; then',
    `    echo ${STOP_ERROR} pid=$__sushi_pid reason=refused; exit 0`,
    "  fi",
    '  __sushi_next=$(ps -o ppid= -p "$__sushi_cur" 2>/dev/null | tr -d " ")',
    '  [ -n "$__sushi_next" ] && [ "$__sushi_next" != "$__sushi_cur" ] || break',
    "  __sushi_cur=$__sushi_next; __sushi_step=$((__sushi_step + 1))",
    "done",
    // Existence via `ps`, not `kill -0`: signalling someone else's process
    // fails with EPERM even though it clearly exists.
    `if ! ps -p "$__sushi_pid" >/dev/null 2>&1; then`,
    `  echo ${STOP_ERROR} pid=$__sushi_pid reason=not-running; exit 0`,
    "fi",
    // The task and its descendants, children first. Breadth-first over the
    // `ps` table, so no pgrep dependency and no PID can be collected twice.
    "__sushi_targets=$(ps -eo pid= -o ppid= 2>/dev/null | awk -v root=\"$__sushi_pid\" '",
    "  { pp[$1] = $2; ids[++n] = $1 }",
    "  END {",
    "    seen[root] = 1; queue[1] = root; qh = 1; qt = 1",
    "    while (qh <= qt) {",
    "      cur = queue[qh++]",
    "      for (i = 1; i <= n; i++) if (pp[ids[i]] == cur && !seen[ids[i]]) { seen[ids[i]] = 1; queue[++qt] = ids[i] }",
    "    }",
    "    for (i = qt; i >= 1; i--) print queue[i]",
    "  }')",
    '[ -n "$__sushi_targets" ] || __sushi_targets=$__sushi_pid',
    "__sushi_signal() {",
    '  # $1 = signal, rest = pids. Plain kill first; passwordless sudo only as fallback.',
    '  __sushi_sig=$1; shift',
    '  kill -"$__sushi_sig" "$@" 2>/dev/null || sudo -n kill -"$__sushi_sig" "$@" 2>/dev/null',
    "}",
    "__sushi_count=0; __sushi_failed=0",
    "for __sushi_p in $__sushi_targets; do",
    '  if __sushi_signal TERM "$__sushi_p"; then __sushi_count=$((__sushi_count + 1)); else __sushi_failed=1; fi',
    "done",
    "sleep 1 2>/dev/null || sleep 1",
    "__sushi_left=0",
    "for __sushi_p in $__sushi_targets; do",
    '  if ps -p "$__sushi_p" >/dev/null 2>&1; then',
    '    __sushi_left=$((__sushi_left + 1))',
    '    __sushi_signal KILL "$__sushi_p" || true',
    "  fi",
    "done",
    'if [ "$__sushi_count" -gt 0 ]; then',
    `  echo ${STOPPED} pid=$__sushi_pid count=$__sushi_count left=$__sushi_left`,
    'elif [ "$__sushi_failed" -ne 0 ]; then',
    `  echo ${STOP_ERROR} pid=$__sushi_pid reason=failed`,
    "else",
    `  echo ${STOP_ERROR} pid=$__sushi_pid reason=not-running`,
    "fi",
  ].join("\n");
}

/** Parses `buildHostTaskStopScript` output. */
export function parseHostTaskStopOutput(output: string, pid: number): HostTaskStopResult {
  const stopped = new RegExp(`${STOPPED} pid=${pid} count=(\\d+) left=(\\d+)`).exec(output);
  if (stopped) {
    return { pid, ok: true, signalled: Number(stopped[1]), reason: "", left: Number(stopped[2]) };
  }
  const refused = new RegExp(`${STOP_ERROR} pid=${pid} reason=([\\w-]+)`).exec(output);
  return { pid, ok: false, signalled: 0, reason: refused?.[1] || "failed", left: 0 };
}
