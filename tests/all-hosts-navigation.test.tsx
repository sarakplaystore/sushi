import assert from "node:assert/strict";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { HostProfile, SystemCapabilities } from "../src/types/connection";
import type { AuthStatusResponse } from "../src/types/auth";
import {
  DEFAULT_SNIPPETS,
  VAULT_STORAGE_KEY,
  encryptVaultData,
} from "../src/lib/client/crypto-vault";
import { savePersistedTabs } from "../src/lib/client/session-resume";

/**
 * Regression: "stuck in All hosts — can't navigate back to the SSH tab".
 *
 * The All-hosts list (`/?view=hosts`) is an overlay on the workspace stage. The
 * tab bar above it stays clickable, so selecting the Launchpad or any session
 * tab must dismiss the overlay — otherwise the tab highlights a session the
 * list still covers and there is no way back to it. Opening a host from the
 * sidebar while the list is up must land on the session too.
 *
 * The live session used here is SFTP (a fetch-only component); SSH tabs go
 * through the exact same `selectActiveTab` / `openSessionTab` handlers, and the
 * static wiring checks in all-hosts.test.ts cover the SSH path as well.
 */
async function main() {
  console.log("==> All-hosts navigation: the list never traps the tab bar");
  const dom = new JSDOM(
    "<!doctype html><html><body><div id='root'></div></body></html>",
    { url: "https://sushi.example.test/?view=hosts" }
  );
  const oldGlobals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
  })) {
    oldGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const globals = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });

  const authed: AuthStatusResponse = {
    ok: true, authenticated: true, initialized: true, canBootstrapOnDisk: true,
    canBootstrapInteractive: false, mode: "vps", storage: "disk",
    username: "admin", passkeyCount: 0, envConfigured: true,
  };
  const caps: SystemCapabilities = {
    mode: "vps", websocketSsh: false, sshTransport: "serverless",
    serverlessSshExec: true, serverlessSftp: true, rdpGuacd: false,
    rdpProbe: false, serverVault: false, storageBackend: "disk",
    requiresGatewayToken: false, nodeVersion: process.version,
  };
  const oldFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL) => {
    const target = String(url);
    if (target === "/api/auth/status") {
      return new Response(JSON.stringify(authed), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target === "/api/system/capabilities") {
      return new Response(JSON.stringify(caps), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target === "/api/sftp/list") {
      return new Response(JSON.stringify({ ok: true, entries: [], cwd: "/root", elevated: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: false, error: "not available in this test" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  // A saved SSH machine in a device-key vault, plus one restored SFTP tab for it.
  const sshHost: HostProfile = {
    id: "prod-ssh", name: "prod web", protocol: "ssh", host: "203.0.113.10", port: 22,
    username: "root", authMethod: "password", password: "vault-secret",
    tags: [], createdAt: 1, updatedAt: 1,
  };
  const envelope = await encryptVaultData(
    { version: 1, hosts: [sshHost], snippets: DEFAULT_SNIPPETS, sshKeys: [], enforceKeyWhitelist: false },
    null
  );
  dom.window.localStorage.setItem(VAULT_STORAGE_KEY, JSON.stringify(envelope));
  savePersistedTabs(
    [{
      id: "tab-sftp-1", title: "prod web", protocol: "sftp",
      profile: { ...sshHost, protocol: "sftp", password: undefined },
      hostId: "prod-ssh", createdAt: 1, updatedAt: 2, runId: null,
    }],
    "tab-sftp-1",
    2
  );

  const { createRoot } = await import("react-dom/client");
  const { SushiWorkspace } = await import("../src/components/SushiWorkspace");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const settle = async () => { for (let i = 0; i < 8; i += 1) await flush(); };

  const buttons = () => Array.from(container.querySelectorAll("button"));
  const byText = (label: string) =>
    buttons().find((b) => (b.textContent || "").trim() === label);
  const byTextIncludes = (label: string) =>
    buttons().find((b) => (b.textContent || "").includes(label));
  const click = async (button: Element | undefined, what: string) => {
    assert(button, `button not found: ${what}`);
    await act(async () => { (button as HTMLButtonElement).click(); await settle(); });
  };
  // The All-hosts page is the only place with this button.
  const listShown = () => Boolean(byTextIncludes("Back to workspace"));
  // The tab bar is the h-11 header; the All-hosts page has its own <header>.
  const tabBar = () => container.querySelector("header.h-11")!;
  const tabButton = (label: string) =>
    Array.from(tabBar().querySelectorAll("button")).find((b) => (b.textContent || "").includes(label));
  // Each session tab renders a wrapper that is either visible or `hidden`.
  // Several tabs may be mounted; the visible one (if any) is the active session.
  const sessionWrappers = () =>
    Array.from(container.querySelectorAll("div")).filter((el) =>
      (el.className === "h-full w-full" || el.className === "hidden") &&
      typeof el.firstElementChild?.className === "string" &&
      el.firstElementChild.className.startsWith("relative flex h-full w-full flex-col overflow-hidden")
    );
  const visibleSession = () => sessionWrappers().find((el) => el.className === "h-full w-full");
  const search = () => dom.window.location.search;

  try {
    await act(async () => { root.render(<SushiWorkspace />); await settle(); });

    // 1. Landing on /?view=hosts shows the list, with the restored session tab
    //    present in the tab bar underneath it.
    assert(listShown(), "the All-hosts list renders for /?view=hosts");
    assert(tabButton("prod web"), "the restored SFTP session tab is in the tab bar");
    assert(tabButton("All hosts"), "the tab bar has an All hosts tab");
    assert.equal(tabButton("All hosts")?.getAttribute("aria-current"), "page", "the All hosts tab is the active one");
    assert.notEqual(tabButton("prod web")?.getAttribute("aria-current"), "page", "the covered session tab is not highlighted");
    assert.equal(visibleSession(), undefined, "no session is active behind the list");

    // 2. THE BUG: clicking the session tab must leave the list and reveal it.
    await click(tabButton("prod web"), "the SFTP session tab");
    assert(!listShown(), "selecting a session tab dismisses the All-hosts overlay");
    assert(visibleSession(), "the session is revealed, not covered");
    assert.equal(tabButton("prod web")?.getAttribute("aria-current"), "page");
    assert.equal(search(), "", "leaving the list clears ?view=hosts from the URL");

    // 3. The All hosts tab re-enters the list on a reloadable URL.
    await click(tabButton("All hosts"), "the All hosts tab");
    assert(listShown(), "the All hosts tab opens the list again");
    assert.equal(search(), "?view=hosts", "entering the list gives it a real URL");
    assert.equal(visibleSession(), undefined, "no session is active behind the list again");
    assert.equal(tabButton("All hosts")?.getAttribute("aria-current"), "page");
    assert.notEqual(tabButton("prod web")?.getAttribute("aria-current"), "page");

    // 4. Launchpad also leaves the list.
    await click(tabButton("Launchpad"), "the Launchpad tab");
    assert(!listShown(), "the Launchpad tab dismisses the list");
    assert.equal(search(), "");
    assert(byTextIncludes("Recently Connected") || byTextIncludes("Quick Connect") || container.textContent?.includes("Launchpad"), "the launchpad is shown");

    // 5. Opening a host from the sidebar while the list is up lands on the
    //    session, never behind the overlay.
    await click(tabButton("All hosts"), "the All hosts tab");
    assert(listShown());
    const sidebarSftp = container.querySelector('button[aria-label="Open prod web as SFTP"]');
    await click(sidebarSftp ?? undefined, "the sidebar SFTP action");
    assert(!listShown(), "opening a host from the sidebar dismisses the list");
    assert(visibleSession(), "the newly opened session is visible");
    assert.equal(search(), "");

    // 6. Opening a way in from the list itself still works, and "Back to
    //    workspace" remains a way out.
    await click(tabButton("All hosts"), "the All hosts tab");
    assert(listShown());
    const rowSftp = container.querySelector('button[aria-label="Open prod web via SFTP"]');
    await click(rowSftp ?? undefined, "the list row SFTP action");
    assert(!listShown(), "a row's way in opens the session and leaves the list");
    assert(visibleSession(), "the row's session is visible");

    await click(tabButton("All hosts"), "the All hosts tab");
    assert(listShown());
    await click(byTextIncludes("Back to workspace"), "Back to workspace");
    assert(!listShown(), "Back to workspace leaves the list");
    assert.equal(search(), "");

    console.log("ALL HOSTS NAVIGATION TESTS PASSED!");
  } finally {
    await act(async () => { root.unmount(); await flush(); });
    globalThis.fetch = oldFetch;
    if (previousAct === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
    else globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
    for (const [key, descriptor] of oldGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    dom.window.close();
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
