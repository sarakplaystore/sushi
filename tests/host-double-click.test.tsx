import assert from "node:assert/strict";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { HostProfile } from "../src/types/connection";

console.log("==> Testing double-click to open a host in the host list...");

async function main() {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://sushi.example.test/",
  });
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    MouseEvent: dom.window.MouseEvent,
  })) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const { createRoot } = await import("react-dom/client");
    const { HostNavList } = await import("../src/components/HostNavList");
    const { mergeHosts } = await import("../src/lib/client/unified-hosts");

    const ssh: HostProfile = {
      id: "ssh-1",
      name: "Ubuntu box",
      protocol: "ssh",
      host: "193.123.121.51",
      port: 22,
      username: "ubuntu",
      authMethod: "password",
      createdAt: 1,
      updatedAt: 1,
    };
    const sftp: HostProfile = { ...ssh, id: "sftp-1", protocol: "sftp" };
    const [entry] = mergeHosts([ssh, sftp]);
    assert(entry, "mergeHosts produced a merged host");

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
    const opens: unknown[][] = [];
    const onOpen = (...args: unknown[]) => { opens.push(args); };

    await act(async () => {
      root.render(
        <HostNavList
          hosts={[entry]}
          protocolFilter="all"
          onProtocolFilterChange={() => {}}
          search=""
          onSearchChange={() => {}}
          onOpen={onOpen}
          onEdit={() => {}}
        />
      );
      await flush();
    });

    const buttons = Array.from(container.querySelectorAll("button"));
    const main = buttons.find((b) => (b.getAttribute("title") || "").includes("double-click to open"));
    assert(main, "the main host button advertises double-click to open");
    const row = main!.closest("div.group") as HTMLElement;
    assert(row, "host row is rendered");

    // One click selects only; it must not open an SSH session.
    await act(async () => {
      main!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
      await flush();
    });
    assert.equal(opens.length, 0, "a single click does not open the host");
    assert.match(row.className, /ring-1/, "a single click selects the row");

    // Double click opens once.
    await act(async () => {
      main!.dispatchEvent(new dom.window.MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      await flush();
    });
    assert.equal(opens.length, 1, "double click opens the host");
    assert.equal(opens[0][0], entry, "double click passes the merged host");
    assert.equal(opens[0][1], undefined, "double click uses the default (SSH) protocol");

    // Keyboard activation (detail === 0) still opens for accessibility.
    await act(async () => {
      main!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 0 }));
      await flush();
    });
    assert.equal(opens.length, 2, "keyboard activation still opens the host");

    // Explicit protocol buttons keep their one-click behavior.
    const sftpButton = buttons.find((b) => b.getAttribute("aria-label") === `Open ${entry.name} as SFTP`);
    assert(sftpButton, "SFTP action button exists");
    await act(async () => {
      sftpButton!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
      await flush();
    });
    assert.equal(opens.length, 3, "the explicit SFTP button works on one click");
    assert.equal(opens[2][1], "sftp", "SFTP button opens SFTP");

    await act(async () => {
      root.unmount();
      await flush();
    });
    console.log("Double-click host list tests passed.");
  } finally {
    globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
