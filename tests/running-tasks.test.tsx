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

  dom.window.close();
  console.log("Running tasks gateway fallback tests passed.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
