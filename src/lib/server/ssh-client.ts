import crypto from "node:crypto";
import path from "node:path";
import {
  Client,
  type AuthenticationType,
  type ConnectConfig,
  type SFTPWrapper,
  type Attributes,
} from "ssh2";
import type {
  ConnectionCredentials,
  SftpEntry,
  SshSystemInfo,
  SshTestResult,
} from "@/types/connection";
import net from "node:net";
import { isNonPublicIp, isPrivateIp, resolveTargetHost } from "./security";
import { SYSINFO_SCRIPT, parseSysinfo } from "./sysinfo";
import { normalizePrivateKeyForSsh } from "./ssh-key-utils";
import {
  SFTP_SUDO_PROBE_SCRIPT,
  buildElevatedSftpCommand,
  buildSftpServerProbeScript,
  openElevatedSftp,
  parseSftpServerProbe,
  parseSudoProbe,
  type ElevatedSftpSession,
} from "./sftp-elevation";

export interface ConnectedSshSession {
  client: Client;
  fingerprint?: string;
  serverBanner?: string;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatPermissions(mode: number): {
  symbolic: string;
  octal: string;
  type: "file" | "directory" | "symlink";
} {
  const fileTypeMask = mode & 0o170000;
  let typeChar = "-";
  let type: "file" | "directory" | "symlink" = "file";

  if (fileTypeMask === 0o040000) {
    typeChar = "d";
    type = "directory";
  } else if (fileTypeMask === 0o120000) {
    typeChar = "l";
    type = "symlink";
  }

  const chars = [
    mode & 0o400 ? "r" : "-",
    mode & 0o200 ? "w" : "-",
    mode & 0o100 ? (mode & 0o4000 ? "s" : "x") : mode & 0o4000 ? "S" : "-",
    mode & 0o040 ? "r" : "-",
    mode & 0o020 ? "w" : "-",
    mode & 0o010 ? (mode & 0o2000 ? "s" : "x") : mode & 0o2000 ? "S" : "-",
    mode & 0o004 ? "r" : "-",
    mode & 0o002 ? "w" : "-",
    mode & 0o001 ? (mode & 0o1000 ? "t" : "x") : mode & 0o1000 ? "T" : "-",
  ];

  const octal = "0" + (mode & 0o7777).toString(8).padStart(3, "0");
  return {
    symbolic: typeChar + chars.join(""),
    octal,
    type,
  };
}

const RUNNING_ON_VERCEL = process.env.VERCEL === "1";

/** Private, link-local, CGNAT/Tailscale (100.64/10) or LAN-only hostnames. */
function isNonPublicHost(host: string, resolvedPrivate = false): boolean {
  if (resolvedPrivate) return true;
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    h === "localhost" ||
    /\.(local|lan|internal|home\.arpa|localdomain)$/.test(h)
  ) {
    return true;
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h) || isNonPublicIp(h)) return true;
  }
  return false;
}

function reachabilityHint(
  host: string,
  onVercel: boolean,
  resolvedPrivate = false
): string {
  if (onVercel && isNonPublicHost(host, resolvedPrivate)) {
    return ` ${host} is a private / LAN / Tailscale address, which Sushi on Vercel cannot reach. Run Sushi on that network (VPS / Docker install) or attach a VPS gateway that can reach it.`;
  }
  if (onVercel) {
    return " Check the IP and port, and that the server's firewall allows SSH from the internet (Vercel connects from changing AWS IP addresses).";
  }
  return " Check the IP and port, and any firewall between this Sushi server and the host.";
}

/**
 * Overrides the hosting situation the hint text is written for. Production code
 * never passes it: the default is whether this process runs on Vercel.
 */
export interface DescribeSshErrorOptions {
  onVercel?: boolean;
  resolvedPrivate?: boolean;
}

/**
 * Turns low-level ssh2 / socket errors into actionable messages for the UI.
 */
export function describeSshError(
  err: unknown,
  target: {
    host: string;
    port: number;
    username?: string;
    authMethod?: string;
    /** A private key and a password were both available (key first, then password). */
    triedKeyAndPassword?: boolean;
  },
  options: DescribeSshErrorOptions = {}
): string {
  const onVercel = options.onVercel ?? RUNNING_ON_VERCEL;
  const resolvedPrivate = options.resolvedPrivate ?? false;
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const code = String((err as NodeJS.ErrnoException | undefined)?.code ?? "");
  const probe = `${code} ${raw}`;
  const where = `${target.host}:${target.port}`;

  if (/ECONNREFUSED/.test(probe)) {
    return `Connection refused by ${where} — nothing is accepting SSH connections on that port. Check the port number and that the SSH server (sshd) is running.`;
  }
  if (/ENOTFOUND|EAI_AGAIN|EAI_NODATA|EAI_NONAME/.test(probe)) {
    return `Could not resolve the hostname "${target.host}" (DNS lookup failed).${
      onVercel && isNonPublicHost(target.host, resolvedPrivate)
        ? " Local network hostnames can't be resolved from Vercel."
        : ""
    }`;
  }
  if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timed out|waiting for handshake/i.test(probe)) {
    return `Could not reach ${where} (connection timed out).${reachabilityHint(
      target.host,
      onVercel,
      resolvedPrivate
    )}`;
  }
  if (/ECONNRESET|EPIPE|socket hang up/i.test(probe)) {
    return `The connection to ${where} was reset before SSH finished connecting. Usual causes: a firewall or network that blocks outbound SSH, a fail2ban / IP ban, or a service on that port that isn't SSH.`;
  }
  if (/All configured authentication methods failed/i.test(raw)) {
    const who = `${target.username || "user"}@${target.host}`;
    if (target.triedKeyAndPassword) {
      return `Authentication failed for ${who}: the server rejected both the private key and the password. Make sure the key's public half is in ~/.ssh/authorized_keys for "${target.username}", or check the password.`;
    }
    return target.authMethod === "privateKey"
      ? `Authentication failed for ${who}: the server rejected this private key. Make sure its public key is in ~/.ssh/authorized_keys for "${target.username}".`
      : `Authentication failed for ${who}: wrong username or password, or the server has password logins disabled (PasswordAuthentication no) — use SSH key authentication instead.`;
  }
  if (/no matching|Handshake failed/i.test(raw)) {
    return `SSH algorithm negotiation with ${where} failed (${raw}). The server only offers algorithms this client does not support.`;
  }
  if (/Cannot parse privateKey|Unsupported key format/i.test(raw)) {
    return "Unsupported private key format — paste an OpenSSH, PEM or PKCS#8 private key.";
  }
  return raw || "SSH connection failed.";
}

export async function connectSsh(
  creds: ConnectionCredentials,
  timeoutMs = 15000
): Promise<ConnectedSshSession> {
  const port = Number(creds.port || 22);
  const resolved = await resolveTargetHost(creds.host, port, {
    timeoutMs: Math.min(4000, Math.max(1500, Math.floor(timeoutMs / 2))),
  });

  if (!creds.username?.trim()) {
    throw new Error("SSH username is required.");
  }

  const hasKeyField = Boolean(creds.privateKey?.trim());
  const hasPassword = Boolean(creds.password);
  const target: {
    host: string;
    port: number;
    username: string;
    authMethod?: string;
    triedKeyAndPassword?: boolean;
  } = {
    host: resolved.host,
    port,
    username: creds.username.trim(),
    authMethod: creds.authMethod,
  };
  const errOpts: DescribeSshErrorOptions = {
    resolvedPrivate: resolved.hasPrivateIp,
  };

  if (!resolved.isIp && resolved.addresses.length === 0) {
    throw new Error(
      describeSshError(
        resolved.dnsError ??
          Object.assign(new Error(`getaddrinfo ENOTFOUND ${resolved.host}`), {
            code: "ENOTFOUND",
          }),
        target,
        errOpts
      )
    );
  }

  return new Promise<ConnectedSshSession>((resolve, reject) => {
    const client = new Client();
    let settled = false;
    let fingerprint: string | undefined;
    let serverBanner: string | undefined;
    let sock: net.Socket | null = null;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        client.destroy();
        sock?.destroy();
        reject(
          new Error(
            describeSshError(
              new Error(`SSH connection timed out after ${Math.round(timeoutMs / 1000)}s.`),
              target,
              errOpts
            )
          )
        );
      }
    }, timeoutMs);

    client.on("banner", (message) => {
      serverBanner = message.trim();
    });

    client.on("greeting", (greeting) => {
      if (!serverBanner) {
        serverBanner = greeting.trim();
      }
    });

    client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) => {
      if (creds.password !== undefined && prompts.length > 0) {
        finish(prompts.map(() => creds.password || ""));
      } else {
        finish([]);
      }
    });

    client.on("ready", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ client, fingerprint, serverBanner });
    });

    client.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      sock?.destroy();
      reject(new Error(describeSshError(err, target, errOpts)));
    });

    const config: ConnectConfig = {
      host: resolved.host,
      port,
      username: creds.username.trim(),
      readyTimeout: timeoutMs,
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
      tryKeyboard: true,
      // ssh2's default order tries password before publickey. Set the start of
      // the order here (filled in below) so the private key is tried first and
      // the password (then PAM) is only a fallback when both are saved.
      authHandler: [],
      hostVerifier: (key: Buffer | string) => {
        try {
          const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, "hex");
          const hash = crypto
            .createHash("sha256")
            .update(buf)
            .digest("base64")
            .replace(/=+$/, "");
          fingerprint = `SHA256:${hash}`;
        } catch {
          // ignore hash parse issues
        }
        return true;
      },
    };

    const authOrder: AuthenticationType[] = ["none"];
    let keyReady = false;

    if (creds.authMethod === "privateKey" || hasKeyField) {
      if (!hasKeyField) {
        if (!hasPassword) {
          clearTimeout(timer);
          settled = true;
          reject(new Error("Private key is required when using key authentication."));
          return;
        }
      } else {
        try {
          const normalized = normalizePrivateKeyForSsh(
            creds.privateKey!,
            creds.passphrase || undefined
          );
          config.privateKey = normalized.privateKey;
          if (normalized.passphrase) {
            config.passphrase = normalized.passphrase;
          }
          keyReady = true;
          authOrder.push("publickey");
        } catch (err) {
          // An unusable key (missing passphrase, bad format) falls through to
          // the password when one was saved; otherwise report why the key failed.
          if (!hasPassword) {
            clearTimeout(timer);
            settled = true;
            reject(err instanceof Error ? err : new Error("Invalid private key."));
            return;
          }
        }
      }
    }

    if (hasPassword) {
      config.password = creds.password;
      authOrder.push("password");
    }
    authOrder.push("keyboard-interactive");
    config.authHandler = authOrder;
    target.triedKeyAndPassword = keyReady && hasPassword;

    try {
      sock = net.createConnection({
        host: resolved.host,
        port,
        lookup: resolved.lookup,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 1000,
      });
      sock.setNoDelay(true);
      config.sock = sock;
      client.connect(config);
      // SSH traffic is small and latency-sensitive (a keystroke, a channel request).
      // With Nagle on, each write waits for the previous one to be acknowledged and
      // every round trip grows by a delayed-ACK stall (~40 ms) — on a LAN that is
      // most of the time a command takes.
      client.setNoDelay(true);
    } catch (err) {
      clearTimeout(timer);
      settled = true;
      sock?.destroy();
      reject(
        new Error(
          describeSshError(
            err instanceof Error ? err : new Error("Failed to initiate SSH connection."),
            target,
            errOpts
          )
        )
      );
    }
  });
}

function execSimple(client: Client, cmd: string, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve) => {
    let output = "";
    const timer = setTimeout(() => {
      resolve(output.trim());
    }, timeoutMs);

    client.exec(cmd, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        resolve("");
        return;
      }
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      stream.stderr.on("data", () => {
        // ignore stderr during probe
      });
      stream.on("close", () => {
        clearTimeout(timer);
        resolve(output.trim());
      });
    });
  });
}

/**
 * Opens a short-lived SSH connection just to describe the remote machine.
 *
 * Used by the terminal header ("Ubuntu 24.04.1 LTS · Oracle Cloud") and by the host
 * dialog's "Test SSH Auth", so both report the same thing.
 */
export async function fetchSshSystemInfo(
  creds: ConnectionCredentials
): Promise<SshSystemInfo | null> {
  let session: ConnectedSshSession | null = null;
  try {
    session = await connectSsh(creds, 12000);
    const raw = await execSimple(session.client, SYSINFO_SCRIPT, 8000);
    const info = parseSysinfo(raw);
    return info.os || info.hostname ? info : null;
  } catch {
    return null;
  } finally {
    session?.client.end();
  }
}

export async function testSshConnection(
  creds: ConnectionCredentials
): Promise<SshTestResult> {
  const started = Date.now();
  let session: ConnectedSshSession | null = null;
  try {
    session = await connectSsh(creds, 12000);
    const latencyMs = Date.now() - started;

    const raw = await execSimple(session.client, SYSINFO_SCRIPT, 8000);
    const systemInfo = parseSysinfo(raw);

    return {
      ok: true,
      latencyMs,
      fingerprint: session.fingerprint,
      serverBanner: session.serverBanner,
      systemInfo: systemInfo.hostname || systemInfo.os ? systemInfo : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : "SSH connection test failed.",
    };
  } finally {
    session?.client.end();
  }
}

/**
 * What one SFTP session can tell the caller beyond the file operations themselves.
 *
 * `elevated` is how the browser learns whether it is really looking at root's view
 * of the filesystem, and `elevationError` carries the reason when "auto sudo su"
 * could not start, so the UI can fall back to the login user *and* say why.
 */
export interface SftpSessionMeta {
  /** The session runs as root (or the configured sudo user). */
  elevated: boolean;
  /** Set when elevation was requested but could not be started. */
  elevationError?: string;
}

export interface SftpSessionAccess {
  sftp: SFTPWrapper;
  session: ConnectedSshSession;
  meta: SftpSessionMeta;
}

/**
 * Opens an SFTP session — through `sudo` when `creds.sftpElevate` is set — runs
 * `handler`, and always closes both the file session and the SSH connection.
 *
 * Elevation never makes the file browser *worse*: when `sudo` is missing, asks for
 * a password we don't have, or the SFTP server binary cannot be found, the caller
 * still gets a working session as the login user plus a human-readable reason.
 */
export async function withSftpAccess<T>(
  creds: ConnectionCredentials,
  handler: (access: SftpSessionAccess) => Promise<T>
): Promise<T> {
  const session = await connectSsh(creds, 15000);
  try {
    const elevate = creds.sftpElevate;
    if (elevate) {
      const elevated = await tryElevatedSftp(session.client, elevate);
      if ("session" in elevated) {
        try {
          return await handler({
            sftp: elevated.session.sftp,
            session,
            meta: { elevated: true },
          });
        } finally {
          await elevated.session.close();
        }
      }
      const sftp = await openPlainSftp(session.client);
      return await handler({
        sftp,
        session,
        meta: { elevated: false, elevationError: elevated.error },
      });
    }

    const sftp = await openPlainSftp(session.client);
    return await handler({ sftp, session, meta: { elevated: false } });
  } finally {
    session.client.end();
  }
}

/** Opens sshd's own SFTP subsystem (the unelevated path). */
async function openPlainSftp(client: import("ssh2").Client): Promise<SFTPWrapper> {
  return new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((err, sftpStream) => {
      if (err) {
        reject(new Error(err.message || "Failed to open SFTP subsystem."));
        return;
      }
      resolve(sftpStream);
    });
  });
}

/**
 * Runs the remote pre-flight checks and opens the elevated session.
 *
 * Returns `{ error }` instead of throwing: a server without `sudo`, or one that
 * wants a password we were not given, is a normal situation the file browser
 * continues from as the login user.
 */
async function tryElevatedSftp(
  client: import("ssh2").Client,
  elevate: NonNullable<ConnectionCredentials["sftpElevate"]>
): Promise<{ session: ElevatedSftpSession } | { error: string }> {
  let command = "";
  try {
    const probe = await execSimple(client, SFTP_SUDO_PROBE_SCRIPT, 8000);
    const sudoState = parseSudoProbe(probe);
    if (sudoState.status === "missing") {
      return {
        error:
          "This server has no sudo, so files can only be browsed as your login user. Connect as root (key auth) to manage root-owned files.",
      };
    }
    if (sudoState.status === "needs-password" && !elevate.password) {
      return {
        error:
          "sudo needs a password on this server. Enter the sudo password to browse files as root.",
      };
    }

    const serverPath = parseSftpServerProbe(
      await execSimple(client, buildSftpServerProbeScript(), 8000)
    );
    if (!serverPath) {
      return {
        error:
          "No sftp-server binary was found on this host, so SFTP cannot run as root. Files are still browsable as your login user.",
      };
    }

    command = buildElevatedSftpCommand({
      user: elevate.user,
      password: sudoState.status === "needs-password" ? elevate.password : undefined,
    });
    const elevated = await openElevatedSftp(client, command, { timeoutMs: 15000 });
    if (!elevated) {
      return {
        error:
          "Root SFTP is not available on this deployment; files are browsed as your login user.",
      };
    }
    return { session: elevated };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Could not start SFTP as root; files are browsed as your login user.",
    };
  }
}

export async function withSftp<T>(
  creds: ConnectionCredentials,
  handler: (sftp: SFTPWrapper, session: ConnectedSshSession) => Promise<T>
): Promise<T> {
  return withSftpAccess(creds, ({ sftp, session }) => handler(sftp, session));
}

function sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.realpath(target, (err, absPath) => {
      if (err) reject(err);
      else resolve(absPath);
    });
  });
}

function sftpLstat(sftp: SFTPWrapper, target: string): Promise<Attributes> {
  return new Promise((resolve, reject) => {
    sftp.lstat(target, (err, stats) => {
      if (err) reject(err);
      else resolve(stats);
    });
  });
}

function sftpStat(sftp: SFTPWrapper, target: string): Promise<Attributes> {
  return new Promise((resolve, reject) => {
    sftp.stat(target, (err, stats) => {
      if (err) reject(err);
      else resolve(stats);
    });
  });
}

/**
 * Lists a directory. `elevated` / `elevationError` tell the browser whether the
 * session really runs as root and, when it does not, why (see `withSftpAccess`).
 */
export async function sftpListDirectory(
  creds: ConnectionCredentials,
  requestedPath?: string
): Promise<{
  cwd: string;
  entries: SftpEntry[];
  fingerprint?: string;
  elevated: boolean;
  elevationError?: string;
}> {
  return withSftpAccess(creds, async ({ sftp, session, meta }) => {
    const rawTarget =
      !requestedPath || requestedPath === "~" || requestedPath === "."
        ? "."
        : requestedPath;
    let resolvedPath = rawTarget;
    try {
      resolvedPath = await sftpRealpath(sftp, rawTarget);
    } catch {
      if (rawTarget === ".") {
        resolvedPath = "/";
      }
    }

    const list = await new Promise<
      Array<{ filename: string; longname: string; attrs: Attributes }>
    >((resolve, reject) => {
      sftp.readdir(resolvedPath, (err, items) => {
        if (err) reject(new Error(err.message || `Cannot read directory ${resolvedPath}`));
        else resolve(items || []);
      });
    });

    const entries: SftpEntry[] = list
      .filter((item) => item.filename !== "." && item.filename !== "..")
      .map((item) => {
        const perm = formatPermissions(item.attrs.mode);
        const fullPath = path.posix.join(resolvedPath, item.filename);
        return {
          name: item.filename,
          path: fullPath,
          type: perm.type,
          size: item.attrs.size ?? 0,
          mode: item.attrs.mode,
          permissions: perm.symbolic,
          octal: perm.octal,
          mtime: (item.attrs.mtime ?? 0) * 1000,
          atime: (item.attrs.atime ?? 0) * 1000,
          uid: item.attrs.uid ?? 0,
          gid: item.attrs.gid ?? 0,
        };
      });

    // Tell the browser what each symlink points at, so a link to a folder can
    // complete (and be recognised) as a folder. Batched so a link-heavy
    // directory (/usr/local/bin) stays one quick round of stat calls; a broken
    // or looping link simply keeps no targetType.
    for (let i = 0; i < entries.length; i += 32) {
      await Promise.all(
        entries.slice(i, i + 32).map(async (entry) => {
          if (entry.type !== "symlink") return;
          try {
            const target = await sftpStat(sftp, entry.path);
            entry.targetType = formatPermissions(target.mode).type;
          } catch {
            // Broken/looping link: leave targetType unset.
          }
        })
      );
    }

    entries.sort((a, b) => {
      if (a.type === "directory" && b.type !== "directory") return -1;
      if (a.type !== "directory" && b.type === "directory") return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });

    return {
      cwd: resolvedPath,
      entries,
      fingerprint: session.fingerprint,
      elevated: meta.elevated,
      ...(meta.elevationError ? { elevationError: meta.elevationError } : {}),
    };
  });
}

export async function sftpReadBuffer(
  creds: ConnectionCredentials,
  remotePath: string,
  maxBytes = 50 * 1024 * 1024
): Promise<{ buffer: Buffer; stats: Attributes }> {
  return withSftp(creds, async (sftp) => {
    const stats = await sftpStat(sftp, remotePath);
    const perm = formatPermissions(stats.mode);
    if (perm.type === "directory") {
      throw new Error("Cannot read a directory as a file.");
    }
    if (stats.size > maxBytes) {
      throw new Error(
        `File size (${(stats.size / (1024 * 1024)).toFixed(1)} MB) exceeds limit (${(
          maxBytes /
          (1024 * 1024)
        ).toFixed(0)} MB).`
      );
    }

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const rs = sftp.createReadStream(remotePath);
      rs.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          rs.destroy(new Error("File exceeded maximum allowed download size."));
          return;
        }
        chunks.push(chunk);
      });
      rs.on("error", (err: Error) => reject(err));
      rs.on("end", () => resolve(Buffer.concat(chunks)));
    });

    return { buffer, stats };
  });
}

export async function sftpWriteBuffer(
  creds: ConnectionCredentials,
  remotePath: string,
  content: Buffer,
  mode?: number
): Promise<{ bytesWritten: number }> {
  return withSftp(creds, async (sftp) => {
    await new Promise<void>((resolve, reject) => {
      const ws = sftp.createWriteStream(remotePath, mode ? { mode } : undefined);
      ws.on("error", (err: Error) => reject(err));
      ws.on("close", () => resolve());
      ws.end(content);
    });
    return { bytesWritten: content.length };
  });
}

export async function sftpMakeDir(
  creds: ConnectionCredentials,
  remotePath: string
): Promise<void> {
  return withSftp(creds, async (sftp) => {
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(remotePath, (err) => {
        if (err) reject(new Error(err.message || "Failed to create directory."));
        else resolve();
      });
    });
  });
}

export async function sftpRenameItem(
  creds: ConnectionCredentials,
  oldPath: string,
  newPath: string
): Promise<void> {
  return withSftp(creds, async (sftp) => {
    await new Promise<void>((resolve, reject) => {
      sftp.rename(oldPath, newPath, (err) => {
        if (err) reject(new Error(err.message || "Failed to rename item."));
        else resolve();
      });
    });
  });
}

export async function sftpChmodItem(
  creds: ConnectionCredentials,
  remotePath: string,
  octalOrMode: string | number
): Promise<void> {
  const numericMode =
    typeof octalOrMode === "number"
      ? octalOrMode
      : parseInt(octalOrMode.replace(/^0o?/i, ""), 8);

  if (Number.isNaN(numericMode) || numericMode < 0 || numericMode > 0o7777) {
    throw new Error("Invalid octal permissions value.");
  }

  return withSftp(creds, async (sftp) => {
    await new Promise<void>((resolve, reject) => {
      sftp.chmod(remotePath, numericMode, (err) => {
        if (err) reject(new Error(err.message || "Failed to update permissions."));
        else resolve();
      });
    });
  });
}

async function deleteRecursiveInternal(sftp: SFTPWrapper, targetPath: string): Promise<void> {
  const stats = await sftpLstat(sftp, targetPath);
  const perm = formatPermissions(stats.mode);

  if (perm.type === "directory") {
    const children = await new Promise<
      Array<{ filename: string; attrs: Attributes }>
    >((resolve, reject) => {
      sftp.readdir(targetPath, (err, items) => {
        if (err) reject(err);
        else resolve(items || []);
      });
    });

    for (const child of children) {
      if (child.filename === "." || child.filename === "..") continue;
      await deleteRecursiveInternal(
        sftp,
        path.posix.join(targetPath, child.filename)
      );
    }

    await new Promise<void>((resolve, reject) => {
      sftp.rmdir(targetPath, (err) => {
        if (err) reject(new Error(err.message || `Failed to remove directory ${targetPath}`));
        else resolve();
      });
    });
  } else {
    await new Promise<void>((resolve, reject) => {
      sftp.unlink(targetPath, (err) => {
        if (err) reject(new Error(err.message || `Failed to remove file ${targetPath}`));
        else resolve();
      });
    });
  }
}

export async function sftpDeleteItem(
  creds: ConnectionCredentials,
  remotePath: string
): Promise<void> {
  if (!remotePath || remotePath === "/") {
    throw new Error("Refusing to delete root directory '/'.");
  }
  return withSftp(creds, async (sftp) => {
    await deleteRecursiveInternal(sftp, remotePath);
  });
}
