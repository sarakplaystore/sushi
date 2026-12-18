import type { SessionTab } from "@/types/connection";
import { unifiedHostKey } from "./unified-hosts";

/** Match the same machine/account as the sidebar's open-session badge. */
export function findOpenSshTab(
  tabs: SessionTab[],
  host: { host: string; username: string },
  activeTabId: string,
): SessionTab | undefined {
  const key = unifiedHostKey(host);
  const matches = tabs.filter((tab) => tab.protocol === "ssh" && unifiedHostKey(tab.profile) === key);
  return matches.find((tab) => tab.id === activeTabId) ?? matches[0];
}
