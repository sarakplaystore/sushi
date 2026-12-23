import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { looksLikeIdleShellPrompt } from "../src/components/SshTerminalSession";

console.log("==> Testing that SSH reconnect returns to the home directory...");

// Idle shell prompts (bash, root, zsh, ANSI-colored PS1) are safe to cd from.
assert.ok(looksLikeIdleShellPrompt("ubuntu@vps:~$ "));
assert.ok(looksLikeIdleShellPrompt("root@vps:~# "));
assert.ok(looksLikeIdleShellPrompt("\x1b[32mubuntu@vps\x1b[0m:/var/www$ "));
assert.ok(looksLikeIdleShellPrompt("➜  ~ "));
assert.ok(looksLikeIdleShellPrompt("last output\r\nubuntu@vps:~$ "));

// A foreground command still running must NOT receive an injected `cd`.
assert.equal(looksLikeIdleShellPrompt(""), false);
assert.equal(looksLikeIdleShellPrompt("ubuntu@vps:~$ sudo apt upgrade\nReading package lists..."), false);
assert.equal(looksLikeIdleShellPrompt("top - 10:00:00 up 1 day,  1 user"), false);
assert.equal(looksLikeIdleShellPrompt("Password for ubuntu: "), false);

const source = readFileSync("src/components/SshTerminalSession.tsx", "utf8");
assert.match(source, /const goHomeOnReconnect = reconnecting && reconnectToHomeRef\.current/);
assert.match(source, /if \(goHomeOnReconnect\) \{\s*cwdRef\.current = "~";\s*setCurrentCwd\("~"\);/);
assert.match(source, /reconnectToHomeRef\.current = true;\s*setConnectSeq/);
assert.match(source, /reconnectToHomeRef\.current = !hasCurrentSavedPty\(\)/);
assert.match(source, /looksLikeIdleShellPrompt\(replayText\)/);
assert.match(source, /data: 'cd "\$HOME"\\r'/);
assert.match(source, /if \(!savedPty && !reconnecting && initialPath/);

const readme = readFileSync("README.md", "utf8");
assert.match(readme, /\*\*Reconnect\*\* in the terminal header returns the shell to the login home\s+directory/);

console.log("SSH reconnect home-directory tests passed.");
