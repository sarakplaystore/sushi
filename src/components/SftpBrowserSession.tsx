"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import {
  Folder,
  Home,
  FileText,
  FileCode2,
  Link2,
  ArrowLeft,
  RotateCw,
  Upload,
  FolderPlus,
  FilePlus2,
  Download,
  Pencil,
  Trash2,
  Shield,
  Terminal,
  Eye,
  EyeOff,
  Search,
  ChevronRight,
  Save,
  X,
  Loader2,
  AlertCircle,
  CheckCircle2,
  FolderDown,
  Ban,
  Copy,
  ShieldCheck,
  ListChecks,
  Monitor,
  MoreHorizontal,
} from "lucide-react";
import type { HostProfile, SftpEntry } from "@/types/connection";
import { type GatewaySettings, getAuthHeaders } from "@/lib/client/gateway";
import { openArchiveSink } from "@/lib/client/zip-sink";
import {
  pruneSelection,
  selectOnly,
  selectRange as rangeSelection,
  summariseSelection,
  toggleSelectAll as toggleAllVisibleSelection,
  toggleSelection,
} from "@/lib/client/sftp-selection";
import {
  completePath,
  formatPathCompletionCandidates,
  getPathCompletionContext,
  normalizePosixPath,
  pathCompletionCandidatesFromSftpEntries,
  resolvePathCompletionDirectory,
  type PathCompletionCandidate,
} from "@/lib/client/path-completion";

interface SftpBrowserSessionProps {
  profile: HostProfile;
  initialPath?: string;
  gatewaySettings: GatewaySettings;
  onOpenCompanionSsh: (cwd?: string) => void;
  onOpenRdp: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(1024))
  );
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatDate(ms: number): string {
  if (!ms) return "—";
  const d = new Date(ms);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isLikelyCodeOrText(name: string, size: number): boolean {
  if (size > 2 * 1024 * 1024) return false;
  const lower = name.toLowerCase();
  if (
    lower.startsWith(".") ||
    [
      "dockerfile",
      "makefile",
      "caddyfile",
      "readme",
      "license",
      "procfile",
    ].includes(lower)
  ) {
    return true;
  }
  const ext = lower.split(".").pop() || "";
  return [
    "txt",
    "md",
    "json",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "env",
    "sh",
    "bash",
    "zsh",
    "js",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "jsx",
    "py",
    "go",
    "rs",
    "rb",
    "php",
    "java",
    "c",
    "cpp",
    "h",
    "css",
    "scss",
    "html",
    "xml",
    "svg",
    "sql",
    "log",
    "service",
    "nginx",
    "csv",
  ].includes(ext);
}

export function SftpBrowserSession({
  profile,
  initialPath,
  gatewaySettings,
  onOpenCompanionSsh,
  onOpenRdp,
}: SftpBrowserSessionProps) {
  const [cwd, setCwd] = useState<string>(initialPath || profile.initialPath || ".");
  const [pathInput, setPathInput] = useState<string>(
    initialPath || profile.initialPath || "."
  );
  const [editingPath, setEditingPath] = useState(false);
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ ok: boolean; msg: string } | null>(null);
  /**
   * Tab completion in the path bar: the hint line under the input, and the
   * listings already fetched this session (the current folder's rows are
   * cached too, so completing inside it needs no extra round trip).
   */
  const [pathCompletionHint, setPathCompletionHint] = useState<string | null>(null);
  const pathCompletionCacheRef = useRef(new Map<string, SftpEntry[]>());
  const pathCompletionSessionRef = useRef<{
    tokenStart: number;
    directory: string;
    candidates: PathCompletionCandidate[];
  } | null>(null);
  const pathCompletionRequestRef = useRef(0);

  const [showHidden, setShowHidden] = useState(true);
  const [filterText, setFilterText] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Built-in Remote Text/Config Editor state
  const [editorFile, setEditorFile] = useState<{
    path: string;
    name: string;
    content: string;
    originalContent: string;
    octal?: string;
    isNew?: boolean;
  } | null>(null);
  const [savingFile, setSavingFile] = useState(false);

  // Dialog states (mkdir, rename, chmod, delete)
  const [mkdirName, setMkdirName] = useState<string | null>(null);
  const [newFileName, setNewFileName] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<{
    entry: SftpEntry;
    nextName: string;
  } | null>(null);
  const [chmodTarget, setChmodTarget] = useState<{
    entry: SftpEntry;
    octal: string;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SftpEntry | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Folder → ZIP download progress (one archive at a time)
  const [zipJob, setZipJob] = useState<
    { label: string; received: number; total: number; files: number } | null
  >(null);
  const zipAbortRef = useRef<AbortController | null>(null);

  // Right-click menu on a row: the discoverable way to download a folder.
  const [rowMenu, setRowMenu] = useState<{
    entry: SftpEntry;
    x: number;
    y: number;
  } | null>(null);

  // Multi-selection: a checkbox per row plus click / ⌘ / Ctrl / Shift on the
  // row, so any mix of files and folders can be downloaded as one archive.
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  /** Directory the rows currently come from (null until the first listing). */
  const cwdRef = useRef<string | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const selectedSet = new Set(selectedPaths);

  /**
   * "Auto sudo su": when on, every SFTP call asks the server to run the file
   * session as root through sudo, so root-owned paths open like they do in a root
   * shell. The sudo password (when the host needs one) only lives in this tab's
   * memory — never on the saved host.
   */
  // `wantRoot` is the user's choice; `isRoot` is what the server confirmed. They
  // differ while a password is being asked for, or when elevation is impossible —
  // and the banner in those cases says exactly which one applies.
  const [wantRoot, setWantRoot] = useState(Boolean(profile.sftpElevated));
  const [isRoot, setIsRoot] = useState(false);
  const [elevationError, setElevationError] = useState<string | null>(null);
  const [sudoPassword, setSudoPassword] = useState<string | null>(null);
  const [sudoPrompt, setSudoPrompt] = useState<string | null>(null);
  const [sudoInput, setSudoInput] = useState("");
  const [sudoBusy, setSudoBusy] = useState(false);

  const credentialsPayload = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authMethod: profile.authMethod,
    password: profile.password,
    privateKey: profile.privateKey,
    passphrase: profile.passphrase,
    ...(wantRoot
      ? {
          sftpElevate: {
            user: "root",
            // Sent per request; the server never stores it.
            ...(sudoPassword ? { password: sudoPassword } : {}),
          },
        }
      : {}),
  };

  const showNotice = (ok: boolean, msg: string) => {
    setToast({ ok, msg });
    setTimeout(() => setToast(null), 3200);
  };

  const copyPath = async (path: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(path);
      showNotice(true, "Path copied to clipboard");
    } catch {
      showNotice(false, "Could not copy the path. Select it in the address bar to copy it.");
    }
  };

  const loadDirectory = useCallback(
    async (targetPath: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/sftp/list", {
          method: "POST",
          headers: getAuthHeaders(gatewaySettings),
          body: JSON.stringify({
            credentials: credentialsPayload,
            path: targetPath,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Failed to list ${targetPath}`);
        }
        const nextEntries: SftpEntry[] = data.entries || [];
        // The server reports whether the session really runs as root; when it
        // does not, it also says why (no sudo, no sftp-server, password needed).
        const serverRoot = data.elevated === true;
        setIsRoot(serverRoot);
        const reason =
          typeof data.elevationError === "string" && data.elevationError
            ? data.elevationError
            : null;
        setElevationError(reason);
        if (wantRoot && !serverRoot && !sudoPassword) {
          // Missing (or wrong) sudo password → ask, instead of leaving the user
          // wondering why /etc is still read-only.
          setSudoPrompt(reason || "sudo did not grant root access on this server.");
        } else if (wantRoot && serverRoot) {
          setSudoPrompt(null);
        }
        setCwd(data.cwd);
        setPathInput(data.cwd);
        setEntries(nextEntries);
        pathCompletionCacheRef.current.set(data.cwd, nextEntries);
        // Keep the selection across a refresh or rename of the same directory, but
        // never keep a path that no longer exists. Navigating to another directory
        // starts clean: keeping paths from the old folder is what made the header
        // checkbox and the "N selected" count disagree with the rows on screen.
        const navigated = cwdRef.current !== null && data.cwd !== cwdRef.current;
        cwdRef.current = data.cwd;
        if (navigated) {
          setSelectedPaths([]);
          selectionAnchorRef.current = null;
        } else {
          setSelectedPaths((prev) => pruneSelection(prev, nextEntries));
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to load directory.");
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      profile.host,
      profile.port,
      profile.username,
      profile.authMethod,
      profile.password,
      profile.privateKey,
      profile.passphrase,
      gatewaySettings,
      wantRoot,
      sudoPassword,
    ]
  );

  useEffect(() => {
    void loadDirectory(initialPath || profile.initialPath || ".");
  }, [loadDirectory, initialPath, profile.initialPath]);

  const navigateParent = () => {
    if (!cwd || cwd === "/") return;
    const parts = cwd.split("/").filter(Boolean);
    parts.pop();
    const parent = "/" + parts.join("/");
    void loadDirectory(parent);
  };

  /**
   * Fetches one folder's entries for path completion without navigating: the
   * listing the user is looking at is cached, and a sibling folder typed into
   * the path bar is listed (and cached) on its own. Same credentials — root
   * mode included — as the folder list itself.
   */
  const fetchPathCompletionEntries = async (
    listPath: string,
    cacheKey: string
  ): Promise<SftpEntry[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch("/api/sftp/list", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        signal: controller.signal,
        body: JSON.stringify({ credentials: credentialsPayload, path: listPath }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Failed to list ${listPath}`);
      }
      const list: SftpEntry[] = data.entries || [];
      if (typeof data.cwd === "string" && data.cwd) {
        pathCompletionCacheRef.current.set(data.cwd, list);
      }
      pathCompletionCacheRef.current.set(cacheKey, list);
      return list;
    } catch (err) {
      if ((err as Error)?.name === "AbortError") {
        throw new Error("Timed out listing that folder.");
      }
      throw err instanceof Error ? err : new Error("Could not list that folder.");
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * One Tab in the path bar: complete the folder name being typed against the
   * folder it lives in. A unique folder is finished with `/`; several offer
   * their shared prefix and list the rest under the input. Typing anything
   * while a listing is in flight cancels the answer (see the request counter).
   */
  const completePathInput = async (input: HTMLInputElement) => {
    const requestId = (pathCompletionRequestRef.current += 1);
    const value = input.value;
    const cursor = input.selectionStart ?? value.length;
    const isStale = () =>
      !input.isConnected ||
      requestId !== pathCompletionRequestRef.current ||
      input.value !== value ||
      (input.selectionStart ?? value.length) !== cursor;

    const context = getPathCompletionContext(value, cursor, { wholePath: true });
    const session = pathCompletionSessionRef.current;
    const reusable =
      session !== null &&
      session.tokenStart === context.tokenStart &&
      session.directory === context.directory &&
      session.candidates.some((candidate) => candidate.name.startsWith(context.base));

    let result;
    if (reusable) {
      result = completePath(value, cursor, session.candidates, {
        directoriesOnly: true,
        wholePath: true,
        includeHidden: showHidden,
      });
    } else {
      pathCompletionSessionRef.current = null;
      const listPath = resolvePathCompletionDirectory(context.directory, cwd);
      const cacheKey = normalizePosixPath(listPath);
      let listEntries = pathCompletionCacheRef.current.get(cacheKey);
      if (!listEntries && normalizePosixPath(cwd) === cacheKey) {
        listEntries = pathCompletionCacheRef.current.get(cwd) || (entries.length > 0 ? entries : undefined);
      }
      if (!listEntries) {
        try {
          listEntries = await fetchPathCompletionEntries(listPath, cacheKey);
        } catch (err) {
          if (isStale()) return;
          pathCompletionSessionRef.current = null;
          setPathCompletionHint(
            `Could not list that folder: ${err instanceof Error ? err.message : "unknown error."}`
          );
          return;
        }
      }
      if (isStale()) return;
      result = completePath(
        value,
        cursor,
        pathCompletionCandidatesFromSftpEntries(listEntries),
        { directoriesOnly: true, wholePath: true, includeHidden: showHidden }
      );
    }

    if (isStale()) return;
    if (result.kind === "none") {
      pathCompletionSessionRef.current = null;
      setPathCompletionHint(
        context.base ? `No folder matches “${context.base}”.` : "There are no folders to complete here."
      );
      return;
    }
    if (result.nextText !== value) {
      setPathInput(result.nextText);
      requestAnimationFrame(() => {
        if (!input.isConnected) return;
        input.focus({ preventScroll: true });
        input.setSelectionRange(result.nextCursor, result.nextCursor);
      });
    }
    if (result.kind === "completed") {
      pathCompletionSessionRef.current = null;
      setPathCompletionHint(null);
      return;
    }
    pathCompletionSessionRef.current = {
      tokenStart: context.tokenStart,
      directory: context.directory,
      candidates: result.matches,
    };
    setPathCompletionHint(`Multiple folders: ${formatPathCompletionCandidates(result.matches)}`);
  };

  const openRemoteFileEditor = async (entry: SftpEntry) => {
    setLoading(true);
    try {
      const res = await fetch("/api/sftp/ops", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        body: JSON.stringify({
          action: "readText",
          credentials: credentialsPayload,
          path: entry.path,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to read remote file.");
      }
      setEditorFile({
        path: entry.path,
        name: entry.name,
        content: data.content,
        originalContent: data.content,
        octal: data.octal,
      });
    } catch (err) {
      showNotice(false, err instanceof Error ? err.message : "Read failed.");
    } finally {
      setLoading(false);
    }
  };

  const saveEditorFile = async () => {
    if (!editorFile) return;
    setSavingFile(true);
    try {
      const res = await fetch("/api/sftp/ops", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        body: JSON.stringify({
          action: "writeText",
          credentials: credentialsPayload,
          path: editorFile.path,
          content: editorFile.content,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Unable to save file.");
      }
      setEditorFile((prev) =>
        prev ? { ...prev, originalContent: prev.content, isNew: false } : null
      );
      showNotice(true, `Saved ${editorFile.name} (${data.bytesWritten} B)`);
      void loadDirectory(cwd);
    } catch (err) {
      showNotice(false, err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSavingFile(false);
    }
  };

  const saveBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const handleDownloadFile = async (entry: SftpEntry) => {
    showNotice(true, `Downloading ${entry.name}...`);
    try {
      const res = await fetch("/api/sftp/download", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        body: JSON.stringify({
          credentials: credentialsPayload,
          path: entry.path,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      saveBlob(blob, entry.name);
    } catch (err) {
      showNotice(false, err instanceof Error ? err.message : "Download failed.");
    }
  };

  /**
   * Downloads a folder, or an arbitrary selection of files and folders, as a
   * single .zip archive. The server walks every path over SFTP and streams the
   * archive, so this works on Vercel (no remote shell) as well as on a VPS.
   * Progress is shown as the bytes arrive; in Chromium the archive is written
   * straight to disk instead of being buffered in this tab.
   */
  const handleDownloadArchive = async (
    paths: string[],
    label: string,
    preferredName: string
  ) => {
    if (zipJob || paths.length === 0) return;
    const controller = new AbortController();
    zipAbortRef.current = controller;

    // Pick the destination first (Chromium): a big folder can then be written
    // straight to disk instead of being held in this tab's memory.
    const sink = await openArchiveSink(preferredName);
    if (sink.kind === "cancelled") return;

    setZipJob({ label, received: 0, total: 0, files: 0 });

    try {
      const res = await fetch("/api/sftp/download-zip", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        signal: controller.signal,
        body: JSON.stringify({
          credentials: credentialsPayload,
          // One path = that folder's contents at the archive root (or the file
          // itself); several paths = one archive holding every selected item
          // under its own name.
          paths,
        }),
      });

      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(
          errData.error || `Could not build the archive (HTTP ${res.status}).`
        );
      }

      const files = Number(res.headers.get("X-Sushi-File-Count") || 0);
      const total = Number(res.headers.get("X-Sushi-Total-Bytes") || 0);
      const skipped = Number(res.headers.get("X-Sushi-Skipped-Symlinks") || 0);
      const headerName = res.headers.get("X-Sushi-Archive-Name");
      let archiveName = headerName
        ? decodeURIComponent(headerName)
        : preferredName;
      if (!/\.zip$/i.test(archiveName)) archiveName += ".zip";

      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      let lastPaint = 0;

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (sink.kind === "stream") {
          await sink.write(value);
        } else {
          chunks.push(value);
        }
        received += value.byteLength;
        const now = Date.now();
        if (now - lastPaint > 150) {
          lastPaint = now;
          setZipJob({ label, received, total, files });
        }
      }

      if (sink.kind === "stream") {
        await sink.close();
      } else {
        const blob = new Blob(chunks as BlobPart[], { type: "application/zip" });
        saveBlob(blob, archiveName);
        received = blob.size;
      }

      const skippedNote = skipped
        ? ` • ${skipped} symlink${skipped === 1 ? "" : "s"} to folders skipped`
        : "";
      showNotice(
        true,
        `Downloaded ${archiveName} — ${files} file${files === 1 ? "" : "s"}, ${formatBytes(received)}${skippedNote}`
      );
    } catch (err) {
      // Don't leave a half-written archive behind on disk.
      if (sink.kind === "stream") {
        await sink.abort().catch(() => {});
      }
      const aborted = (err as Error)?.name === "AbortError";
      const message = aborted
        ? "Download cancelled."
        : err instanceof Error
          ? `${err.message}`
          : "Download failed.";
      showNotice(false, message);
    } finally {
      zipAbortRef.current = null;
      setZipJob(null);
    }
  };

  /** Downloads one folder (or the folder currently open) as a .zip archive. */
  const handleDownloadFolder = async (entry?: SftpEntry | null) => {
    const targetPath = entry ? entry.path : cwd;
    const label =
      entry?.name || cwd.split("/").filter(Boolean).pop() || "folder";
    await handleDownloadArchive([targetPath], label, `${label}.zip`);
  };

  /** Archive name for the current selection: the item itself, or "<dir>-selection". */
  const selectionArchiveName = (selection: SftpEntry[]): string => {
    if (selection.length === 1) return `${selection[0].name}.zip`;
    const base = cwd.split("/").filter(Boolean).pop() || "download";
    return `${base}-selection.zip`;
  };

  /**
   * Downloads whatever is selected. A lone file is fetched directly; a folder,
   * or any mix of files and folders, becomes one .zip with each item kept under
   * its own name.
   */
  const handleDownloadSelection = async () => {
    const selection = entries.filter((e) => selectedSet.has(e.path));
    if (selection.length === 0) return;
    if (selection.length === 1 && selection[0].type === "file") {
      await handleDownloadFile(selection[0]);
      return;
    }
    const name = selectionArchiveName(selection);
    await handleDownloadArchive(
      selection.map((e) => e.path),
      name.replace(/\.zip$/i, ""),
      name
    );
  };

  useEffect(() => {
    if (!rowMenu) return;
    const close = () => setRowMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRowMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [rowMenu]);

  const uploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("credentials", JSON.stringify(credentialsPayload));
      formData.append("remoteDir", cwd);
      for (const f of files) {
        formData.append("files", f);
      }

      // Same auth headers as every other API call, minus Content-Type so the
      // browser sets the multipart boundary itself.
      const headers = getAuthHeaders(gatewaySettings);
      delete headers["Content-Type"];

      const res = await fetch("/api/sftp/upload", {
        method: "POST",
        headers,
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Upload failed.");
      }
      showNotice(true, `Uploaded ${files.length} file(s) to ${cwd}`);
      void loadDirectory(cwd);
    } catch (err) {
      showNotice(false, err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const runAction = async (payload: Record<string, unknown>, successMsg: string) => {
    try {
      const res = await fetch("/api/sftp/ops", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        body: JSON.stringify({
          credentials: credentialsPayload,
          ...payload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "SFTP operation failed.");
      }
      showNotice(true, successMsg);
      void loadDirectory(cwd);
    } catch (err) {
      showNotice(false, err instanceof Error ? err.message : "Operation failed.");
    }
  };

  const visibleEntries = entries.filter((e) => {
    if (!showHidden && e.name.startsWith(".")) return false;
    if (
      filterText &&
      !e.name.toLowerCase().includes(filterText.trim().toLowerCase())
    ) {
      return false;
    }
    return true;
  });

  const breadcrumbParts = cwd.split("/").filter(Boolean);

  // ---- Selection helpers -------------------------------------------------
  // Counts come from the rows that exist *here and now*, so a stale path from a
  // previous directory can never inflate "N selected" or leave the header box
  // stuck on "all". See `src/lib/client/sftp-selection.ts`.
  const selection = summariseSelection(selectedPaths, entries, visibleEntries);
  const selectedEntries = entries.filter((e) => selectedSet.has(e.path));
  const selectedFolderCount = selection.folderCount;
  const selectedBytes = selection.bytes;
  const allVisibleSelected = selection.allVisible;
  const someVisibleSelected = selection.someVisible;

  const toggleSelected = (entry: SftpEntry) => {
    setSelectedPaths((prev) => toggleSelection(prev, entry.path));
    selectionAnchorRef.current = entry.path;
  };

  const selectRange = (entry: SftpEntry) => {
    setSelectedPaths(rangeSelection(visibleEntries, selectionAnchorRef.current, entry.path));
  };

  /** Row click: plain = select only this one, ⌘/Ctrl = toggle, Shift = range. */
  const handleRowSelect = (entry: SftpEntry, event: React.MouseEvent) => {
    if (event.shiftKey) {
      selectRange(entry);
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      toggleSelected(entry);
      return;
    }
    setSelectedPaths([entry.path]);
    selectionAnchorRef.current = entry.path;
  };

  /**
   * Turns root mode on or off.
   *
   * Enabling it re-lists the current directory through sudo. When the server says
   * it needs a password, the prompt below opens instead of quietly staying on the
   * login user's files — the difference between "you are root" and "you are not"
   * must never be silent.
   */
  const toggleElevation = (next: boolean) => {
    setElevationError(null);
    setWantRoot(next);
    if (!next) {
      setSudoPassword(null);
      setSudoPrompt(null);
      showNotice(true, `Browsing as ${profile.username}`);
      void loadDirectory(cwd);
      return;
    }
    // Try without a password first: root logins, NOPASSWD hosts and a still-valid
    // sudo timestamp work silently. If sudo wants one, the list response says so
    // and the prompt opens. `loadDirectory` re-runs from the effect.
    if (!sudoPassword) setSudoPrompt("checking");
  };

  const submitSudoPassword = async () => {
    if (!sudoInput.trim()) {
      setSudoPrompt("sudo needs a password on this server.");
      return;
    }
    setSudoBusy(true);
    setSudoPassword(sudoInput);
    setSudoInput("");
    try {
      // Verify immediately so a wrong password is reported here, not later.
      const res = await fetch("/api/sftp/list", {
        method: "POST",
        headers: getAuthHeaders(gatewaySettings),
        body: JSON.stringify({
          credentials: { ...credentialsPayload, sftpElevate: { user: "root", password: sudoInput } },
          path: cwd,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "Could not switch to root.");
      if (data.elevated) {
        setIsRoot(true);
        setSudoPrompt(null);
        setElevationError(null);
        showNotice(true, "Browsing as root (sudo)");
        // The list above was the login user's view; reload so the browser shows
        // what root sees (root-owned entries, /root itself, …).
        void loadDirectory(cwd);
      } else {
        setSudoPassword(null);
        setSudoPrompt(data.elevationError || "sudo did not grant root access.");
      }
    } catch (err) {
      setSudoPassword(null);
      setSudoPrompt(err instanceof Error ? err.message : "sudo failed.");
    } finally {
      setSudoBusy(false);
    }
  };

  /**
   * Header checkbox: select or deselect exactly the rows on screen.
   *
   * Deselecting leaves rows hidden by the search filter or the dotfiles toggle
   * selected on purpose — dropping a selection the user cannot see would be a
   * surprise. Rows that no longer exist are pruned by `loadDirectory`.
   */
  const toggleSelectAllVisible = () => {
    setSelectedPaths((prev) => toggleAllVisibleSelection(prev, visibleEntries));
    selectionAnchorRef.current = null;
  };

  /** "Clear" in the selection bar: drop everything, visible or not. */
  const clearSelection = () => {
    setSelectedPaths([]);
    selectionAnchorRef.current = null;
  };

  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden bg-[#090b10]"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files?.length) {
          void uploadFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Drag-and-Drop Upload Overlay */}
      {isDragging && (
        <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-sky-400 bg-sky-500/15 backdrop-blur-xs">
          <Upload className="mb-2 h-10 w-10 text-sky-300" />
          <p className="text-sm font-semibold text-white">
            Drop files anywhere to upload to {cwd}
          </p>
        </div>
      )}

      {/* sudo password prompt: appears only when root mode needs a password */}
      {wantRoot && sudoPrompt !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitSudoPassword();
          }}
          className="flex flex-wrap items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-100"
        >
          <ShieldCheck className="h-4 w-4 shrink-0 text-amber-300" />
          <span className="min-w-0 flex-1 truncate">
            {sudoPrompt === "checking"
              ? "Checking sudo on the server…"
              : sudoPrompt}
          </span>
          {sudoPrompt !== "checking" && (
            <>
              <input
                type="password"
                value={sudoInput}
                onChange={(e) => setSudoInput(e.target.value)}
                placeholder={`sudo password for ${profile.username}`}
                autoFocus
                autoComplete="current-password"
                className="font-mono-code w-56 rounded-lg border border-amber-400/40 bg-[#090b10] px-2 py-1 text-xs text-white outline-none"
              />
              <button
                type="submit"
                disabled={sudoBusy}
                className="rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 disabled:opacity-60"
              >
                {sudoBusy ? "Checking…" : "Use root"}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setSudoPrompt(null);
              setSudoInput("");
              setWantRoot(false);
              setIsRoot(false);
              setElevationError(null);
              void loadDirectory(cwd);
            }}
            className="rounded-lg border border-white/15 px-2 py-1 text-slate-200 hover:bg-white/10"
          >
            Not now
          </button>
        </form>
      )}

      {wantRoot && sudoPrompt === null && elevationError && (
        <div className="flex items-center gap-2 border-b border-rose-500/25 bg-rose-500/10 px-4 py-1.5 text-[11px] text-rose-200">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1">{elevationError}</span>
        </div>
      )}

      {/* Top Path & Action Bar */}
      <div className="space-y-2 border-b border-white/8 bg-[#0f131b] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {/* Navigation & Breadcrumbs */}
          <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:flex-1">
            <button
              type="button"
              onClick={() => void loadDirectory(".")}
              aria-label="Go to home directory"
              title="Go to the current SFTP user's home directory"
              className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <Home className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={navigateParent}
              disabled={!cwd || cwd === "/"}
              className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-35"
              aria-label="Go back to parent directory"
              title="Go back to parent directory"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void loadDirectory(cwd)}
              className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
              title="Refresh directory"
            >
              <RotateCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>

            {editingPath ? (
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    pathCompletionRequestRef.current += 1;
                    pathCompletionSessionRef.current = null;
                    setPathCompletionHint(null);
                    setEditingPath(false);
                    void loadDirectory(pathInput.trim() || "/");
                  }}
                  className="flex w-full items-center"
                >
                  <input
                    type="text"
                    value={pathInput}
                    onChange={(e) => {
                      // Typing ends any completion run: answers computed for the
                      // old text must never land in the new one.
                      pathCompletionRequestRef.current += 1;
                      pathCompletionSessionRef.current = null;
                      setPathCompletionHint(null);
                      setPathInput(e.target.value);
                    }}
                    onBlur={() => {
                      pathCompletionRequestRef.current += 1;
                      pathCompletionSessionRef.current = null;
                      setPathCompletionHint(null);
                      setEditingPath(false);
                      setPathInput(cwd);
                    }}
                    onFocus={(e) => e.currentTarget.select()}
                    onKeyDown={(e) => {
                      if (e.key === "Tab") {
                        e.preventDefault();
                        void completePathInput(e.currentTarget);
                      } else if (e.key === "Escape") {
                        pathCompletionSessionRef.current = null;
                        setPathCompletionHint(null);
                        setPathInput(cwd);
                        setEditingPath(false);
                      }
                    }}
                    aria-label="Remote directory path"
                    title="Type a folder path — press Tab to complete a folder name"
                    autoFocus
                    className="font-mono-code w-full rounded-lg border border-sky-500/50 bg-[#090b10] px-3 py-1 text-xs text-white outline-none"
                  />
                </form>
                {pathCompletionHint && (
                  <div
                    aria-live="polite"
                    className="break-all text-[11px] leading-snug text-sky-200"
                    title={pathCompletionHint}
                  >
                    {pathCompletionHint}
                  </div>
                )}
              </div>
            ) : (
              <div
                onClick={() => setEditingPath(true)}
                className="font-mono-code flex min-w-0 flex-1 cursor-text items-center gap-1 overflow-x-auto rounded-lg border border-white/8 bg-[#090b10] px-2.5 py-1 text-xs text-slate-200 hover:border-white/18"
                title="Click to type remote path directly"
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void loadDirectory("/");
                  }}
                  className="rounded px-1 text-sky-400 hover:bg-white/8"
                >
                  /
                </button>
                {breadcrumbParts.map((part, idx) => {
                  const target = "/" + breadcrumbParts.slice(0, idx + 1).join("/");
                  return (
                    <React.Fragment key={target}>
                      <ChevronRight className="h-3 w-3 shrink-0 text-slate-600" />
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadDirectory(target);
                        }}
                        className="truncate rounded px-1 hover:bg-white/8 hover:text-white"
                      >
                        {part}
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
            )}
            <button
              type="button"
              onClick={() => { setPathInput(cwd); setEditingPath(true); }}
              aria-label="Edit directory path"
              title="Type a directory path"
              className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <Pencil className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void copyPath(cwd)}
              aria-label="Copy current directory path"
              title="Copy current directory path"
              className="rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <Copy className="h-3.5 w-3.5" />
            </button>
          </div>

          {/* Right Toolbar */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => toggleElevation(!wantRoot)}
              title={
                isRoot
                  ? "Files are managed as root through sudo — click to go back to your login user"
                  : "Browse and edit root-owned files (runs SFTP through sudo)"
              }
              aria-pressed={wantRoot}
              className={`flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-semibold transition ${
                isRoot
                  ? "border-amber-400/50 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                  : "border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white"
              }`}
            >
              {isRoot ? (
                <ShieldCheck className="h-3.5 w-3.5" />
              ) : (
                <Shield className="h-3.5 w-3.5" />
              )}
              {isRoot ? "Root" : "Sudo"}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={(e) => {
                if (e.target.files?.length) {
                  void uploadFiles(e.target.files);
                  e.target.value = "";
                }
              }}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => void handleDownloadFolder(null)}
              disabled={Boolean(zipJob)}
              className="flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-1.5 py-1.5 text-xs sm:px-2.5 font-medium text-sky-300 transition hover:bg-sky-500/20 disabled:opacity-50"
              title="Download the current folder as a .zip archive"
            >
              <FolderDown className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Download ZIP</span>
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploading}
              className="flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-sky-400 disabled:opacity-50"
            >
              {uploading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              Upload
            </button>

            <button
              type="button"
              onClick={() => setMkdirName("")}
              aria-label="New folder"
              title="New folder"
              className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-1.5 py-1.5 text-xs sm:px-2.5 text-slate-200 transition hover:bg-white/10"
            >
              <FolderPlus className="h-3.5 w-3.5 text-sky-400" />
              <span className="hidden sm:inline">New Folder</span>
            </button>

            <button
              type="button"
              onClick={() => setNewFileName("")}
              aria-label="New file"
              title="New file"
              className="flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-1.5 py-1.5 text-xs sm:px-2.5 text-slate-200 transition hover:bg-white/10"
            >
              <FilePlus2 className="h-3.5 w-3.5 text-emerald-400" />
              <span className="hidden sm:inline">New File</span>
            </button>

            <button
              type="button"
              onClick={() => onOpenCompanionSsh(cwd)}
              className="flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-1.5 text-xs sm:px-2.5 font-medium text-emerald-300 transition hover:bg-emerald-500/20"
              title="Open SSH terminal in this folder"
            >
              <Terminal className="h-3.5 w-3.5" />
              <span className="hidden md:inline">SSH Here</span>
            </button>

            <button
              type="button"
              onClick={onOpenRdp}
              className="flex items-center gap-1 rounded-lg border border-[#ff6b57]/35 bg-[#ff6b57]/10 px-1.5 py-1.5 text-xs sm:px-2.5 font-medium text-[#ff9587] transition hover:bg-[#ff6b57]/20"
              title="Open this server's desktop via RDP (port 3389)"
            >
              <Monitor className="h-3.5 w-3.5" />
              <span className="hidden md:inline">RDP</span>
            </button>
          </div>
        </div>

        {/* Filter & Hidden Toggle */}
        <div className="flex items-center justify-between gap-3">
          <div className="relative min-w-0 max-w-xs flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter current directory..."
              className="w-full rounded-lg border border-white/8 bg-[#090b10] py-1 pl-8 pr-3 text-xs text-white placeholder-slate-500 outline-none focus:border-white/20"
            />
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-400">
            {/* Right-click row menu: keeps folder download one click away */}
            {rowMenu && (
              <div
                className="fixed z-50 max-h-[calc(100dvh-1rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] w-56 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-white/12 bg-[#141924] py-1 shadow-2xl"
                style={{
                  left: `max(calc(8px + env(safe-area-inset-left)), min(${rowMenu.x}px, calc(100vw - 14rem - 8px - env(safe-area-inset-right))))`,
                  top: `max(calc(8px + env(safe-area-inset-top)), min(${rowMenu.y}px, calc(100dvh - 300px - env(safe-area-inset-bottom))))`,
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="truncate px-3 py-1.5 font-mono-code text-[11px] text-slate-400">
                  {rowMenu.entry.name}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const entry = rowMenu.entry;
                    setRowMenu(null);
                    if (entry.type === "directory") void loadDirectory(entry.path);
                    else void openRemoteFileEditor(entry);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-200 hover:bg-white/8"
                >
                  {rowMenu.entry.type === "directory" ? (
                    <Folder className="h-3.5 w-3.5 text-sky-400" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 text-emerald-400" />
                  )}
                  {rowMenu.entry.type === "directory" ? "Open folder" : "Edit file"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const entry = rowMenu.entry;
                    const multi =
                      selectedSet.has(entry.path) && selectedEntries.length > 1;
                    setRowMenu(null);
                    if (multi) void handleDownloadSelection();
                    else if (entry.type === "directory") void handleDownloadFolder(entry);
                    else void handleDownloadFile(entry);
                  }}
                  disabled={Boolean(zipJob)}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-sky-200 hover:bg-sky-500/15 disabled:opacity-50"
                >
                  <FolderDown className="h-3.5 w-3.5" />
                  {selectedSet.has(rowMenu.entry.path) &&
                  selectedEntries.length > 1
                    ? `Download ${selectedEntries.length} selected items (.zip)`
                    : rowMenu.entry.type === "directory"
                      ? "Download folder (.zip)"
                      : "Download file"}
                </button>
                <div className="my-1 h-px bg-white/8" />
                <button
                  type="button"
                  onClick={() => {
                    void copyPath(rowMenu.entry.path);
                    setRowMenu(null);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-300 hover:bg-white/8"
                >
                  <Copy className="h-3.5 w-3.5 text-slate-400" />
                  Copy path
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const entry = rowMenu.entry;
                    setRowMenu(null);
                    setRenameTarget({ entry, nextName: entry.name });
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-300 hover:bg-white/8"
                >
                  <Pencil className="h-3.5 w-3.5 text-slate-400" />
                  Rename
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const entry = rowMenu.entry;
                    setRowMenu(null);
                    setChmodTarget({ entry, octal: entry.octal.replace(/^0/, "") });
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-slate-300 hover:bg-white/8"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-slate-400" />
                  Permissions
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const entry = rowMenu.entry;
                    setRowMenu(null);
                    setDeleteTarget(entry);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-rose-300 hover:bg-rose-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete
                </button>
              </div>
            )}

            {toast && (
              <span
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] ${
                  toast.ok
                    ? "bg-emerald-500/15 text-emerald-300"
                    : "bg-rose-500/15 text-rose-300"
                }`}
              >
                {toast.ok ? (
                  <CheckCircle2 className="h-3 w-3" />
                ) : (
                  <AlertCircle className="h-3 w-3" />
                )}
                {toast.msg}
              </span>
            )}
            <span className="font-mono-code hidden sm:inline">
              {visibleEntries.length} items
            </span>
            <button
              type="button"
              onClick={() => setShowHidden((v) => !v)}
              className="flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-slate-300 hover:bg-white/5"
            >
              {showHidden ? (
                <Eye className="h-3.5 w-3.5 text-sky-400" />
              ) : (
                <EyeOff className="h-3.5 w-3.5 text-slate-500" />
              )}
              Dotfiles
            </button>
          </div>
        </div>
      </div>

      {/* Selection bar: appears as soon as anything is checked */}
      {selectedEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-sky-500/25 bg-sky-500/10 px-4 py-2 text-[11px] text-sky-100">
          <ListChecks className="h-3.5 w-3.5 shrink-0 text-sky-300" />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-semibold text-white">
              {selectedEntries.length} selected
            </span>
            {selectedFolderCount > 0 &&
              ` — ${selectedFolderCount} folder${selectedFolderCount === 1 ? "" : "s"}`}
            {selectedFolderCount > 0 && selectedBytes > 0 && ","}
            {selectedBytes > 0 && ` ${formatBytes(selectedBytes)} in files`}
            {selection.includesHidden && (
              <span className="text-sky-300/80">
                {" "}
                • includes rows hidden by the filter
              </span>
            )}
            <span className="hidden text-sky-300/70 sm:inline">
              {" "}
              • folders are zipped
            </span>
          </span>
          <button
            type="button"
            onClick={() => void handleDownloadSelection()}
            disabled={Boolean(zipJob)}
            className="flex shrink-0 items-center gap-1 rounded-md border border-sky-400/40 bg-sky-500/20 px-2 py-0.5 font-semibold text-sky-100 transition hover:bg-sky-500/35 disabled:opacity-50"
            title="Download the selected files and folders (folders are zipped)"
          >
            <Download className="h-3 w-3" />
            Download{selectedEntries.length > 1 ? ` ${selectedEntries.length}` : ""}
          </button>
          <button
            type="button"
            onClick={clearSelection}
            className="flex shrink-0 items-center gap-1 rounded-md border border-white/15 px-2 py-0.5 text-slate-200 transition hover:bg-white/10"
            title="Clear selection"
          >
            <X className="h-3 w-3" />
            Clear
          </button>
        </div>
      )}

      {/* Folder → ZIP progress */}
      {zipJob && (
        <div className="flex items-center gap-2 border-b border-sky-500/20 bg-sky-500/10 px-4 py-2 text-[11px] text-sky-200">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span className="min-w-0 flex-1 truncate">
            Zipping{" "}
            <span className="font-mono-code text-sky-100">{zipJob.label}</span>{" "}
            {formatBytes(zipJob.received)} streamed
            {zipJob.total
              ? ` of ${formatBytes(zipJob.total)} of files`
              : ""}
            {zipJob.files > 0 && ` • ${zipJob.files} file(s)`}
          </span>
          {zipJob.total > 0 && (
            <span className="hidden w-32 shrink-0 overflow-hidden rounded-full bg-sky-900/60 sm:block">
              <span
                className="block h-1.5 rounded-full bg-sky-400 transition-[width]"
                style={{
                  width: `${Math.min(100, Math.round((zipJob.received / Math.max(1, zipJob.total)) * 100))}%`,
                }}
              />
            </span>
          )}
          <button
            type="button"
            onClick={() => zipAbortRef.current?.abort()}
            className="flex shrink-0 items-center gap-1 rounded-md border border-sky-400/30 px-2 py-0.5 text-sky-200 transition hover:bg-sky-500/20"
          >
            <Ban className="h-3 w-3" /> Cancel
          </button>
        </div>
      )}

      {/* Inline Quick Prompts (New Folder / New File) */}
      {mkdirName !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = mkdirName.trim();
            if (trimmed) {
              const target = cwd === "/" ? `/${trimmed}` : `${cwd}/${trimmed}`;
              setMkdirName(null);
              void runAction({ action: "mkdir", path: target }, `Created ${trimmed}`);
            }
          }}
          className="flex items-center gap-2 border-b border-white/8 bg-[#141925] px-4 py-2"
        >
          <FolderPlus className="h-4 w-4 text-sky-400" />
          <input
            type="text"
            value={mkdirName}
            onChange={(e) => setMkdirName(e.target.value)}
            placeholder="New folder name..."
            autoFocus
            className="font-mono-code flex-1 rounded-lg border border-white/15 bg-[#090b10] px-3 py-1 text-xs text-white outline-none"
          />
          <button
            type="submit"
            className="rounded-lg bg-sky-500 px-3 py-1 text-xs font-semibold text-slate-950"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setMkdirName(null)}
            className="text-xs text-slate-400 hover:text-white"
          >
            Cancel
          </button>
        </form>
      )}

      {newFileName !== null && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const trimmed = newFileName.trim();
            if (trimmed) {
              const target = cwd === "/" ? `/${trimmed}` : `${cwd}/${trimmed}`;
              setNewFileName(null);
              setEditorFile({
                path: target,
                name: trimmed,
                content: "",
                originalContent: "",
                isNew: true,
              });
            }
          }}
          className="flex items-center gap-2 border-b border-white/8 bg-[#141925] px-4 py-2"
        >
          <FilePlus2 className="h-4 w-4 text-emerald-400" />
          <input
            type="text"
            value={newFileName}
            onChange={(e) => setNewFileName(e.target.value)}
            placeholder="New remote filename (e.g. docker-compose.yml)..."
            autoFocus
            className="font-mono-code flex-1 rounded-lg border border-white/15 bg-[#090b10] px-3 py-1 text-xs text-white outline-none"
          />
          <button
            type="submit"
            className="rounded-lg bg-emerald-500 px-3 py-1 text-xs font-semibold text-slate-950"
          >
            Open in Editor
          </button>
          <button
            type="button"
            onClick={() => setNewFileName(null)}
            className="text-xs text-slate-400 hover:text-white"
          >
            Cancel
          </button>
        </form>
      )}

      {/* Error State */}
      {error && (
        <div className="m-4 flex items-center justify-between rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadDirectory(cwd)}
            className="rounded-lg bg-rose-500/20 px-3 py-1 font-medium text-rose-100 hover:bg-rose-500/30"
          >
            Retry
          </button>
        </div>
      )}

      {/* File Table */}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="sticky top-0 z-10 border-b border-white/8 bg-[#0e121a] text-[11px] font-medium uppercase tracking-wider text-slate-400">
            <tr>
              <th className="w-8 py-2.5 pl-4 pr-1">
                <input
                  type="checkbox"
                  aria-label="Select all files and folders"
                  title="Select all items in this folder"
                  checked={allVisibleSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = someVisibleSelected && !allVisibleSelected;
                  }}
                  onChange={toggleSelectAllVisible}
                  disabled={visibleEntries.length === 0}
                  className="h-3.5 w-3.5 cursor-pointer accent-sky-500 disabled:opacity-40"
                />
              </th>
              <th className="py-2.5 pr-3">Name</th>
              <th className="hidden px-3 py-2.5 text-right sm:table-cell">Size</th>
              <th className="hidden px-3 py-2.5 md:table-cell">Permissions</th>
              <th className="hidden px-3 py-2.5 lg:table-cell">Modified</th>
              <th className="w-20 py-2.5 pl-3 pr-4 text-right sm:w-auto">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.04]">
            {cwd !== "/" && (
              <tr
                onClick={navigateParent}
                className="cursor-pointer transition hover:bg-white/[0.03]"
              >
                <td className="py-2 pl-4 pr-1" />
                <td className="py-2 pr-3 font-medium text-slate-300" colSpan={5}>
                  <div className="flex items-center gap-2.5">
                    <Folder className="h-4 w-4 text-sky-400/75" />
                    <span className="font-mono-code">..</span>
                  </div>
                </td>
              </tr>
            )}

            {loading && entries.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-16 text-center text-slate-400">
                  <Loader2 className="mx-auto mb-2 h-6 w-6 animate-spin text-sky-400" />
                  Connecting to {profile.host}:{profile.port} via SFTP...
                </td>
              </tr>
            ) : visibleEntries.length === 0 ? (
              <tr>
                <td colSpan={6} className="py-16 text-center text-slate-500">
                  Directory is empty. Drag &amp; drop files here to upload.
                </td>
              </tr>
            ) : (
              visibleEntries.map((entry) => {
                const isDir = entry.type === "directory";
                const isLink = entry.type === "symlink";
                const editable =
                  !isDir && isLikelyCodeOrText(entry.name, entry.size);

                return (
                  <tr
                    key={entry.path}
                    aria-selected={selectedSet.has(entry.path)}
                    onClick={(e) => {
                      // Clicks on the row's own buttons/checkbox keep their meaning.
                      if ((e.target as HTMLElement).closest("button,input,a,label")) {
                        return;
                      }
                      handleRowSelect(entry, e);
                    }}
                    onDoubleClick={() => {
                      if (isDir) {
                        void loadDirectory(entry.path);
                      } else if (editable) {
                        void openRemoteFileEditor(entry);
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      // Right-clicking outside the current selection selects the
                      // row being acted on (like every file manager).
                      if (!selectedSet.has(entry.path)) {
                        setSelectedPaths([entry.path]);
                        selectionAnchorRef.current = entry.path;
                      }
                      setRowMenu({ entry, x: e.clientX, y: e.clientY });
                    }}
                    className={`group cursor-default transition ${
                      selectedSet.has(entry.path)
                        ? "bg-sky-500/10 hover:bg-sky-500/15"
                        : "hover:bg-white/[0.035]"
                    }`}
                  >
                    <td className="py-2 pl-4 pr-1">
                      <input
                        type="checkbox"
                        aria-label={`Select ${entry.name}`}
                        checked={selectedSet.has(entry.path)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelected(entry)}
                        className="h-3.5 w-3.5 cursor-pointer accent-sky-500"
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <button
                        type="button"
                        onClick={() => {
                          if (isDir) {
                            void loadDirectory(entry.path);
                          } else if (editable) {
                            void openRemoteFileEditor(entry);
                          }
                        }}
                        className="flex max-w-[calc(100vw-9rem)] items-center gap-2.5 text-left sm:max-w-full"
                      >
                        {isDir ? (
                          <Folder className="h-4 w-4 shrink-0 fill-sky-400/20 text-sky-400" />
                        ) : isLink ? (
                          <Link2 className="h-4 w-4 shrink-0 text-purple-400" />
                        ) : editable ? (
                          <FileCode2 className="h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                          <FileText className="h-4 w-4 shrink-0 text-slate-400" />
                        )}
                        <span
                          className={`font-mono-code truncate ${
                            isDir
                              ? "font-medium text-white group-hover:text-sky-300"
                              : "text-slate-200"
                          }`}
                        >
                          {entry.name}
                        </span>
                      </button>
                    </td>

                    <td className="font-mono-code hidden px-3 py-2 text-right text-slate-400 sm:table-cell">
                      {isDir ? "—" : formatBytes(entry.size)}
                    </td>

                    <td className="font-mono-code hidden px-3 py-2 text-slate-400 md:table-cell">
                      <span>{entry.permissions}</span>{" "}
                      <span className="text-[11px] text-slate-500">
                        ({entry.octal})
                      </span>
                    </td>

                    <td className="tabular-nums hidden px-3 py-2 text-slate-400 lg:table-cell">
                      {formatDate(entry.mtime)}
                    </td>

                    <td className="py-2 pl-3 pr-4 text-right">
                      <button
                        type="button"
                        aria-label={`More actions for ${entry.name}`}
                        aria-expanded={rowMenu?.entry.path === entry.path}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (!selectedSet.has(entry.path)) {
                            setSelectedPaths([entry.path]);
                            selectionAnchorRef.current = entry.path;
                          }
                          const rect = event.currentTarget.getBoundingClientRect();
                          setRowMenu((current) =>
                            current?.entry.path === entry.path
                              ? null
                              : { entry, x: rect.right - 224, y: rect.bottom }
                          );
                        }}
                        className="sftp-touch-more inline-flex rounded-lg p-2 text-slate-300 hover:bg-white/8 hover:text-white sm:hidden"
                      >
                        <MoreHorizontal className="h-4 w-4" />
                      </button>
                      <div className="sftp-row-actions hidden items-center justify-end gap-1 opacity-80 transition group-hover:opacity-100 sm:inline-flex">
                        {isDir && (
                          <button
                            type="button"
                            onClick={() => void handleDownloadFolder(entry)}
                            disabled={Boolean(zipJob)}
                            className="flex items-center gap-1 rounded-md border border-sky-500/25 bg-sky-500/10 px-1.5 py-0.5 text-sky-300 transition hover:bg-sky-500/25 disabled:opacity-40"
                            title={`Download "${entry.name}" as a .zip archive`}
                          >
                            <FolderDown className="h-3.5 w-3.5" />
                            <span className="text-[10px] font-semibold tracking-wide">ZIP</span>
                          </button>
                        )}
                        {!isDir && (
                          <>
                            <button
                              type="button"
                              onClick={() => void openRemoteFileEditor(entry)}
                              className="rounded-md p-1 text-slate-400 hover:bg-white/8 hover:text-emerald-300"
                              title="Edit file over SFTP"
                            >
                              <FileCode2 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDownloadFile(entry)}
                              className="rounded-md p-1 text-slate-400 hover:bg-white/8 hover:text-sky-300"
                              title="Download file"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setRenameTarget({ entry, nextName: entry.name })
                          }
                          className="rounded-md p-1 text-slate-400 hover:bg-white/8 hover:text-white"
                          title="Rename"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setChmodTarget({
                              entry,
                              octal: entry.octal.replace(/^0/, ""),
                            })
                          }
                          className="rounded-md p-1 text-slate-400 hover:bg-white/8 hover:text-amber-300"
                          title="Permissions (chmod)"
                        >
                          <Shield className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(entry)}
                          className="rounded-md p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                          title="Delete"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Rename Modal */}
      {renameTarget && (
        <div className="modal-safe-area fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const next = renameTarget.nextName.trim();
              if (!next || next === renameTarget.entry.name) {
                setRenameTarget(null);
                return;
              }
              const dir =
                cwd === "/" ? `/${next}` : `${cwd}/${next}`;
              const oldPath = renameTarget.entry.path;
              setRenameTarget(null);
              void runAction(
                { action: "rename", oldPath, newPath: dir },
                `Renamed to ${next}`
              );
            }}
            className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/10 bg-[#121722] p-5 shadow-2xl"
          >
            <h3 className="text-sm font-semibold text-white">Rename Item</h3>
            <input
              type="text"
              value={renameTarget.nextName}
              onChange={(e) =>
                setRenameTarget({ ...renameTarget, nextName: e.target.value })
              }
              autoFocus
              className="font-mono-code w-full rounded-xl border border-white/12 bg-[#090b10] px-3.5 py-2 text-xs text-white outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="rounded-xl px-3.5 py-1.5 text-xs text-slate-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-xl bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950"
              >
                Rename
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Chmod Modal with interactive matrix */}
      {chmodTarget && (
        <div className="modal-safe-area fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-white/10 bg-[#121722] p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                Permissions (chmod) — {chmodTarget.entry.name}
              </h3>
              <span className="font-mono-code rounded-md bg-white/8 px-2 py-0.5 text-xs text-amber-300">
                0{chmodTarget.octal}
              </span>
            </div>

            {(() => {
              const parsed = parseInt(chmodTarget.octal || "644", 8) || 0;
              const toggleBit = (bit: number) => {
                const next = parsed ^ bit;
                setChmodTarget({
                  ...chmodTarget,
                  octal: (next & 0o777).toString(8).padStart(3, "0"),
                });
              };
              const roles = [
                { label: "Owner", r: 0o400, w: 0o200, x: 0o100 },
                { label: "Group", r: 0o040, w: 0o020, x: 0o010 },
                { label: "Public", r: 0o004, w: 0o002, x: 0o001 },
              ];
              return (
                <div className="grid grid-cols-3 gap-2.5 rounded-xl border border-white/8 bg-[#0b0e14] p-3 text-xs">
                  {roles.map((role) => (
                    <div key={role.label} className="space-y-1.5">
                      <div className="font-semibold text-slate-300">{role.label}</div>
                      {(
                        [
                          ["Read (4)", role.r],
                          ["Write (2)", role.w],
                          ["Exec (1)", role.x],
                        ] as const
                      ).map(([lbl, bit]) => (
                        <label
                          key={lbl}
                          className="flex cursor-pointer items-center gap-2 text-slate-400"
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(parsed & bit)}
                            onChange={() => toggleBit(bit)}
                            className="accent-amber-400"
                          />
                          {lbl}
                        </label>
                      ))}
                    </div>
                  ))}
                </div>
              );
            })()}

            <div>
              <label className="mb-1 block text-xs text-slate-400">Octal Mode</label>
              <input
                type="text"
                maxLength={4}
                value={chmodTarget.octal}
                onChange={(e) =>
                  setChmodTarget({
                    ...chmodTarget,
                    octal: e.target.value.replace(/[^0-7]/g, ""),
                  })
                }
                className="font-mono-code w-full rounded-xl border border-white/12 bg-[#090b10] px-3.5 py-2 text-xs text-white outline-none"
              />
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setChmodTarget(null)}
                className="rounded-xl px-3.5 py-1.5 text-xs text-slate-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = chmodTarget;
                  setChmodTarget(null);
                  void runAction(
                    {
                      action: "chmod",
                      path: target.entry.path,
                      mode: target.octal,
                    },
                    `Updated permissions on ${target.entry.name} to 0${target.octal}`
                  );
                }}
                className="rounded-xl bg-amber-400 px-4 py-1.5 text-xs font-semibold text-slate-950"
              >
                Apply chmod
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation */}
      {deleteTarget && (
        <div className="modal-safe-area fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="max-h-full w-full max-w-md space-y-4 overflow-y-auto rounded-2xl border border-rose-500/25 bg-[#121722] p-5 shadow-2xl">
            <h3 className="text-sm font-semibold text-white">
              Delete {deleteTarget.type === "directory" ? "Folder" : "File"}?
            </h3>
            <p className="text-xs leading-relaxed text-slate-300">
              Permanently remove{" "}
              <code className="font-mono-code break-all rounded bg-white/8 px-1.5 py-0.5 text-rose-300">
                {deleteTarget.path}
              </code>
              {deleteTarget.type === "directory"
                ? " and all nested contents"
                : ""}{" "}
              from <strong>{profile.host}</strong>?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                className="rounded-xl px-3.5 py-1.5 text-xs text-slate-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = deleteTarget;
                  setDeleteTarget(null);
                  void runAction(
                    { action: "delete", path: target.path },
                    `Deleted ${target.name}`
                  );
                }}
                className="rounded-xl bg-rose-500 px-4 py-1.5 text-xs font-semibold text-white hover:bg-rose-600"
              >
                Delete Permanently
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remote File Code Editor Drawer */}
      {editorFile && (
        <div className="modal-safe-area fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="flex h-full w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-white/12 bg-[#0d1118] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/8 bg-[#121722] px-4 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <FileCode2 className="h-4 w-4 shrink-0 text-emerald-400" />
                <span className="font-mono-code truncate text-xs font-medium text-white">
                  {editorFile.path}
                </span>
                {editorFile.content !== editorFile.originalContent && (
                  <span className="hidden shrink-0 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-medium text-amber-300 sm:inline">
                    Unsaved changes
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => void saveEditorFile()}
                  disabled={savingFile}
                  className="flex items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  {savingFile ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Save className="h-3.5 w-3.5" />
                  )}
                  <span className="sm:hidden">Save</span>
                  <span className="hidden sm:inline">Save over SFTP (⌘S)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setEditorFile(null)}
                  aria-label="Close editor"
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-white/5 hover:text-white"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <textarea
              value={editorFile.content}
              onChange={(e) =>
                setEditorFile({ ...editorFile, content: e.target.value })
              }
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  void saveEditorFile();
                }
              }}
              spellCheck={false}
              className="font-mono-code min-h-0 flex-1 resize-none bg-[#090b10] p-4 text-xs leading-relaxed text-slate-100 outline-none"
              placeholder="Write remote file content..."
            />
          </div>
        </div>
      )}
    </div>
  );
}
