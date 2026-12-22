/**
 * Which running tasks Sushi must refuse to terminate.
 *
 * The Running tasks dialog lists everything on a host, including the processes
 * that keep Ubuntu itself alive — sshd, systemd, the container runtime, the
 * display manager. Terminating one of those from a quick "Terminate" button is
 * how a browser tab takes a whole server down (SSH lock-out, every container
 * stopped, desktop session killed). So certain programs are classified here as
 * protected: the dialog shows them as locked, and the stop route refuses them
 * server-side with the returned reason. This module is pure and shared by the
 * browser dialog and the server-side task parser/route.
 */

export interface HostTaskSafetyInput {
  pid: number;
  name: string;
  command: string;
  user: string;
  /** Kernel thread rather than a program. */
  system?: boolean;
}

function normalizeProgram(value: string): string {
  const first = (value.trim().split(/\s+/)[0] || "").replace(/^\[/, "").replace(/\]$/, "");
  return first.slice(first.lastIndexOf("/") + 1).replace(/:$/, "").toLowerCase();
}

// SSH daemons: killing these cuts the very session doing the terminating.
const SSH_PROGRAMS = new Set(["sshd", "sshd-session", "dropbear", "telnetd"]);

// init/system-manager core and the IPC/auth plumbing Ubuntu stands on.
const CORE_PROGRAMS = new Set([
  "init",
  "systemd",
  "systemd-journald",
  "systemd-udevd",
  "systemd-logind",
  "systemd-resolved",
  "systemd-networkd",
  "systemd-timesyncd",
  "systemd-machined",
  "systemd-cryptsetup",
  "systemd-coredump",
  "udevd",
  "dbus-daemon",
  "dbus-broker",
  "polkitd",
]);

// Container/VM runtimes: signalling these stops everything running inside them.
const CONTAINER_PROGRAMS = new Set([
  "dockerd",
  "containerd",
  "runc",
  "crun",
  "podman",
  "conmon",
  "cri-o",
  "crio",
  "lxc",
  "lxd",
  "libvirtd",
  "virtqemud",
  "virtlogd",
]);

// Login/display session: signalling these kills the graphical session.
const DISPLAY_PROGRAMS = new Set([
  "gdm",
  "gdm3",
  "gdm-binary",
  "lightdm",
  "unity-greeter",
  "sddm",
  "sddm-helper",
  "lxdm",
  "mdm",
  "xorg",
  "xorg-server",
  "wayland",
  "weston",
  "gnome-shell",
  "mutter",
  "kwin_wayland",
  "kwin_x11",
]);

// Networking/DNS: signalling these can cut the host off the network.
const NETWORK_PROGRAMS = new Set([
  "networkmanager",
  "wpa_supplicant",
  "dhclient",
  "dhcpc",
  "udhcpc",
  "firewalld",
  "dnsmasq",
  "named",
  "bind9",
  "unbound",
]);

// Storage/hardware services every device on the host depends on.
const STORAGE_PROGRAMS = new Set([
  "multipathd",
  "mdadm",
  "udisksd",
  "upowerd",
  "acpid",
  "smartd",
  "iscsid",
  "lvm2",
  "lvmetad",
  "targetcli",
]);

// Other system-wide services (logging, time, scheduling, host agents).
const CORE_SERVICE_PROGRAMS = new Set([
  "cron",
  "crond",
  "anacron",
  "rsyslogd",
  "syslog-ng",
  "auditd",
  "fail2ban-server",
  "snapd",
  "chronyd",
  "ntpd",
  "thermald",
  "irqbalance",
  "fwupd",
  "tuned",
  "power-profiles-daemon",
  "qemu-ga",
  "walinuxagent",
  "google_guest_agent",
  "oracle-cloud-agent",
]);

function anyProgram(programs: ReadonlySet<string>, names: ReadonlySet<string>): boolean {
  for (const name of names) if (programs.has(name)) return true;
  return false;
}

/**
 * Why this task must not be terminated from Running tasks, or null when it is
 * an ordinary task the user may stop. The returned sentence is user-facing: it
 * says, strictly, what breaking this process would do to the host.
 */
export function criticalHostTaskReason(task: HostTaskSafetyInput): string | null {
  if (!task || !Number.isFinite(task.pid)) return null;
  if (task.pid <= 1) {
    return "PID 1 is the host's init system; stopping it can halt or panic the whole machine.";
  }
  if (task.system) {
    return "This is a kernel/OS thread, not a normal program; interrupting it can destabilise the host.";
  }

  const programs = new Set([normalizeProgram(task.name || ""), normalizeProgram(task.command || "")]);
  const command = (task.command || "").toLowerCase();

  if (anyProgram(programs, SSH_PROGRAMS) || command.startsWith("sshd:")) {
    return "Terminating SSH can sever this session and lock you out of the server.";
  }
  if (
    anyProgram(programs, CONTAINER_PROGRAMS) ||
    [...programs].some((name) => name.startsWith("containerd-shim") || name.startsWith("qemu-system"))
  ) {
    return "This is the container/VM runtime; terminating it can stop every container and virtual machine on this host.";
  }
  if (anyProgram(programs, CORE_PROGRAMS) || [...programs].some((name) => name.startsWith("systemd-"))) {
    return "This is a core Ubuntu/system-manager component; terminating it can destabilise or bring down the whole system.";
  }
  if (anyProgram(programs, DISPLAY_PROGRAMS)) {
    return "This is part of the login/desktop session; terminating it can kill the graphical session for every logged-in user.";
  }
  if (command.includes("oracle-cloud-agent") || programs.has("oracle-cloud-agent")) {
    return "This is the cloud host agent; terminating it can blind or disrupt management of this server.";
  }
  if (anyProgram(programs, NETWORK_PROGRAMS)) {
    return "This is a core networking/DNS service; terminating it can cut connectivity for the whole host.";
  }
  if (anyProgram(programs, STORAGE_PROGRAMS)) {
    return "This is a core storage/hardware service; terminating it can disrupt disks and devices for the whole host.";
  }
  if (anyProgram(programs, CORE_SERVICE_PROGRAMS)) {
    return "This is a core Ubuntu service; terminating it can break a system-wide function of the host.";
  }
  return null;
}

export function isCriticalHostTask(task: HostTaskSafetyInput): boolean {
  return criticalHostTaskReason(task) !== null;
}
