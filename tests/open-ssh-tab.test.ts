import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findOpenSshTab } from "../src/lib/client/open-ssh-tab";
import type { SessionTab } from "../src/types/connection";

const makeTab = (id: string, protocol: "ssh" | "sftp", host = "server", username = "root") => ({
  id, protocol, profile: { host, username },
}) as SessionTab;
const tabs = [makeTab("files", "sftp"), makeTab("first", "ssh"), makeTab("second", "ssh"), makeTab("other", "ssh", "server", "other")];
assert.equal(findOpenSshTab(tabs, { host: " SERVER ", username: "ROOT" }, "launchpad")?.id, "first");
assert.equal(findOpenSshTab(tabs, { host: "server", username: "root" }, "second")?.id, "second");
assert.equal(findOpenSshTab(tabs, { host: "server", username: "missing" }, "launchpad"), undefined);
assert.equal(findOpenSshTab([tabs[0]], { host: "server", username: "root" }, "files"), undefined);
const nav = readFileSync("src/components/HostNavList.tsx", "utf8");
const workspace = readFileSync("src/components/SushiWorkspace.tsx", "utf8");
assert.match(nav, /onOpen\(entry, "ssh", true\)/);
assert.match(workspace, /wanted === "ssh" && !duplicate/);
assert.match(workspace, /selectActiveTab\(existing.id\)/);
assert.match(nav, /Duplicate SSH session for/);
assert.doesNotMatch(workspace, /Duplicate SSH session for/);
console.log("Open and duplicate SSH tab tests passed.");
