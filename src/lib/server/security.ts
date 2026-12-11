import dns from "node:dns/promises";
import net from "node:net";
import { domainToASCII } from "node:url";
import type { IncomingMessage } from "node:http";
import { verifyIncomingAuth } from "./auth";

const METADATA_IPS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
]);

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.aws.internal",
  "instance-data",
]);

function extractMappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (!lower.startsWith("::ffff:")) return null;
  const tail = lower.slice(7);
  if (net.isIPv4(tail)) return tail;
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1], 16);
  const lo = Number.parseInt(hexMatch[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (METADATA_IPS.has(clean.toLowerCase())) {
    return true;
  }
  const mappedV4 = extractMappedIpv4(clean);
  if (mappedV4) {
    return isPrivateIp(mappedV4);
  }
  if (net.isIPv4(clean)) {
    const parts = clean.split(".").map(Number);
    if (parts[0] === 127) return true;
    if (parts[0] === 10) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 0) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    const normalized = clean.toLowerCase();
    if (normalized === "::1" || normalized === "::") return true;
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  }
  return false;
}

/** Private, loopback, link-local, or CGNAT (100.64.0.0/10, e.g. Tailscale). */
export function isNonPublicIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "").split("%")[0];
  if (isPrivateIp(clean)) return true;
  const mappedV4 = extractMappedIpv4(clean) || clean;
  if (net.isIPv4(mappedV4)) {
    const [a, b] = mappedV4.split(".").map(Number);
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function normalizeHostInput(host: string): {
  host: string;
  originalHost: string;
  isIp: boolean;
} {
  if (!host || typeof host !== "string") {
    throw new Error("Host is required.");
  }
  const trimmed = host.trim();
  if (/^[^@\s]+@[^@\s]+$/.test(trimmed)) {
    const [user] = trimmed.split("@");
    throw new Error(
      `Enter only the hostname or IP address in the Host field — put the username ("${user}") in the Username field.`
    );
  }
  if (/^\[[^\]]+\]:\d{1,5}$/.test(trimmed) || /^[^:\s]+:\d{1,5}$/.test(trimmed)) {
    throw new Error(
      'Remove ":port" from the Host field and enter the port number in the Port field.'
    );
  }
  if (!trimmed || trimmed.length > 255 || /[\s/\\]/.test(trimmed)) {
    throw new Error("Invalid hostname or IP address.");
  }

  // Unwrap bracketed IPv6 literals (e.g. "[2001:db8::1]" -> "2001:db8::1").
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1);
    const zoneStripped = inner.split("%")[0];
    if (!net.isIPv6(zoneStripped)) {
      throw new Error("Invalid IPv6 host address.");
    }
    return { host: inner, originalHost: trimmed, isIp: true };
  }

  const zoneStrippedIp = trimmed.split("%")[0];
  if (net.isIP(zoneStrippedIp)) {
    return { host: trimmed, originalHost: trimmed, isIp: true };
  }

  // Strip trailing DNS root dot(s) (e.g. "server.example.com." -> "server.example.com")
  // and convert internationalized domain names to ASCII Punycode for DNS & TLS SNI.
  const withoutTrailingDot = trimmed.replace(/\.+$/, "");
  if (!withoutTrailingDot || withoutTrailingDot.length > 253) {
    throw new Error("Invalid hostname or IP address.");
  }
  const asciiHost = domainToASCII(withoutTrailingDot);
  if (!asciiHost || asciiHost.length > 253) {
    throw new Error("Invalid hostname or IP address.");
  }

  return {
    host: asciiHost,
    originalHost: trimmed,
    isIp: Boolean(net.isIP(asciiHost)),
  };
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvedTargetHost {
  /** Normalized ASCII hostname (no trailing dot) or unwrapped IP literal. */
  host: string;
  originalHost: string;
  isIp: boolean;
  addresses: ResolvedAddress[];
  hasPrivateIp: boolean;
  dnsError?: Error;
  lookup: net.LookupFunction;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`) as NodeJS.ErrnoException;
      err.code = "ETIMEDOUT";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function createStaticLookup(
  host: string,
  addresses: ResolvedAddress[],
  dnsError?: Error
): net.LookupFunction {
  return ((
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown
  ) => {
    const cb = (
      typeof optionsOrCb === "function" ? optionsOrCb : maybeCb
    ) as (
      err: NodeJS.ErrnoException | null,
      address?: string | ResolvedAddress[],
      family?: number
    ) => void;
    const opts =
      typeof optionsOrCb === "object" && optionsOrCb !== null
        ? (optionsOrCb as { all?: boolean; family?: number })
        : {};

    const requestedFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const filtered = requestedFamily
      ? addresses.filter((a) => a.family === requestedFamily)
      : addresses;

    if (filtered.length === 0) {
      const err = (dnsError ??
        Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
          code: "ENOTFOUND",
          hostname: host,
        })) as NodeJS.ErrnoException;
      queueMicrotask(() => cb(err));
      return;
    }

    if (opts.all) {
      queueMicrotask(() => cb(null, filtered.map((a) => ({ ...a }))));
      return;
    }

    const first = filtered[0];
    queueMicrotask(() => cb(null, first.address, first.family));
  }) as net.LookupFunction;
}

function checkBlockedAddress(address: string, blockPrivate: boolean, fromDns: boolean): void {
  const lower = address.toLowerCase();
  const mappedV4 = extractMappedIpv4(lower);
  if (METADATA_IPS.has(lower) || (mappedV4 && METADATA_IPS.has(mappedV4))) {
    throw new Error(
      fromDns
        ? "Resolved address points to a blocked cloud metadata endpoint."
        : "Connections to cloud metadata endpoints are blocked."
    );
  }
  if (blockPrivate && isPrivateIp(address)) {
    throw new Error(
      fromDns
        ? "Resolved address points to a private/loopback network disabled by BLOCK_PRIVATE_NETWORKS."
        : "Connections to private/loopback networks are disabled by BLOCK_PRIVATE_NETWORKS."
    );
  }
}

export async function resolveTargetHost(
  host: string,
  port: number,
  options: { timeoutMs?: number } = {}
): Promise<ResolvedTargetHost> {
  const normalized = normalizeHostInput(host);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Port must be an integer between 1 and 65535.");
  }

  const lower = normalized.host.toLowerCase();
  if (METADATA_IPS.has(lower) || METADATA_HOSTNAMES.has(lower)) {
    throw new Error("Connections to cloud metadata endpoints are blocked.");
  }

  const blockPrivate = process.env.BLOCK_PRIVATE_NETWORKS === "true";

  if (normalized.isIp) {
    checkBlockedAddress(normalized.host, blockPrivate, false);
    const family: 4 | 6 = net.isIPv6(normalized.host.split("%")[0]) ? 6 : 4;
    const addresses: ResolvedAddress[] = [{ address: normalized.host, family }];
    return {
      host: normalized.host,
      originalHost: normalized.originalHost,
      isIp: true,
      addresses,
      hasPrivateIp: isNonPublicIp(normalized.host),
      lookup: createStaticLookup(normalized.host, addresses),
    };
  }

  const dnsTimeoutMs = options.timeoutMs ?? 4000;
  let rawRecords: ResolvedAddress[] = [];
  let dnsError: Error | undefined;

  try {
    const records = await withTimeout(
      dns.lookup(normalized.host, { all: true }),
      dnsTimeoutMs,
      `DNS lookup for ${normalized.host}`
    );
    for (const rec of records) {
      const fam = rec.family === 6 ? 6 : 4;
      rawRecords.push({ address: rec.address, family: fam });
    }
  } catch (err) {
    dnsError = err instanceof Error ? err : new Error(String(err));
  }

  // Fallback to direct DNS A/AAAA queries when OS getaddrinfo fails (common in
  // Alpine/musl containers with ndots/search quirks or partial IPv6 resolvers).
  if (rawRecords.length === 0) {
    const [v4Res, v6Res] = await Promise.allSettled([
      withTimeout(dns.resolve4(normalized.host), dnsTimeoutMs, `DNS A lookup for ${normalized.host}`),
      withTimeout(dns.resolve6(normalized.host), dnsTimeoutMs, `DNS AAAA lookup for ${normalized.host}`),
    ]);
    if (v4Res.status === "fulfilled") {
      for (const addr of v4Res.value) {
        rawRecords.push({ address: addr, family: 4 });
      }
    }
    if (v6Res.status === "fulfilled") {
      for (const addr of v6Res.value) {
        rawRecords.push({ address: addr, family: 6 });
      }
    }
    if (rawRecords.length > 0) {
      dnsError = undefined;
    }
  }

  // Validate every resolved address against metadata/private-network rules.
  const seen = new Set<string>();
  const ipv4: ResolvedAddress[] = [];
  const ipv6: ResolvedAddress[] = [];
  let hasPrivateIp = false;

  for (const rec of rawRecords) {
    checkBlockedAddress(rec.address, blockPrivate, true);
    const key = `${rec.family}:${rec.address.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isNonPublicIp(rec.address)) {
      hasPrivateIp = true;
    }
    if (rec.family === 4) ipv4.push(rec);
    else ipv6.push(rec);
  }

  // Prefer IPv4 first with automatic IPv6 fallback via `autoSelectFamily`, so
  // dual-stack hostnames do not stall on environments with broken IPv6 routing.
  const ordered = [...ipv4, ...ipv6];

  return {
    host: normalized.host,
    originalHost: normalized.originalHost,
    isIp: false,
    addresses: ordered,
    hasPrivateIp,
    dnsError: ordered.length === 0 ? dnsError : undefined,
    lookup: createStaticLookup(normalized.host, ordered, dnsError),
  };
}

export async function validateTargetHost(host: string, port: number): Promise<void> {
  await resolveTargetHost(host, port);
}

export async function verifyRequestAccess(
  headers: Headers | IncomingMessage["headers"],
  explicitSessionOrToken?: string | null
): Promise<{ ok: boolean; username?: string; error?: string }> {
  return verifyIncomingAuth(headers, explicitSessionOrToken);
}

/**
 * Browsers cannot set custom headers on a WebSocket handshake, so the SSH / RDP
 * clients send their Sushi session token and VPS gateway token in the first message
 * or the query string. Map both onto the headers the HTTP API uses, so the session
 * token is verified as a session AND the gateway token is checked against
 * SUSHI_GATEWAY_TOKEN. (Forwarding only one of them — always as a session token —
 * meant a Vercel-hosted Sushi could never authenticate to a VPS gateway.)
 */
export function withBrowserTokenHeaders(
  headers: IncomingMessage["headers"],
  tokens: { session?: string | null; gateway?: string | null }
): IncomingMessage["headers"] {
  const merged: IncomingMessage["headers"] = { ...headers };
  const session = tokens.session?.trim();
  const gateway = tokens.gateway?.trim();
  if (session) merged["x-sushi-session"] = session;
  if (gateway) merged["x-sushi-token"] = gateway;
  return merged;
}

export function getCorsHeaders(origin?: string | null): Record<string, string> {
  const configuredOrigin = process.env.ALLOWED_ORIGIN?.trim();
  const effectiveOrigin =
    configuredOrigin && configuredOrigin !== "*"
      ? configuredOrigin
      : origin || "*";

  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": effectiveOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Sushi-Token, X-Sushi-Session, X-Sushi-Admin-Cert",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (effectiveOrigin !== "*") {
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return headers;
}
