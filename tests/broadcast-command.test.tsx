import assert from "node:assert/strict";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { SessionTab } from "../src/types/connection";

async function main() {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://example.test" });
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { BroadcastCommandModal } = await import("../src/components/BroadcastCommandModal");
  const tab = (id: string, protocol: string) => ({ id, title: id, protocol, profile: { username: "root", host: "same-host", port: 22 } }) as SessionTab;
  const tabs = [tab("first", "ssh"), tab("second", "ssh"), tab("files", "sftp")];
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  let sent: { command: string; ids: string[] } | null = null;
  let closed = false;
  const render = (open: boolean, items = tabs) => root.render(<BroadcastCommandModal open={open} tabs={items} onClose={() => { closed = true; }} onSend={(command, ids) => { sent = { command, ids }; }} />);
  await act(async () => render(true));
  assert.equal(container.querySelectorAll('input[type="checkbox"]').length, 2);
  assert.equal(Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Send to 0 sessions")?.disabled, true);
  const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  await act(async () => { checkboxes[1].click(); });
  const textarea = container.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "uptime");
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const send = Array.from(container.querySelectorAll("button")).find((button) => button.textContent === "Send to 1 session")!;
  assert.equal(send.disabled, false);
  await act(async () => { send.click(); });
  assert.deepEqual(sent, { command: "uptime", ids: ["second"] });
  await act(async () => { Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Select all")!.click(); });
  assert.equal(container.querySelectorAll('input:checked').length, 2);
  await act(async () => render(true, [tabs[0], tabs[2]]));
  assert.equal(container.querySelectorAll('input:checked').length, 1, "closed sessions are excluded");
  await act(async () => { document.querySelector<HTMLButtonElement>('button')!.click(); });
  assert.equal(container.querySelectorAll('input:checked').length, 0);
  await act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" })); });
  assert(closed);
  await act(async () => { render(false); });
  await act(async () => { render(true); });
  assert.equal(container.querySelectorAll('input:checked').length, 0);
  assert.equal(container.querySelector("textarea")!.value, "");
  await act(async () => root.unmount());
  dom.window.close();
  console.log("Broadcast session selection tests passed.");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
