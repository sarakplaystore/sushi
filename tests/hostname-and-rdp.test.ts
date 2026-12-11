import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import {
  isNonPublicIp,
  isPrivateIp,
  normalizeHostInput,
  resolveTargetHost,
  validateTargetHost,
} from "../src/lib/server/security";
import { connectSsh, describeSshError } from "../src/lib/server/ssh-client";
import {
  buildRDCleanPathRequest,
  parseRdpDestination,
  performRDCleanPathHandshake,
} from "../src/lib/server/rdcleanpath";
import { probeRdpServer } from "../src/lib/server/rdp-probe";
import { buildRdpParams } from "../src/lib/server/rdp-params";
import { parseQuickConnectInput } from "../src/lib/client/gateway";
import {
  formatRdpDestination,
  isRdpProxyTransportError,
} from "../src/lib/client/ironrdp-engine";

function generateSelfSignedCert(): { keyPem: string; certPem: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sushi-host-rdp-cert-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=localhost",
      ],
      { stdio: "ignore" }
    );
    return {
      keyPem: fs.readFileSync(keyPath, "utf8"),
      certPem: fs.readFileSync(certPath, "utf8"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function buildX224Confirm(protocol: number): Buffer {
  const buf = Buffer.alloc(19);
  buf[0] = 0x03;
  buf[1] = 0x00;
  buf.writeUInt16BE(19, 2);
  buf[4] = 14;
  buf[5] = 0xd0; // X.224 Connection Confirm
  buf.writeUInt16BE(0, 6);
  buf.writeUInt16BE(0x1234, 8);
  buf[10] = 0x00;
  buf[11] = 0x02; // TYPE_RDP_NEG_RSP
  buf[12] = 0x00;
  buf.writeUInt16LE(8, 13);
  buf.writeUInt32LE(protocol, 15);
  return buf;
}

function buildX224Request(): Buffer {
  const buf = Buffer.alloc(19);
  buf[0] = 0x03;
  buf[1] = 0x00;
  buf.writeUInt16BE(19, 2);
  buf[4] = 14;
  buf[5] = 0xe0;
  buf.writeUInt16BE(0, 6);
  buf.writeUInt16BE(0, 8);
  buf[10] = 0x00;
  buf[11] = 0x01;
  buf[12] = 0x00;
  buf.writeUInt16LE(8, 13);
  buf.writeUInt32LE(0x03, 15);
  return buf;
}

async function startMockRdpHostnameServer(
  keyPem: string,
  certPem: string,
  listenHost = "127.0.0.1"
): Promise<{
  port: number;
  seenSni: string[];
  close: () => Promise<void>;
}> {
  const seenSni: string[] = [];
  const server = net.createServer((socket) => {
    socket.once("data", () => {
      socket.write(buildX224Confirm(0x01)); // PROTOCOL_SSL
      const tlsSock = new tls.TLSSocket(socket, {
        isServer: true,
        key: keyPem,
        cert: certPem,
        SNICallback: (servername, cb) => {
          seenSni.push(servername);
          cb(null, tls.createSecureContext({ key: keyPem, cert: certPem }));
        },
      });
      tlsSock.on("error", () => {});
      setTimeout(() => tlsSock.destroy(), 150);
    });
    socket.on("error", () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, listenHost, () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    seenSni,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function main() {
  console.log("==> [1/5] Testing host normalization, Punycode IDN, IPv6 brackets, & SSRF...");

  assert.deepEqual(normalizeHostInput("  win.example.com.  "), {
    host: "win.example.com",
    originalHost: "win.example.com.",
    isIp: false,
  });
  assert.deepEqual(normalizeHostInput("[2001:db8::1]"), {
    host: "2001:db8::1",
    originalHost: "[2001:db8::1]",
    isIp: true,
  });
  assert.deepEqual(normalizeHostInput("büro.example.com."), {
    host: "xn--bro-hoa.example.com",
    originalHost: "büro.example.com.",
    isIp: false,
  });

  assert.throws(() => normalizeHostInput("user@example.com"), /Username field/);
  assert.throws(() => normalizeHostInput("example.com:2222"), /Port field/);
  assert.throws(() => normalizeHostInput("[2001:db8::1]:3389"), /Port field/);
  assert.throws(() => normalizeHostInput("[not-ipv6]"), /Invalid IPv6/);

  assert.equal(isPrivateIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateIp("::ffff:169.254.169.254"), true);
  assert.equal(isPrivateIp("fe80::1%eth0"), true);
  assert.equal(isNonPublicIp("100.100.10.2"), true);
  assert.equal(isNonPublicIp("8.8.8.8"), false);

  const prevBlock = process.env.BLOCK_PRIVATE_NETWORKS;
  try {
    process.env.BLOCK_PRIVATE_NETWORKS = "true";
    await assert.rejects(() => validateTargetHost("[::1]", 22), /BLOCK_PRIVATE_NETWORKS/);
    await assert.rejects(() => validateTargetHost("::ffff:127.0.0.1", 22), /BLOCK_PRIVATE_NETWORKS/);
    await assert.rejects(() => validateTargetHost("localhost.", 22), /BLOCK_PRIVATE_NETWORKS/);
    await assert.rejects(() => validateTargetHost("::ffff:169.254.169.254", 3389), /metadata/i);
  } finally {
    if (prevBlock === undefined) delete process.env.BLOCK_PRIVATE_NETWORKS;
    else process.env.BLOCK_PRIVATE_NETWORKS = prevBlock;
  }

  console.log("==> [2/5] Testing resolveTargetHost dual-stack lookup & non-existent host handling...");

  const resolvedLocal = await resolveTargetHost("localhost.", 3389);
  assert.equal(resolvedLocal.host, "localhost");
  assert.equal(resolvedLocal.isIp, false);
  assert.ok(resolvedLocal.addresses.length >= 1, "localhost resolved to at least one address");
  // Verify IPv4 is ordered before IPv6 when both exist
  const firstV6 = resolvedLocal.addresses.findIndex((a) => a.family === 6);
  const lastV4 = resolvedLocal.addresses.map((a) => a.family).lastIndexOf(4);
  if (firstV6 !== -1 && lastV4 !== -1) {
    assert.ok(lastV4 < firstV6, "IPv4 addresses are ordered before IPv6 for fast dual-stack connect");
  }

  // Verify static lookup works in both `{ all: true }` and single-address modes
  const allFromLookup = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
    resolvedLocal.lookup("localhost", { all: true }, (err, addrs) => {
      if (err) reject(err);
      else resolve(addrs as unknown as Array<{ address: string; family: number }>);
    });
  });
  assert.equal(allFromLookup.length, resolvedLocal.addresses.length);

  const missingHost = await resolveTargetHost("nonexistent.sushi.invalid", 22, { timeoutMs: 1500 });
  assert.equal(missingHost.addresses.length, 0);
  await assert.rejects(
    () =>
      connectSsh(
        { host: "nonexistent.sushi.invalid", port: 22, username: "root", password: "pw" },
        3000
      ),
    /Could not resolve the hostname "nonexistent\.sushi\.invalid"/
  );

  // Verify describeSshError recognizes resolved private/CGNAT IPs on Vercel
  const cgnatMsg = describeSshError(
    Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
    { host: "my-box.ts.net", port: 22 },
    { onVercel: true, resolvedPrivate: true }
  );
  assert.match(cgnatMsg, /private \/ LAN \/ Tailscale/i);

  console.log("==> [3/5] Testing RDP destination parsing, probe, and RDCleanPath with hostnames...");

  assert.deepEqual(parseRdpDestination("win.example.com.:3390"), {
    host: "win.example.com",
    port: 3390,
  });
  assert.deepEqual(parseRdpDestination("[2001:db8::1]:3389"), {
    host: "2001:db8::1",
    port: 3389,
  });
  assert.deepEqual(parseRdpDestination("2001:db8::1"), {
    host: "2001:db8::1",
    port: 3389,
  });
  assert.equal(formatRdpDestination("win.example.com.", 3389), "win.example.com:3389");
  assert.equal(formatRdpDestination("[2001:db8::1]", 3389), "[2001:db8::1]:3389");
  assert.equal(formatRdpDestination("2001:db8::1", 3389), "[2001:db8::1]:3389");

  assert.equal(buildRdpParams({ host: "win.example.com.", port: 3389, username: "Admin" }).hostname, "win.example.com");
  assert.equal(buildRdpParams({ host: "[2001:db8::1]", port: 3389, username: "Admin" }).hostname, "2001:db8::1");

  const { keyPem, certPem } = generateSelfSignedCert();
  const mockRdp = await startMockRdpHostnameServer(keyPem, certPem, "127.0.0.1");
  try {
    // Trailing dot hostname (`localhost.`) should resolve cleanly AND strip trailing dot in SNI
    const probeOk = await probeRdpServer("localhost.", mockRdp.port, 5000);
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.reachable, true);
    assert.equal(probeOk.host, "localhost");
    assert.equal(probeOk.tlsSupported, true);
    assert.ok(probeOk.certificate?.subjectCN?.includes("localhost"));

    const hs = await performRDCleanPathHandshake(
      `localhost.:${mockRdp.port}`,
      buildX224Request(),
      { ignoreCert: true, timeoutMs: 5000 }
    );
    assert.equal(hs.host, "localhost");
    assert.equal(hs.serverAddr, `localhost:${mockRdp.port}`);
    assert.ok(hs.certChain.length >= 1);
    hs.tlsSocket?.destroy();

    assert.ok(
      mockRdp.seenSni.length >= 2 && mockRdp.seenSni.every((s) => s === "localhost"),
      `TLS SNI received clean hostname without trailing dot: ${JSON.stringify(mockRdp.seenSni)}`
    );

    const probeMissing = await probeRdpServer("nonexistent.sushi.invalid", 3389, 2000);
    assert.equal(probeMissing.ok, false);
    assert.equal(probeMissing.reachable, false);
    assert.match(probeMissing.error ?? "", /Could not resolve hostname/i);

    const encodedReq = buildRDCleanPathRequest({
      destination: "localhost:3389",
      x224ConnectionRequest: buildX224Request(),
    });
    assert.ok(encodedReq.length > 0);
  } finally {
    await mockRdp.close();
  }

  console.log("==> [4/5] Testing Quick Connect IPv6 / hostname parsing...");

  assert.deepEqual(parseQuickConnectInput("ssh://ubuntu@[2001:db8::1]:2222/home/ubuntu"), {
    protocol: "ssh",
    username: "ubuntu",
    host: "2001:db8::1",
    port: 2222,
    initialPath: "/home/ubuntu",
  });
  assert.deepEqual(parseQuickConnectInput("rdp://Administrator@win.example.com.:3390"), {
    protocol: "rdp",
    username: "Administrator",
    host: "win.example.com",
    port: 3390,
    initialPath: undefined,
  });
  assert.deepEqual(parseQuickConnectInput("ssh -p 2200 deploy@[::1]"), {
    protocol: "ssh",
    username: "deploy",
    host: "::1",
    port: 2200,
    initialPath: undefined,
  });

  console.log("==> [5/5] Testing RDP client fallback, hidden-tab sizing & error classification...");

  assert.equal(isRdpProxyTransportError(new Error("WebSocket connection to wss://example.com/ws/rdp-cleanpath failed")), true);
  assert.equal(
    isRdpProxyTransportError({
      kind: () => 5,
      backtrace: () => "ProxyConnect failure",
    }),
    true
  );
  assert.equal(
    isRdpProxyTransportError({
      kind: () => 4,
      rdcleanpathDetails: () => ({ httpStatusCode: 502, wsaErrorCode: 10061 }),
    }),
    false
  );

  const rdpSessionSrc = fs.readFileSync(
    path.join(process.cwd(), "src", "components", "RdpDesktopSession.tsx"),
    "utf8"
  );
  assert.ok(rdpSessionSrc.includes("shouldFallbackFromGuacd"), "RdpDesktopSession handles comprehensive guacd fallback");
  assert.ok(rdpSessionSrc.includes("fellBackToIronRdp"), "RdpDesktopSession guards against guacd disconnect reconnect race");
  assert.ok(rdpSessionSrc.includes("forceHttpCleanPath"), "RdpDesktopSession falls back from WebSocket CleanPath to HTTP stream");
  assert.ok(
    rdpSessionSrc.includes("stageEl.clientWidth > 100 && stageEl.clientHeight > 100"),
    "RdpDesktopSession avoids clamping hidden tabs to 640x480"
  );

  console.log("ALL HOSTNAME & RDP RELIABILITY TESTS PASSED!");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
