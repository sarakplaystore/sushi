import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import { Server as SshServer } from "ssh2";
import { utils as sshUtils } from "ssh2";
import { connectSsh } from "../src/lib/server/ssh-client";

console.log("==> Testing SSH authentication priority (private key first, then password)...");

async function main() {
  const { privateKey: hostKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const clientKeys = sshUtils.generateKeyPairSync("ed25519");
  const rsaPair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encryptedKey = rsaPair.privateKey
    .export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pk8pass" })
    .toString();

  let authMode: "key-only" | "password-only" | "none" | "key-or-password" = "key-or-password";
  const keyAllowed = (mode: typeof authMode) =>
    mode === "key-only" || mode === "key-or-password";
  let attempts: string[] = [];

  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    client.on("authentication", (ctx) => {
      attempts.push(ctx.method);
      let keyOk = false;
      if (ctx.method === "publickey" && ctx.key) {
        const offered = sshUtils.parseKey(
          `${ctx.key.data.subarray(4, 4 + ctx.key.data.readUInt32BE(0)).toString("latin1")} ${ctx.key.data.toString("base64")}`
        );
        const offeredKey = Array.isArray(offered) ? offered[0] : offered;
        keyOk =
          !(offeredKey instanceof Error) &&
          (!ctx.signature ||
            !ctx.blob ||
            offeredKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true);
      }
      const passwordOk = ctx.method === "password" && ctx.password === "good-pass";
      const accept =
        (authMode === "key-only" && keyOk) ||
        (authMode === "password-only" && passwordOk) ||
        (authMode === "key-or-password" && (keyOk || passwordOk));
      // On the publickey check (no signature), accept the public key with
      // PK_OK; on the signed round, verify possession before accepting.
      if (ctx.method === "publickey" && !ctx.signature) {
        if (keyOk && keyAllowed(authMode)) ctx.accept();
        else ctx.reject(["password", "publickey"]);
      } else if (accept) {
        ctx.accept();
      } else {
        ctx.reject(["password", "publickey"]);
      }
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("pty", (acceptPty) => acceptPty?.());
        session.on("exec", (acceptExec) => {
          const stream = acceptExec();
          stream.exit(0);
          stream.end();
        });
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const base = { host: "127.0.0.1", port, username: "tester" };

  try {
    // 1. Both credentials saved, key accepted: key is tried first even though
    //    ssh2's default order would try the password first.
    console.log("  [1] key accepted, password wrong");
    authMode = "key-or-password";
    attempts = [];
    const keySession = await connectSsh({
      ...base,
      authMethod: "privateKey",
      privateKey: clientKeys.private,
      password: "wrong-pass",
    });
    keySession.client.end();
    assert.ok(attempts.includes("publickey"), "publickey was attempted");
    const fallbackIdx = attempts.findIndex(
      (m) => m === "password" || m === "keyboard-interactive"
    );
    assert.ok(
      fallbackIdx === -1 || attempts.indexOf("publickey") < fallbackIdx,
      "publickey precedes password and keyboard-interactive"
    );
    assert.ok(!attempts.includes("password"), "a valid key short-circuits the password fallback");

    // 2. Key rejected by the server, password accepted: password is the fallback.
    authMode = "password-only";
    attempts = [];
    const passwordSession = await connectSsh({
      ...base,
      authMethod: "privateKey",
      privateKey: clientKeys.private,
      password: "good-pass",
    });
    passwordSession.client.end();
    assert.equal(attempts[0], "none");
    assert.equal(attempts[1], "publickey", "the private key is tried before the password");
    assert.ok(attempts.includes("password"), "password is tried when the key fails");

    // 3. Useless private key (passphrase missing) with a password: fall back.
    authMode = "password-only";
    attempts = [];
    const fallbackSession = await connectSsh({
      ...base,
      authMethod: "privateKey",
      privateKey: encryptedKey,
      password: "good-pass",
    });
    fallbackSession.client.end();
    assert.ok(attempts.includes("password"), "an unusable key falls back to the password");

    // 4. Both rejected: the error explains that both were tried.
    authMode = "none";
    attempts = [];
    await assert.rejects(
      () =>
        connectSsh({
          ...base,
          authMethod: "privateKey",
          privateKey: clientKeys.private,
          password: "wrong-pass",
        }),
      /rejected both the private key and the password/
    );
    assert.ok(attempts.includes("publickey") && attempts.includes("password"));

    // 5. Key-only host keeps working.
    console.log("  [5] key only");
    authMode = "key-only";
    attempts = [];
    const keyOnly = await connectSsh({
      ...base,
      authMethod: "privateKey",
      privateKey: clientKeys.private,
    });
    keyOnly.client.end();
    assert.ok(attempts.includes("publickey"));
    assert.ok(!attempts.includes("password"));

    // 6. Password-only host (no key saved) keeps working.
    authMode = "password-only";
    attempts = [];
    const pwOnly = await connectSsh({
      ...base,
      authMethod: "password",
      password: "good-pass",
    });
    pwOnly.client.end();
    assert.ok(!attempts.includes("publickey"), "no publickey attempt without a key");
    assert.ok(attempts.includes("password"));

    // 7. Keyboard-interactive (PAM) with a saved password works as last resort.
    console.log("  [7] pam fallback");
    authMode = "key-only";
    attempts = [];
    const serverWithPam = new SshServer({ hostKeys: [hostKey] }, (client) => {
      client.on("authentication", (ctx) => {
        attempts.push(`pam:${ctx.method}`);
        if (ctx.method === "keyboard-interactive") {
          (ctx as any).prompt(["Password: "], (answers: string[]) => {
            if (answers[0] === "good-pass") ctx.accept();
            else ctx.reject(["publickey", "keyboard-interactive"]);
          });
        } else {
          ctx.reject(["publickey", "keyboard-interactive"]);
        }
      });
      client.on("ready", () => {
        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec) => {
            const stream = acceptExec();
            stream.exit(0);
            stream.end();
          });
        });
      });
    });
    await new Promise<void>((resolve) => serverWithPam.listen(0, "127.0.0.1", () => resolve()));
    const pamPort = (serverWithPam.address() as net.AddressInfo).port;
    try {
      const pamSession = await connectSsh({
        ...base,
        port: pamPort,
        authMethod: "privateKey",
        privateKey: clientKeys.private,
        password: "good-pass",
      });
      pamSession.client.end();
      assert.equal(attempts[0], "pam:none");
      assert.equal(attempts[1], "pam:publickey");
      assert.ok(attempts.includes("pam:keyboard-interactive"));
    } finally {
      await new Promise<void>((resolve) => serverWithPam.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
