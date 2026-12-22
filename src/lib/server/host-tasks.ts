/**
 * Behind the "Running tasks" button: lists the processes of an SSH host.
 *
 * Read-only, no root. `comm` can contain spaces ("tmux: server"), so it is listed
 * on its own and joined to the other columns by PID. Linux procps and macOS / BSD
 * `ps` both accept these options.
 */
import type { HostTask } from "@/types/connection";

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
    tasks.push({
      pid,
      user,
      cpu: Number(cpu.replace(",", ".")),
      memory: Number(memory.replace(",", ".")),
      elapsed,
      command: command.trim(),
      name: taskName(comms.get(pid) || "", command),
      system: /^\[.*\]$/.test(command.trim()),
    });
  }
  if (!tasks.length) {
    throw new Error("This host's `ps` command cannot list tasks.");
  }
  return tasks.sort((a, b) => b.cpu - a.cpu || b.memory - a.memory || a.pid - b.pid).slice(0, MAX_TASKS);
}
