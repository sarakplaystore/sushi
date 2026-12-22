import assert from "node:assert/strict";
import { Terminal } from "@xterm/headless";
import type { ILinkProvider, Terminal as XtermTerminal } from "@xterm/xterm";
import {
  buildIpLinksForLine,
  findCopyableIpMatches,
  isValidIpv4,
  registerCopyableIpLinks,
} from "../src/lib/client/terminal-ip-links";

// ---- matching ---------------------------------------------------------------
assert.equal(isValidIpv4("193.123.115.76"), true);
assert.equal(isValidIpv4("999.1.1.1"), false);
assert.equal(isValidIpv4("1.2.3"), false);
assert.equal(isValidIpv4("example.com"), false);

const banner = findCopyableIpMatches("(ubuntu@193.123.115.76:22)");
assert.deepEqual(banner, [{ ip: "193.123.115.76", start: 8, end: 22 }], "banner IP, without the port");
assert.deepEqual(findCopyableIpMatches("version 1.2.3 build 10.20.30.40.50"), [], "versions are not IPs");
assert.deepEqual(findCopyableIpMatches("bad 999.1.1.1"), [], "invalid octets are not IPs");
assert.deepEqual(
  findCopyableIpMatches("ping 8.8.8.8."),
  [{ ip: "8.8.8.8", start: 5, end: 12 }],
  "a sentence-ending period does not hide the IP",
);
assert.deepEqual(
  findCopyableIpMatches("a 1.1.1.1 b 2.2.2.2:22").map((m) => m.ip),
  ["1.1.1.1", "2.2.2.2"],
  "multiple IPs per line, ports excluded",
);
assert.deepEqual(
  findCopyableIpMatches("open https://203.0.113.9/admin"),
  [],
  "URLs stay with the WebLinks addon",
);

async function main() {
  const term = new Terminal({ cols: 60, rows: 6, allowProposedApi: true });
  const copied: string[] = [];
  const hovers: string[] = [];
  let leaves = 0;
  await new Promise<void>((resolve) =>
    term.write("(ubuntu@193.123.115.76:22)\r\nsee http://10.0.0.1:8080/x and 8.8.8.8.\r\n", resolve)
  );
  const callbacks = {
    onCopy: (ip: string) => copied.push(ip),
    showHover: (_event: MouseEvent, ip: string) => hovers.push(ip),
    hideHover: () => {
      leaves += 1;
    },
  };

  const bannerLinks = buildIpLinksForLine(term, 1, callbacks);
  assert.equal(bannerLinks?.length, 1);
  const link = bannerLinks![0];
  assert.equal(link.text, "193.123.115.76");
  assert.deepEqual(link.range, {
    start: { x: 9, y: 1 },
    end: { x: 22, y: 1 },
  });
  assert.deepEqual(link.decorations, { pointerCursor: true, underline: true });
  link.activate({} as MouseEvent, link.text);
  assert.deepEqual(copied, ["193.123.115.76"], "activating the link copies the IP");
  link.hover?.({} as MouseEvent, link.text);
  link.leave?.({} as MouseEvent, link.text);
  assert.deepEqual(hovers, ["193.123.115.76"]);
  assert.equal(leaves, 1);

  const secondLinks = buildIpLinksForLine(term, 2, callbacks);
  assert.deepEqual(
    secondLinks?.map((l) => l.text),
    ["8.8.8.8"],
    "the URL's IP is skipped, the bare one is linked",
  );
  assert.equal(buildIpLinksForLine(term, 3, callbacks), undefined, "no IP, no links");

  // Registering wires the provider through term.registerLinkProvider (the
  // headless build has no such API, so wrap its buffer in a minimal fake).
  let provider: ILinkProvider | undefined;
  let providerDisposed = false;
  const fakeTerm = {
    buffer: term.buffer,
    element: null,
    registerLinkProvider: (p: ILinkProvider) => {
      provider = p;
      return { dispose: () => { providerDisposed = true; } };
    },
  } as unknown as XtermTerminal;
  const disposable = registerCopyableIpLinks(fakeTerm, (ip) => copied.push(ip));
  assert.ok(provider, "a link provider was registered");
  const provided = await new Promise<ReturnType<typeof buildIpLinksForLine>>((resolve) => {
    provider!.provideLinks(1, (links) => resolve(links));
  });
  assert.equal(provided?.[0]?.text, "193.123.115.76");
  provided![0].activate({} as MouseEvent, provided![0].text);
  assert.deepEqual(copied, ["193.123.115.76", "193.123.115.76"]);
  disposable.dispose();
  assert.equal(providerDisposed, true);

  term.dispose();
  console.log("terminal IP link tests passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
