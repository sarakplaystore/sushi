/**
 * Pure path completion shared by the serverless terminal and the SFTP path bar.
 *
 * Sushi's serverless shell has no remote readline, so Tab cannot ask the host's
 * shell to finish a folder name. The browser asks for one directory listing,
 * then this module decides — deterministically and without any I/O — what Tab
 * should do with the token under the caret:
 *
 *   one match        → complete it (folders gain a trailing `/`, files a space)
 *   several matches  → complete their longest common prefix
 *   already at that  → complete nothing yet; the caller beeps once, then lists
 *   no match         → complete nothing
 *
 * Keeping the parsing here (quotes, escaped spaces, `~`, relative folders,
 * hidden names) means both surfaces complete paths the same way and the tricky
 * cases are unit tested without a browser or an SSH server.
 */

export interface PathCompletionCandidate {
  /** Bare entry name (no slashes), exactly as the host reported it. */
  name: string;
  /** True for folders (including a symlink whose target is a folder). */
  isDirectory: boolean;
}

export type PathCompletionQuote = "'" | '"' | null;

/**
 * Adapts SFTP listing entries to candidates. A symlink counts as a folder only
 * when its target is one (the server reports `targetType`), so `cd` can step
 * into a linked folder but a link to a file never gains a trailing slash.
 */
export function pathCompletionCandidatesFromSftpEntries(
  entries: readonly { name: string; type: string; targetType?: string }[]
): PathCompletionCandidate[] {
  return entries.map((entry) => ({
    name: entry.name,
    isDirectory: entry.type === "directory" || entry.targetType === "directory",
  }));
}

export interface PathCompletionContext {
  line: string;
  cursor: number;
  /** Index where the token being completed starts (its opening quote included). */
  tokenStart: number;
  /** Index where the replaceable base name starts (after any opening quote). */
  baseStart: number;
  /** Raw text from `tokenStart` to the caret. */
  prefix: string;
  /** Quote still open at the caret, if any. */
  quote: PathCompletionQuote;
  /**
   * Decoded folder part of the token, without its trailing slash: `""` for the
   * current folder, `"/home/ubuntu"`, `"src/lib"`, `"~"` or `"~/docs"`.
   */
  directory: string;
  /** Decoded partial entry name after the last slash (or the whole token). */
  base: string;
}

export interface PathCompletionResult {
  context: PathCompletionContext;
  matches: PathCompletionCandidate[];
  /** Longest name prefix shared by every match ("" when there are none). */
  commonPrefix: string;
  kind: "completed" | "ambiguous" | "none";
  /** What the line/text becomes after this Tab (unchanged when nothing advances). */
  nextText: string;
  nextCursor: number;
  advanced: boolean;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Decodes shell escapes in one path segment according to the quoting around it. */
function decodeSegment(raw: string, quote: PathCompletionQuote): string {
  if (quote === "'") return raw;
  if (quote === '"') {
    // Inside double quotes a backslash only escapes $, `, ", \ and newline.
    return raw.replace(/\\([$"`\\\n])/g, "$1");
  }
  return raw.replace(/\\([\s\S])/g, "$1");
}

/**
 * Work out which token the caret is completing.
 *
 * The scan tracks quotes and backslash escapes up to the caret, so a space
 * inside quotes (or escaped) does not end the token, and a token that starts
 * with a quote reports that quote as still open. Text after the caret is left
 * alone: completion replaces only up to the caret, like readline.
 */
export function getPathCompletionContext(
  line: string,
  cursor: number,
  options: { wholePath?: boolean } = {}
): PathCompletionContext {
  const wholePath = options.wholePath === true;
  const end = Math.max(0, Math.min(cursor, line.length));
  let quote: PathCompletionQuote = null;
  let escaped = false;
  let tokenStart = 0;
  let lastSlash = -1;

  for (let i = 0; i < end; i += 1) {
    const ch = line[i];
    if (!wholePath && escaped) {
      escaped = false;
      continue;
    }
    if (!wholePath && ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (!wholePath && quote) {
      if (ch === quote) quote = null;
      else if (ch === "/" && i >= tokenStart) lastSlash = i;
      continue;
    }
    if (!wholePath && (ch === "'" || ch === '"')) {
      quote = ch;
      continue;
    }
    if (
      !wholePath &&
      (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">")
    ) {
      tokenStart = i + 1;
      lastSlash = -1;
      continue;
    }
    if (ch === "/") lastSlash = i;
  }

  const prefix = line.slice(tokenStart, end);
  const quoted = quote !== null;
  const baseStart =
    lastSlash >= 0 ? lastSlash + 1 : tokenStart + (quoted && (line[tokenStart] === "'" || line[tokenStart] === '"') ? 1 : 0);

  let directory = "";
  if (lastSlash >= 0) {
    let rawDirectory = line.slice(tokenStart, lastSlash + 1);
    if (quoted && (rawDirectory.startsWith("'") || rawDirectory.startsWith('"'))) {
      rawDirectory = rawDirectory.slice(1);
    }
    directory = decodeSegment(rawDirectory, wholePath ? "'" : quote).replace(/\/+$/, "");
    if (rawDirectory.startsWith("/") && directory === "") directory = "/";
  }

  return {
    line,
    cursor: end,
    tokenStart,
    baseStart,
    prefix,
    quote,
    directory,
    base: decodeSegment(line.slice(baseStart, end), wholePath ? "'" : quote),
  };
}

/** Entries a partial name may complete: prefix-matched, hidden-aware, folders first. */
export function matchPathCompletionCandidates(
  entries: readonly PathCompletionCandidate[],
  base: string,
  options: { directoriesOnly?: boolean; includeHidden?: boolean } = {}
): PathCompletionCandidate[] {
  return entries
    .filter((entry) => entry.name && entry.name !== "." && entry.name !== "..")
    // A name carrying control bytes (ESC above all) must never be typed into
    // the line or echoed back as a listing.
    .filter((entry) => !CONTROL_CHARS.test(entry.name))
    .filter((entry) => !options.directoriesOnly || entry.isDirectory)
    .filter((entry) => entry.name.startsWith(base))
    // Like readline: dotfiles stay hidden until the user actually types the dot
    // (the SFTP browser opts in with includeHidden when it shows dotfiles).
    .filter((entry) => options.includeHidden || base.startsWith(".") || !entry.name.startsWith("."))
    .sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      const byName = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      return byName !== 0 ? byName : a.name.localeCompare(b.name);
    });
}

/** Longest string every value starts with (case-sensitive, like the filesystem). */
export function commonPathPrefix(values: readonly string[]): string {
  if (values.length === 0) return "";
  let prefix = values[0];
  for (const value of values.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < value.length && prefix[i] === value[i]) i += 1;
    prefix = prefix.slice(0, i);
    if (!prefix) break;
  }
  return prefix;
}

/** Escapes a completed name for the quoting context it will land in. */
export function encodePathCompletionName(name: string, quote: PathCompletionQuote): string {
  if (quote === "'") {
    // Close the quote, add an escaped quote, reopen: 'Bob'\''s Files'
    return name.replace(/'/g, "'\\''");
  }
  if (quote === '"') {
    return name.replace(/(["$`\\])/g, "\\$1");
  }
  return name.replace(/([\s"'`$\\;&|<>()*?[\]{}!#~])/g, "\\$1");
}

/**
 * Applies one Tab to `line` at `cursor` given the entries of the folder named
 * by the token under the caret. Pure: the caller owns the listing fetch, the
 * redraw, the beep and the candidate listing.
 */
export function completePath(
  line: string,
  cursor: number,
  entries: readonly PathCompletionCandidate[],
  options: { directoriesOnly?: boolean; wholePath?: boolean; includeHidden?: boolean } = {}
): PathCompletionResult {
  const context = getPathCompletionContext(line, cursor, { wholePath: options.wholePath });
  const matches = matchPathCompletionCandidates(entries, context.base, options);
  const commonPrefix = commonPathPrefix(matches.map((match) => match.name));

  const unchanged: PathCompletionResult = {
    context,
    matches,
    commonPrefix,
    kind: matches.length === 0 ? "none" : "ambiguous",
    nextText: line,
    nextCursor: context.cursor,
    advanced: false,
  };
  if (matches.length === 0) return unchanged;

  const build = (decodedName: string, suffix: string): { nextText: string; nextCursor: number } => {
    const insertion =
      (options.wholePath ? decodedName : encodePathCompletionName(decodedName, context.quote)) + suffix;
    return {
      nextText: line.slice(0, context.baseStart) + insertion + line.slice(context.cursor),
      nextCursor: context.baseStart + insertion.length,
    };
  };

  if (matches.length === 1) {
    const [only] = matches;
    let suffix = "";
    if (only.isDirectory) {
      suffix = "/";
    } else {
      const next = line[context.cursor];
      if (context.quote === null && (next === undefined || /[\s;|&()<>]/.test(next))) suffix = " ";
    }
    return { ...unchanged, kind: "completed", ...build(only.name, suffix), advanced: true };
  }

  if (commonPrefix.length > context.base.length) {
    return { ...unchanged, kind: "ambiguous", ...build(commonPrefix, ""), advanced: true };
  }
  return unchanged;
}

/** One-line candidate listing for a second Tab (folders shown with a trailing `/`). */
export function formatPathCompletionCandidates(
  matches: readonly PathCompletionCandidate[],
  max = 80
): string {
  const shown = matches.slice(0, Math.max(0, max));
  const text = shown
    .map((match) => `${match.name.replace(/[\u0000-\u001f\u007f]/g, "")}${match.isDirectory ? "/" : ""}`)
    .join("  ");
  const extra = matches.length - shown.length;
  return extra > 0 ? `${text}  … +${extra} more` : text;
}

/**
 * Normalizes a POSIX path without touching the filesystem: collapses `.` and
 * `..`, strips trailing slashes. Leading `../` of a relative path survives.
 */
export function normalizePosixPath(path: string): string {
  const absolute = path.startsWith("/");
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join("/");
  if (absolute) return `/${joined}`;
  return joined || ".";
}

/**
 * The folder a listing must be fetched for, resolved against the tracked
 * working directory. `~` means the login user's home (the SFTP server's "."),
 * a relative folder hangs off the working directory, and an absolute folder
 * is used as typed.
 */
export function resolvePathCompletionDirectory(directory: string, cwd: string): string {
  if (directory === "~") return ".";
  if (directory.startsWith("~/")) return normalizePosixPath(`.${directory.slice(1)}`);
  if (directory.startsWith("/")) return normalizePosixPath(directory);
  if (directory === "") return cwd || ".";
  const base = !cwd || cwd === "~" ? "." : cwd;
  return normalizePosixPath(base === "." ? directory : `${base}/${directory}`);
}
