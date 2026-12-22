import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  commonPathPrefix,
  completePath,
  formatPathCompletionCandidates,
  getPathCompletionContext,
  normalizePosixPath,
  pathCompletionCandidatesFromSftpEntries,
  resolvePathCompletionDirectory,
  type PathCompletionCandidate,
} from "../src/lib/client/path-completion";

console.log("==> Testing Tab path completion for folder names...");

const dir = (name: string): PathCompletionCandidate => ({ name, isDirectory: true });
const file = (name: string): PathCompletionCandidate => ({ name, isDirectory: false });

const home = [
  dir("Documents"),
  dir("Downloads"),
  dir("Dotfiles"),
  dir(".docker"),
  file("notes.txt"),
  file("todo.md"),
];

// ---- context: which folder is being listed, and what prefix matches inside it ----
const ctx = getPathCompletionContext("cd /home/ubuntu/Do", "cd /home/ubuntu/Do".length);
assert.equal(ctx.directory, "/home/ubuntu");
assert.equal(ctx.base, "Do");

const relative = getPathCompletionContext("ls src/lo", 9);
assert.equal(relative.directory, "src");
assert.equal(relative.base, "lo");

const afterSpace = getPathCompletionContext("cd ", 3);
assert.equal(afterSpace.directory, "");
assert.equal(afterSpace.base, "");
assert.equal(afterSpace.tokenStart, 3);

const tilde = getPathCompletionContext("cd ~/Do", 7);
assert.equal(tilde.directory, "~");
assert.equal(tilde.base, "Do");

// ---- one folder matches: finish it and step inside with a slash ----
const unique = completePath("cd /home/ubuntu/Do", 18, [dir("Documents"), file("notes.txt")], {
  directoriesOnly: true,
});
assert.equal(unique.kind, "completed");
assert.equal(unique.nextText, "cd /home/ubuntu/Documents/");
assert.equal(unique.nextCursor, unique.nextText.length);

// A unique file gets a space after it instead (only at the end of the word).
const uniqueFile = completePath("cat /home/ubuntu/not", 20, home);
assert.equal(uniqueFile.nextText, "cat /home/ubuntu/notes.txt ");
const quotedFile = completePath('cat "/home/ubuntu/not"', 21, home);
assert.equal(quotedFile.nextText, 'cat "/home/ubuntu/notes.txt"', "no trailing space is inserted inside quotes");

// ---- several folders: complete what they share, then list on the next Tab ----
const shared = completePath("cd /home/ubuntu/Do", 18, home, { directoriesOnly: true });
assert.equal(shared.kind, "ambiguous");
assert.equal(shared.nextText, "cd /home/ubuntu/Do", ".docker stays hidden, so Do* shares only 'Do' with no advance");
assert.equal(shared.commonPrefix, "Do");

const prefix = completePath("cd ap", 5, [dir("app-data"), dir("apple"), file("apex.txt")], {
  directoriesOnly: true,
});
assert.equal(prefix.kind, "ambiguous");
assert.equal(prefix.nextText, "cd app", "the shared prefix of the folders is completed");
assert.equal(prefix.advanced, true);
assert.deepEqual(
  prefix.matches.map((m) => m.name),
  ["app-data", "apple"],
  "folders sort before files and alphabetically"
);

// No match at all: nothing changes.
const none = completePath("cd zz", 5, home, { directoriesOnly: true });
assert.equal(none.kind, "none");
assert.equal(none.nextText, "cd zz");
assert.equal(none.advanced, false);

// ---- hidden folders only appear once the dot is typed ----
const hidden = completePath("cd .do", 6, home, { directoriesOnly: true });
assert.equal(hidden.kind, "completed");
assert.equal(hidden.nextText, "cd .docker/");

// The SFTP browser shows dotfiles on request, so its completion can too.
const shownHidden = completePath("cd ", 3, home, { directoriesOnly: true, includeHidden: true });
assert.ok(
  shownHidden.matches.some((m) => m.name === ".docker"),
  "includeHidden lets an empty prefix reach dotfolders"
);

// ---- the caret can sit in the middle of a word; the tail survives ----
const midLine = "cd /tmp extra";
const mid = completePath(midLine, "cd /tm".length, [dir("tmp")], { directoriesOnly: true });
assert.equal(mid.nextText, "cd /tmp/p extra", "completion stops at the caret and keeps the typed tail");
assert.equal(mid.nextCursor, "cd /tmp/".length);

// ---- spaces in folder names: quoted and escaped forms both work ----
const quoted = completePath('cd "/home/ubuntu/My Do', 23, [dir("My Documents")], {
  directoriesOnly: true,
});
assert.equal(quoted.nextText, 'cd "/home/ubuntu/My Documents/');

const escaped = completePath("cd /home/ubuntu/My\\ Do", 23, [dir("My Documents")], {
  directoriesOnly: true,
});
assert.equal(escaped.nextText, "cd /home/ubuntu/My\\ Documents/");

const singleQuoted = completePath("cd '/home/ubuntu/Bob", 21, [dir("Bob's Files")], {
  directoriesOnly: true,
});
assert.equal(singleQuoted.nextText, "cd '/home/ubuntu/Bob'\\''s Files/");

// The SFTP path bar is a raw path, not a shell command: spaces are literal.
const rawPath = completePath(
  "/home/ubuntu/My Docs/Do",
  "/home/ubuntu/My Docs/Do".length,
  [dir("Documents")],
  { directoriesOnly: true, wholePath: true }
);
assert.equal(rawPath.context.directory, "/home/ubuntu/My Docs");
assert.equal(rawPath.nextText, "/home/ubuntu/My Docs/Documents/");

// ---- the folder to list, resolved against the tracked working directory ----
assert.equal(resolvePathCompletionDirectory("", "/home/ubuntu/project"), "/home/ubuntu/project");
assert.equal(resolvePathCompletionDirectory("src", "/home/ubuntu/project"), "/home/ubuntu/project/src");
assert.equal(resolvePathCompletionDirectory("src/lib", "/home/ubuntu/project"), "/home/ubuntu/project/src/lib");
assert.equal(resolvePathCompletionDirectory("../shared", "/home/ubuntu/project"), "/home/ubuntu/shared");
assert.equal(resolvePathCompletionDirectory("/var/www", "/home/ubuntu"), "/var/www");
assert.equal(resolvePathCompletionDirectory("/", "/home/ubuntu"), "/");
assert.equal(resolvePathCompletionDirectory("~", "/home/ubuntu/project"), ".");
assert.equal(resolvePathCompletionDirectory("~/docs", "/home/ubuntu/project"), "docs");
assert.equal(resolvePathCompletionDirectory("src", "~"), "src");
assert.equal(normalizePosixPath("/a/b/../c/"), "/a/c");
assert.equal(normalizePosixPath("../../x"), "../../x");

// A symlink to a folder completes like a folder; a symlink to a file does not.
assert.deepEqual(
  pathCompletionCandidatesFromSftpEntries([
    { name: "current", type: "symlink", targetType: "directory" },
    { name: "tool", type: "symlink", targetType: "file" },
    { name: "broken", type: "symlink" },
    { name: "plain", type: "directory" },
  ]),
  [
    { name: "current", isDirectory: true },
    { name: "tool", isDirectory: false },
    { name: "broken", isDirectory: false },
    { name: "plain", isDirectory: true },
  ]
);
const linkedFolder = completePath("cd /var/ww", 10, pathCompletionCandidatesFromSftpEntries([
  { name: "www", type: "symlink", targetType: "directory" },
]), { directoriesOnly: true });
assert.equal(linkedFolder.nextText, "cd /var/www/");

// ---- candidate listing for the second Tab ----
assert.equal(
  formatPathCompletionCandidates([dir("apps"), dir("apple"), file("apex.txt")]),
  "apps/  apple/  apex.txt"
);
assert.match(formatPathCompletionCandidates(home, 2), /… \+4 more$/);
assert.equal(commonPathPrefix(["app-data", "apple", "application"]), "app");
assert.equal(commonPathPrefix([]), "");

// ---- both surfaces must actually wire Tab up ----
const terminal = readFileSync(resolve(process.cwd(), "src/components/SshTerminalSession.tsx"), "utf8");
assert.match(terminal, /action\.kind === "complete"/, "the serverless terminal completes on Tab");
assert.match(terminal, /completePath\(/, "the terminal uses the shared completion helper");
assert.match(terminal, /\/api\/sftp\/list/, "the terminal lists folders through the SFTP route");

const sftp = readFileSync(resolve(process.cwd(), "src/components/SftpBrowserSession.tsx"), "utf8");
assert.match(sftp, /e\.key === "Tab"/, "the SFTP path bar completes on Tab");
assert.match(sftp, /completePath\(/, "the SFTP path bar uses the shared completion helper");
assert.match(sftp, /directoriesOnly: true/, "the SFTP path bar completes folder names only");

const sshClient = readFileSync(resolve(process.cwd(), "src/lib/server/ssh-client.ts"), "utf8");
assert.match(sshClient, /targetType/, "folder listings report what symlinks point at");

console.log("Tab path completion tests passed.");
