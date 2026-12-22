import assert from "node:assert/strict";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { ConnectionCredentials } from "../src/types/connection";

/**
 * "Running tasks" with an attached gateway. A browser hides why a gateway request failed
 * (offline, CORS, or an older full Sushi without this route), so the dialog showed only
 * Safari's "Load failed" although this site could list the tasks.
 */
async function main() {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://sushi.example.test/" });
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { RunningTasksButton } = await import("../src/components/RunningTasksButton");

  // The dialog waits 20 s for a server; here that limit passes at once, except while leaving it.
  let limit = 1;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, ms?: number) => realSetTimeout(run, ms === 20000 ? limit : ms)) as typeof setTimeout;

  type Answer = (signal: AbortSignal) => Response | Promise<Response>;
  const profile: ConnectionCredentials = { host: "192.0.2.10", port: 22, username: "ubuntu", authMethod: "password", password: "secret" };
  const gateway = "wss://gateway.example.test";
  const GATEWAY = "https://gateway.example.test/api/ssh/tasks";
  const SITE = "/api/ssh/tasks";
  const listed: Answer = () => Response.json({ ok: true, tasks: [{ pid: 42, name: "server.js", command: "node server.js", user: "ubuntu", cpu: 1, memory: 2, elapsed: "01:00", system: false }] });
  const failed = (status: number, error: string): Answer => () => Response.json({ ok: false, error }, { status });
  const blocked: Answer = () => { throw new TypeError("Load failed"); };
  const silent: Answer = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));

  /** Clicks the button: what the dialog ends up showing, and which servers were asked for it. */
  async function open(gatewayUrl: string, answers: Record<string, Answer>, leave?: "close" | "unmount") {
    const asked: string[] = [];
    limit = leave ? 20000 : 1;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      asked.push(url);
      init.signal!.throwIfAborted();
      return answers[url](init.signal!);
    }) as typeof fetch;
    const container = document.getElementById("root")!;
    const root = createRoot(container);
    await act(async () => root.render(<RunningTasksButton profile={profile} gatewaySettings={{ gatewayUrl, gatewayToken: "token" }} />));
    await act(async () => {
      container.querySelector("button")!.click();
      if (leave === "unmount") root.unmount();
    });
    if (leave === "close") await act(async () => container.querySelector<HTMLElement>("[aria-label='Close']")!.click());
    await act(async () => { await new Promise((resolve) => realSetTimeout(resolve, 25)); });
    const shown = { asked, tasks: container.querySelectorAll("tbody tr").length, error: container.querySelector("[role='alert']")?.textContent ?? "" };
    await act(async () => root.unmount());
    return shown;
  }

  assert.deepEqual(await open(gateway, { [GATEWAY]: listed }), { asked: [GATEWAY], tasks: 1, error: "" }, "a gateway that answers is the only server asked");
  assert.deepEqual(await open(gateway, { [GATEWAY]: failed(502, "Authentication failed"), [SITE]: listed }), { asked: [GATEWAY], tasks: 0, error: "Authentication failed" }, "a real answer from the gateway is shown, not retried elsewhere");
  for (const [problem, answer] of Object.entries({ "blocked by the browser": blocked, "without the route": failed(404, "not served"), "that never answers": silent })) {
    assert.deepEqual(await open(gateway, { [GATEWAY]: answer, [SITE]: listed }), { asked: [GATEWAY, SITE], tasks: 1, error: "" }, `a gateway ${problem} falls back to this site`);
  }

  // Neither server can list them: name the gateway's problem and this site's.
  const unreachable = failed(502, "Could not reach 192.0.2.10:22");
  assert.match((await open(gateway, { [GATEWAY]: blocked, [SITE]: unreachable })).error, /gateway did not answer.*ALLOWED_ORIGIN.*Could not reach 192\.0\.2\.10:22/);
  assert.match((await open(gateway, { [GATEWAY]: failed(404, "not served"), [SITE]: unreachable })).error, /Update the attached gateway.*Could not reach 192\.0\.2\.10:22/);
  assert.match((await open(gateway, { [GATEWAY]: silent, [SITE]: silent })).error, /gateway took too long.*host took too long/);

  for (const leave of ["close", "unmount"] as const) {
    assert.deepEqual(await open(gateway, { [GATEWAY]: silent, [SITE]: listed }, leave), { asked: [GATEWAY], tasks: 0, error: "" }, `${leave}: a cancelled request is not repeated on this site`);
  }

  assert.deepEqual(await open("", { [SITE]: listed }), { asked: [SITE], tasks: 1, error: "" });
  assert.match((await open("", { [SITE]: blocked })).error, /^Could not reach Sushi/, "the browser's own wording is never shown");
  assert.equal((await open("", { [SITE]: silent })).error, "The host took too long to answer.");

  // ---- terminating a task from the dialog -----------------------------------
  const both: Answer = () => Response.json({ ok: true, tasks: [
    { pid: 42, name: "server.js", command: "node server.js", user: "ubuntu", cpu: 1, memory: 2, elapsed: "01:00", system: false },
    { pid: 43, name: "worker", command: "python3 worker.py", user: "ubuntu", cpu: 1, memory: 2, elapsed: "02:00", system: false },
  ] });
  const onlyWorker: Answer = () => Response.json({ ok: true, tasks: [
    { pid: 43, name: "worker", command: "python3 worker.py", user: "ubuntu", cpu: 1, memory: 2, elapsed: "02:00", system: false },
  ] });

  /** Opens the dialog, terminates PID 42 through the two-step confirm, reports what happened. */
  async function stopFlow(answers: { list: Answer[]; stop: Record<string, Answer> }) {
    const asked: string[] = [];
    let lists = 0;
    limit = 1;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      init.signal!.throwIfAborted();
      const body = JSON.parse(String(init.body ?? "{}")) as { action?: string; pid?: number; name?: string };
      asked.push(String(url) + (body.action ? `:${body.action}` : ""));
      if (body.action === "stop") {
        assert.equal(body.pid, 42);
        assert.equal(body.name, "server.js");
        return answers.stop[String(url)](init.signal!);
      }
      const answer = answers.list[Math.min(lists++, answers.list.length - 1)];
      return answer(init.signal!);
    }) as typeof fetch;
    const container = document.getElementById("root")!;
    const root = createRoot(container);
    await act(async () => root.render(<RunningTasksButton profile={profile} gatewaySettings={{ gatewayUrl: gateway, gatewayToken: "token" }} />));
    const flush = () => act(async () => { await new Promise((resolve) => realSetTimeout(resolve, 30)); });
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label);
    await act(async () => container.querySelector("button")!.click());
    await flush();
    assert.equal(container.querySelectorAll("tbody tr").length, 2, "both tasks listed before stopping");
    await act(async () => button("Terminate server.js (PID 42)")!.click());
    await flush();
    assert.ok(button("Confirm terminate server.js (PID 42)"), "the first click only asks for confirmation");
    await act(async () => button("Confirm terminate server.js (PID 42)")!.click());
    await flush();
    await flush();
    const shown = {
      asked,
      rows: container.querySelectorAll("tbody tr").length,
      error: container.querySelector("[role='alert']")?.textContent ?? "",
      notice: [...container.querySelectorAll("p")].map((p) => p.textContent ?? "").find((t) => t.startsWith("Stopped")) ?? "",
    };
    await act(async () => root.unmount());
    return shown;
  }

  const stopOk: Answer = () => Response.json({ ok: true, pid: 42, signalled: 2, left: 0 });
  assert.deepEqual(
    await stopFlow({ list: [both, onlyWorker], stop: { [GATEWAY]: stopOk } }),
    { asked: [GATEWAY, `${GATEWAY}:stop`, GATEWAY], rows: 1, error: "", notice: "Stopped server.js (PID 42) and 1 child process." },
    "a stopped task is reported and the list refreshes without it",
  );
  assert.deepEqual(
    await stopFlow({ list: [both], stop: { [GATEWAY]: failed(502, "Could not stop that task.") } }),
    { asked: [GATEWAY, `${GATEWAY}:stop`], rows: 2, error: "Could not stop that task.", notice: "" },
    "a failed stop is shown and the task stays listed",
  );
  assert.deepEqual(
    await stopFlow({ list: [both, onlyWorker], stop: { [GATEWAY]: failed(404, "not served"), [SITE]: stopOk } }),
    { asked: [GATEWAY, `${GATEWAY}:stop`, `${SITE}:stop`, GATEWAY], rows: 1, error: "", notice: "Stopped server.js (PID 42) and 1 child process." },
    "an older gateway without the stop route falls back to this site",
  );
  // An old gateway answers a stop with a plain list (200, tasks, no result):
  // that must fall back too, never be mistaken for "stopped".
  assert.deepEqual(
    await stopFlow({ list: [both, onlyWorker], stop: { [GATEWAY]: both, [SITE]: stopOk } }),
    { asked: [GATEWAY, `${GATEWAY}:stop`, `${SITE}:stop`, GATEWAY], rows: 1, error: "", notice: "Stopped server.js (PID 42) and 1 child process." },
    "a gateway list in reply to stop falls back to this site",
  );

  // ---- strict protection: core system tasks are locked, never terminable -----
  // Rows arrive without any critical flag (an older gateway), so this also
  // proves the dialog itself classifies and refuses them.
  const protectedListing: Answer = () => Response.json({ ok: true, tasks: [
    { pid: 99, name: "sshd", command: "sshd: ubuntu [priv]", user: "root", cpu: 2, memory: 0.9, elapsed: "00:01", system: false },
    { pid: 100, name: "dockerd", command: "/usr/bin/dockerd --group docker", user: "root", cpu: 0.2, memory: 3.7, elapsed: "3-13:38:58", system: false },
    { pid: 42, name: "server.js", command: "node server.js", user: "ubuntu", cpu: 1, memory: 2, elapsed: "01:00", system: false },
  ] });
  async function protectedFlow() {
    const asked: string[] = [];
    limit = 1;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body ?? "{}")) as { action?: string };
      asked.push(String(url) + (body.action ? `:${body.action}` : ""));
      assert.notEqual(body.action, "stop", "a protected task is never sent to the host as a stop request");
      return protectedListing(init.signal!);
    }) as typeof fetch;
    const container = document.getElementById("root")!;
    const root = createRoot(container);
    await act(async () => root.render(<RunningTasksButton profile={profile} gatewaySettings={{ gatewayUrl: gateway, gatewayToken: "token" }} />));
    const flush = () => act(async () => { await new Promise((resolve) => realSetTimeout(resolve, 30)); });
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label);
    const protectedButton = (name: string) =>
      [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label")?.includes(`Protected system task ${name}`));
    await act(async () => container.querySelector("button")!.click());
    await flush();
    assert.equal(container.querySelectorAll("tbody tr").length, 3, "all three tasks listed");
    assert.match(container.textContent || "", /Strict protection:/, "the strict warning banner is shown");
    assert.equal(button("Terminate sshd (PID 99)"), undefined, "sshd has no Terminate button");
    assert.equal(button("Terminate dockerd (PID 100)"), undefined, "dockerd has no Terminate button");
    assert.ok(button("Terminate server.js (PID 42)"), "an ordinary task keeps its Terminate button");
    assert.ok(protectedButton("sshd"), "sshd shows as Protected instead");
    await act(async () => protectedButton("sshd")!.click());
    await flush();
    const shown = {
      asked,
      rows: container.querySelectorAll("tbody tr").length,
      error: container.querySelector("[role='alert']")?.textContent ?? "",
    };
    await act(async () => root.unmount());
    return shown;
  }
  const protectedShown = await protectedFlow();
  assert.deepEqual(protectedShown.asked, [GATEWAY], "only the listing was requested — no stop call at all");
  assert.match(
    protectedShown.error,
    /Refused: sshd \(PID 99\) is a protected system task\. Terminating SSH can sever this session and lock you out/,
    "clicking Protected tells the user strictly why",
  );
  assert.equal(protectedShown.rows, 3, "nothing was terminated");

  dom.window.close();
  console.log("Running tasks gateway fallback tests passed.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
