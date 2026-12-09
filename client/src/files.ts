// files.ts — the client's built-in file tools: `read_file`, `grep_file`,
// `edit_file`, `write_file`, `download_file`, `list_files`.
//
// All paths are resolved relative to the launch directory (the cwd where
// `slask-client` started). Access is hard-sandboxed in client code — not by
// the agent, not by the model. The guard has two layers:
//
//   1. string level — the resolved path must equal the base or lie directly
//      under it; absolute paths and `..` climbs (of any depth) are rejected
//      before any filesystem operation.
//   2. symlink level — for existing targets, the real path (all symlinks
//      resolved) must be contained in the base's real path, so a link named
//      inside the launch directory that points outside is also rejected.
//
// Every failure throws an `Error` with a message the model can act on;
// `runAgentTurn` (agent.ts) feeds any throw back into the conversation as
// `ERROR calling <name>: <message>`, so a refused path is a recoverable step,
// not a crash.

import { existsSync } from "node:fs";
import {
  mkdir,
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  rename,
  stat,
  writeFile,
  appendFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

import type { CallToolResult, OpenAiFunctionTool } from "./types.js";

import { markRead, markWrite } from "./snapshot.js";

/** Names of the built-in file tools (reused by the UI banner and docs). */
export const FILE_TOOL_NAMES: string[] = [
  "read_file",
  "grep_file",
  "search_code",
  "edit_file",
  "write_file",
  "patch_files",
  "download_file",
  "list_files",
];

/**
 * Max bytes returned by `read_file`. Larger files are truncated to this limit
 * (with a marker) so one tool result can't bloat context — the same
 * "lean for small models" reasoning as the skill bundle caps in skills.ts.
 */
const MAX_READ_BYTES = 65536;

/** Largest file `grep_file` will scan (it streams lines in memory). */
const MAX_GREP_BYTES = 10_485_760; // 10 MiB
const MAX_GREP_MATCHES = 50;
const MAX_GREP_LINE = 300; // chars kept per output line

/**
 * Hard cap on files that `edit_file` may touch: the full content is loaded
 * into memory for the search-and-replace. `write_file` is uncapped — the
 * model's own per-completion token limit bounds what it can emit anyway.
 */
const MAX_EDIT_BYTES = 10_485_760; // 10 MiB

/**
 * Hard cap on `download_file` payloads, in bytes. Whether declared via a
 * `Content-Length` header or counted while streaming, any download larger
 * than this is rejected — and the target is never written — so no partial
 * file is ever left behind.
 */
export const MAX_DOWNLOAD_BYTES = 52_428_800; // 50 MiB

/**
 * Hard timeout for `download_file` transfers (`AbortSignal.timeout`). A
 * stalled connection would otherwise hang the agent turn forever; when it
 * fires, the file is also not written.
 */
const MAX_DOWNLOAD_TIMEOUT_MS = 300_000; // 5 min

/** Default `max_count` for `list_files` when the argument is omitted. */
const DEFAULT_LIST_COUNT = 100;

/**
 * Hard cap on `max_count` (silent clamp, same house style as `read_file`'s
 * byte cap and `grep_file`'s match cap).
 */
const MAX_LIST_COUNT = 1000;

/**
 * Cap on `search_code`'s per-read byte budget so one scan can't pull a
 * megabytes-in file into memory; per-file reads are capped independently.
 */
const MAX_SEARCH_FILE_BYTES = 1_048_576; // 1 MiB

/** Default `max_matches` for `search_code`. */
const DEFAULT_SEARCH_MATCHES = 30;

/** Hard cap on `search_code` matches (silent clamp, same house style). */
const MAX_SEARCH_MATCHES = 200;

/** Chars kept per output line by `search_code` (longer lines clipped). */
const MAX_SEARCH_LINE = 300;

/**
 * Max bytes read when `read_file` is used in line mode. Line ranges need the
 * file split into lines, which requires loading it; this cap bounds the
 * worst case (a "large file" read) without a streaming line parser.
 */
const MAX_LINE_READ_BYTES = 2_097_152; // 2 MiB

/**
 * Directories always skipped by `search_code`, even without a `.gitignore`
 * (the two universal ones plus the client's own runtime dirs). A repo's
 * `.gitignore` is honored on top of this set.
 */
const DEFAULT_IGNORED_DIRS: string[] = [
  ".git",
  "node_modules",
  "dist",
  ".slask-state",
  ".slask-ralph",
];

/** Plain text = no NUL bytes (same heuristic as skills.ts `isText`). */
function isText(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0) return false;
  return true;
}

/** Model-facing path: `abs` expressed relative to the (resolved) base dir. */
function relOf(baseDir: string, abs: string): string {
  const rel = relative(resolve(baseDir), abs);
  return rel === "" ? "." : rel;
}

// ---------------------------------------------------------------------------
// Workspace protection (on top of the two-layer sandbox): client-managed state
// is write-denied and files that look like secrets are read-denied by default.
// ---------------------------------------------------------------------------

/**
 * Paths the model must not write to (relative to the base dir): git metadata
 * (`.git` + `.git/**`), Ralph run state (`.slask-ralph/**`), and the transcript
 * checkpoint (`.slask-state/checkpoint.json`). The model's own plan file
 * (`.slask-state/plan.md`) is deliberately left writable.
 */
export function isProtectedWritePath(rel: string): boolean {
  return (
    rel === ".git" ||
    rel.startsWith(".git/") ||
    rel === ".slask-ralph" ||
    rel.startsWith(".slask-ralph/") ||
    rel === ".slask-state/checkpoint.json"
  );
}

function denyProtectedWrite(rel: string): void {
  if (!isProtectedWritePath(rel)) return;
  let what: string;
  if (rel === ".git" || rel.startsWith(".git/")) what = "git metadata";
  else if (rel === ".slask-ralph" || rel.startsWith(".slask-ralph/"))
    what = "Ralph run state";
  else what = "the transcript checkpoint";
  throw new Error(
    `writing ${rel} is blocked — ${what} is client-managed state and cannot be written to.`,
  );
}

// Last-component patterns that flag a file as likely a secret. `*.env` covers
// `.env` itself; `.env.*` covers `.env.local` and friends.
const SECRET_SUFFIXES = [".env", ".pem", ".key", ".p12", ".pfx", ".pki"];
const SECRET_EXACT_NAMES = [
  "id_rsa",
  "id_ecdsa",
  "id_ed25519",
  "id_dsa",
  "credentials.json",
  "credentials.yml",
  "credentials.toml",
  "auth.json",
  "secrets.json",
];
const SECRET_ENV_PREFIX = ".env.";

export function isSecretFileName(rel: string): boolean {
  const name = rel.split("/").pop() ?? "";
  return (
    SECRET_SUFFIXES.some((s) => name.endsWith(s)) ||
    name.startsWith(SECRET_ENV_PREFIX) ||
    SECRET_EXACT_NAMES.includes(name)
  );
}

// Opt-in to reveal secret reads mirrors the command convention
// (.slask/command.enabled / SLASK_COMMAND_ENABLED).
export function sensitiveReadsEnabled(baseDir: string): boolean {
  return (
    process.env.SLASK_SENSITIVE_ENABLED === "true" ||
    existsSync(join(baseDir, ".slask", "sensitive.enabled"))
  );
}

function denySecretRead(rel: string): void {
  throw new Error(
    "reading " +
      rel +
      " is blocked — it looks like a secret file. To reveal it, create " +
      "`.slask/sensitive.enabled` in the workspace (or set " +
      "SLASK_SENSITIVE_ENABLED=true).",
  );
}

// ---------------------------------------------------------------------------
// read-tracking (criterion 2): remember the mtime/size each file had when it
// was last read via read_file. A write that would clobber a file whose bytes
// changed since that read (external modification) is refused.
// ---------------------------------------------------------------------------
const fileReadState = new Map<string, { mtime: number; size: number }>();

/** Reset the read-tracking baseline (called by /reset and by tests). */
export function resetFileState(): void {
  fileReadState.clear();
}

function recordRead(abs: string, st: { mtimeMs: number; size: number }): void {
  fileReadState.set(abs, { mtime: st.mtimeMs, size: st.size });
}

function checkStaleBeforeWrite(
  abs: string,
  st: { mtimeMs: number; size: number },
  rel: string,
): void {
  const prev = fileReadState.get(abs);
  if (prev === undefined) return; // never read here — nothing to compare against
  if (prev.mtime !== st.mtimeMs || prev.size !== st.size) {
    throw new Error(
      rel +
        " changed after you last read it (external modification) — re-read the file " +
        "before writing to it.",
    );
  }
}

/**
 * Layer 1 of the sandbox (string level). Coerces the raw path to a trimmed
 * string, rejects empty and absolute paths, and requires the path resolved
 * against `baseDir` to equal the base or lie directly under it — a single
 * uniform check that also rejects `..` climbs of any depth (e.g.
 * `a/../../etc/passwd`). Throws a model-actionable error otherwise.
 */
export function resolveInBase(baseDir: string, rawPath: unknown): string {
  const raw = String(rawPath ?? "").trim();
  if (raw === "") {
    throw new Error("path must not be empty");
  }
  if (isAbsolute(raw)) {
    throw new Error(
      "absolute paths are not allowed — use a path relative to the launch directory",
    );
  }
  const abs = resolve(baseDir, raw);
  const base = resolve(baseDir);
  if (abs !== base && !abs.startsWith(base + sep)) {
    throw new Error("path escapes the launch directory: " + raw);
  }
  return abs;
}

/**
 * Layer 2 of the sandbox (symlink level). If `absPath` exists, its real path
 * (all symlinks resolved) must be contained in the base's real path — this
 * is what rejects a link *named inside* the launch directory that points
 * outside. If `absPath` does not exist yet there is nothing to follow, so
 * only layer 1 applies (already applied by the caller). Throws on escape;
 * returns the best-known physical path (the logical path when the path
 * doesn't exist yet — used as the mkdir target for write_file).
 */
export async function resolveExistingInBase(
  baseDir: string,
  absPath: string,
): Promise<string> {
  const realBase = await realpath(baseDir).catch(() => baseDir);
  const real = await realpath(absPath).catch(() => null);
  if (real !== null && real !== realBase && !real.startsWith(realBase + sep)) {
    throw new Error("path escapes the launch directory (symlink): " + absPath);
  }
  return real ?? absPath;
}

// ---------------------------------------------------------------------------
// operations (each throws model-actionable Errors)
// ---------------------------------------------------------------------------

function parseOffset(value: unknown): number {
  if (value === undefined || value === null) {
    return 0;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new Error(
      "offset must be a non-negative integer byte offset (got " +
        JSON.stringify(value) + ")",
    );
  }
  return n;
}

function parseBytes(value: unknown): number {
  if (value === undefined || value === null) {
    return MAX_READ_BYTES;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    throw new Error(
      "bytes must be a positive integer byte count (got " +
        JSON.stringify(value) + ")",
    );
  }
  return n;
}

/** 1-based line number from `value`; `undefined`/`null`/`0` read as "not set". */
function toPositiveInt(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === 0) {
    return null;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    throw new Error(
      label + " must be a positive integer line number (got " + JSON.stringify(value) + ")",
    );
  }
  return n;
}

/**
 * Parse `value` to an integer (falling back to `fallback` when it isn't a
 * finite integer), then clamp to `[min, max]`. Silent, house-style.
 */
function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && Number.isInteger(n)
    ? Math.min(max, Math.max(min, n))
    : fallback;
}

export interface FileReadResult {
  path: string;
  content: string;
  totalBytes: number;
  start: number;
  returnedBytes: number;
  truncated: boolean;
  /** Present only in line mode (start_line/end_line were given). */
  lineStart?: number;
  lineEnd?: number;
  totalLines?: number;
}

/** Read up to `len` bytes from absolute byte `start` via pread (cursor-safe). */
async function readRange(
  fd: import("node:fs/promises").FileHandle,
  start: number,
  len: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let pos = start;
  const end = start + len;
  while (pos < end) {
    let buf = Buffer.alloc(end - pos);
    const r = await fd.read(buf, { position: pos });
    if (r.bytesRead === 0) break;
    if (r.bytesRead < buf.length) buf = buf.subarray(0, r.bytesRead);
    chunks.push(buf);
    pos += r.bytesRead;
  }
  return Buffer.concat(chunks);
}

/**
 * Split text into logical lines: a trailing final newline does not create a
 * phantom extra line ("a\n" → ["a"], "" → []).
 */
function splitLines(text: string): string[] {
  if (text === "") {
    return [];
  }
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

/**
 * Atomically write `content` to `abs` (temp file in the same dir + rename), so
 * the original is never left truncated by an interrupted write. Symlink targets
 * are followed via a direct write (rename would replace the link, not its data).
 */
async function atomicWriteInDir(abs: string, content: string): Promise<void> {
  const ls = await lstat(abs).catch(() => null);
  if (ls !== null && ls.isSymbolicLink()) {
    await writeFile(abs, content, "utf8");
    return;
  }
  const dir = dirname(abs);
  const tmp = dir + "/" + "." + randomBytes(8).toString("hex");
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, abs);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** LCS line-diff of two (already-trimmed) line arrays, `+`/`-`/` ` prefixed. */
function lcsDiff(a: string[], b: string[]): string[] {
  const n = a.length, m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(" " + a[i]);
      i += 1; j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push("-" + a[i]);
      i += 1;
    } else {
      out.push("+" + b[j]);
      j += 1;
    }
  }
  while (i < n) { out.push("-" + a[i]); i += 1; }
  while (j < m) { out.push("+" + b[j]); j += 1; }
  return out;
}

/**
 * A compact post-edit summary: trim common prefix/suffix, LCS-diff the changed
 * region (bounded), and count `+`/`-` lines. Returns `text: null` when nothing
 * changed.
 */
function buildDiffSummary(oldText: string, newText: string): {
  added: number;
  removed: number;
  text: string | null;
} {
  const oldL = splitLines(oldText);
  const newL = splitLines(newText);
  let i = 0;
  const commonMax = Math.min(oldL.length, newL.length);
  while (i < commonMax && oldL[i] === newL[i]) i += 1;
  let j = oldL.length - 1, k = newL.length - 1;
  while (j >= i && k >= i && oldL[j] === newL[k]) { j -= 1; k -= 1; }
  const oldMid = oldL.slice(i, j + 1);
  const newMid = newL.slice(i, k + 1);
  if (oldMid.length === 0) {
    return { added: 0, removed: 0, text: null };
  }
  const MAX_MID = 400; // bound the LCS work on a huge changed region
  if (oldMid.length > MAX_MID || newMid.length > MAX_MID) {
    return {
      added: Math.max(oldMid.length, newMid.length),
      removed: Math.max(oldMid.length, newMid.length),
      text: "[changed region too large to show: " +
        Math.max(oldMid.length, newMid.length) +
        " line(s)]",
    };
  }
  const diff = lcsDiff(oldMid, newMid);
  let added = 0, removed = 0;
  for (const line of diff) {
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  const ctxBefore = Math.min(2, i);
  const newSuffixStart = k + 1;
  const ctxAfter = Math.min(2, newL.length - newSuffixStart);
  const out: string[] = [];
  for (let t = ctxBefore - 1; t >= 0; t -= 1) {
    out.push(" " + clipLine(oldL[i - 1 - t]));
  }
  const DISPLAY = 28;
  for (const line of diff.slice(0, DISPLAY)) {
    out.push(
      line.startsWith(" ")
        ? " " + clipLine(line.slice(1))
        : clipLine(line),
    );
  }
  if (diff.length > DISPLAY) {
    const extra = diff.length - DISPLAY;
    out.push("… " + extra + " more diff line(s) omitted");
  }
  for (let t = 0; t < ctxAfter; t += 1) {
    out.push(" " + clipLine(newL[newSuffixStart + t]));
  }
  return { added, removed, text: out.join("\n") };
}

function clipLine(s: string, max = 160): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

/** 1-based line numbers of each non-overlapping occurrence of `search` in `text`. */
function findMatchLines(text: string, search: string): number[] {
  const offsets: number[] = [0];
  let sum = 0;
  for (const line of splitLines(text)) {
    sum += line.length + 1;
    offsets.push(sum);
  }
  const out: number[] = [];
  let pos = text.indexOf(search);
  while (pos !== -1) {
    let lo = 0, hi = offsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= pos) lo = mid + 1; else hi = mid;
    }
    out.push(lo);
    pos = text.indexOf(search, pos + search.length);
  }
  return out;
}

/**
 * Read a plain-text file inside the sandbox. Throws on missing or directory
 * targets, binary content, or sandbox escapes. Only the requested byte range is
 * ever loaded off disk (seek + chunked read), so arbitrarily large files can be
 * read in bounded pages.
 *
 * `rawOffset` (0-based byte offset, default 0) and `rawBytes` (byte count, default
 * `MAX_READ_BYTES`) select a byte range; the returned bytes are always capped at
 * `MAX_READ_BYTES`.
 *
 * Line mode: pass `rawStartLine`/`rawEndLine` (1-based; either may be omitted to
 * anchor at 1 / the last line). The whole file up to `MAX_LINE_READ_BYTES` is
 * read and the requested range returned with `lineStart`/`lineEnd`/`totalLines`.
 */
export async function readFileInBase(
  baseDir: string,
  rawPath: unknown,
  rawOffset?: unknown,
  rawBytes?: unknown,
  rawStartLine?: unknown,
  rawEndLine?: unknown,
): Promise<FileReadResult> {
  const abs = resolveInBase(baseDir, rawPath);
  const rel = relOf(baseDir, abs);
  const st = await stat(abs).catch(() => {
    throw new Error("no such file: " + rel);
  });
  if (st.isDirectory()) {
    throw new Error(rel + " is a directory");
  }
  await resolveExistingInBase(baseDir, abs);
  if (isSecretFileName(rel) && !sensitiveReadsEnabled(baseDir)) {
    denySecretRead(rel);
  }

  const size = st.size;

  // Line mode: read up to MAX_LINE_READ_BYTES and return a 1-based line range.
  const startLine = toPositiveInt(rawStartLine, "start_line");
  const endLine = toPositiveInt(rawEndLine, "end_line");
  const lineMode = startLine !== null || endLine !== null;
  if (lineMode) {
    const s = startLine ?? 1;
    const e = endLine ?? 0; // 0 → last line
    const cap = Math.min(size, MAX_LINE_READ_BYTES);
    const fd = await open(abs, "r");
    try {
      const buf = await readRange(fd, 0, cap);
      if (buf.length > 0 && !isText(buf)) {
        throw new Error(rel + " is not a plain text file (binary content)");
      }
      recordRead(abs, st);
      const allLines = splitLines(buf.toString("utf8"));
      const totalLines = allLines.length;
      if (totalLines === 0) {
        return {
          path: rel,
          content: "",
          totalBytes: size,
          start: 0,
          returnedBytes: 0,
          truncated: false,
          lineStart: 1,
          lineEnd: 0,
          totalLines: 0,
        };
      }
      const lo = Math.max(Math.min(s, totalLines), 1);
      const hi = Math.max(Math.min(e === 0 ? totalLines : e, totalLines), 1);
      const shown = hi >= lo ? allLines.slice(lo - 1, hi) : [];
      const content = shown.join("\n");
      return {
        path: rel,
        content,
        totalBytes: size,
        start: 0,
        returnedBytes: content.length,
        truncated: size > cap,
        lineStart: shown.length ? lo : 1,
        lineEnd: shown.length ? hi : 0,
        totalLines,
      };
    } finally {
      await fd.close();
    }
  }

  const offset = parseOffset(rawOffset);
  const bytes = parseBytes(rawBytes);

  const start = Math.min(offset, size);
  const available = size - start;
  if (size === 0 || available === 0) {
    recordRead(abs, st);
    return {
      path: rel,
      content: "",
      totalBytes: size,
      start,
      returnedBytes: 0,
      truncated: false,
    };
  }

  const readLen = Math.min(bytes, available, MAX_READ_BYTES);
  const fd = await open(abs, "r");
  try {
    const chunks: Buffer[] = [];
    let pos = start;
    const end = start + readLen;
    while (pos < end) {
      let buf = Buffer.alloc(end - pos);
      // Absolute-position read: `position` is an integer byte offset (pread
      // semantics), so the file's own cursor is left unchanged and each
      // iteration is independent of the previous one.
      const r = await fd.read(buf, { position: pos });
      if (r.bytesRead === 0) break;
      if (r.bytesRead < buf.length) buf = buf.subarray(0, r.bytesRead);
      chunks.push(buf);
      pos += r.bytesRead;
    }
    const buf = Buffer.concat(chunks);
    if (buf.length > 0 && !isText(buf)) {
      throw new Error(rel + " is not a plain text file (binary content)");
    }
    recordRead(abs, st);
    return {
      path: rel,
      content: buf.toString("utf8"),
      totalBytes: size,
      start,
      returnedBytes: pos - start,
      truncated: pos < size,
    };
  } finally {
    await fd.close();
  }
}

export interface FileEditResult {
  path: string;
  matched: number;
  added: number;
  removed: number;
  diff?: string;
}

/**
 * Atomic search-and-replace edit of a text file inside the sandbox — the
 * "read — edit in memory — write it back" workflow, done in one client step:
 * the file is only rewritten when the edit succeeds. `replace` of the empty
 * string deletes the match.
 */
export async function editFileInBase(
  baseDir: string,
  rawPath: unknown,
  rawSearch: unknown,
  rawReplace: unknown,
  rawReplaceAll: unknown,
): Promise<FileEditResult> {
  const abs = resolveInBase(baseDir, rawPath);
  const rel = relOf(baseDir, abs);
  const search = String(rawSearch ?? "");
  if (search === "") {
    throw new Error("search must be a non-empty string");
  }
  const st = await stat(abs).catch(() => {
    throw new Error("no such file: " + rel);
  });
  if (st.isDirectory()) {
    throw new Error(rel + " is a directory");
  }
  await resolveExistingInBase(baseDir, abs);
  denyProtectedWrite(rel);
  if (st.size > MAX_EDIT_BYTES) {
    throw new Error(
      "file is too large to edit: " + st.size + " bytes (limit " + MAX_EDIT_BYTES + ")",
    );
  }
  const replace = String(rawReplace ?? "");
  checkStaleBeforeWrite(abs, st, rel);
  const content = await readFile(abs, "utf8").catch(() => {
    throw new Error("could not read " + rel);
  });
  await markRead(baseDir, abs, content, st);
  const matches = content.split(search).length - 1;
  if (matches === 0) {
    throw new Error(
      "no match for the search string in " + rel +
        " — re-read it and check the exact text (whitespace/line endings included)",
    );
  }
  if (matches > 1 && !Boolean(rawReplaceAll)) {
    const lines = findMatchLines(content, search);
    throw new Error(
      "the search string matches " +
        matches +
        " times in " +
        rel +
        " (line" +
        (matches === 1 ? "" : "s") +
        ": " +
        lines.slice(0, 5).join(", ") +
        (lines.length > 5 ? ", …" : "") +
        ") — make the search more specific, or pass replaceAll: true to change every occurrence",
    );
  }
  const next = Boolean(rawReplaceAll)
    ? content.split(search).join(replace)
    : content.replace(search, replace);
  await atomicWriteInDir(abs, next);
  const post = await stat(abs).catch(() => null);
  if (post !== null) recordRead(abs, post);
  const d = buildDiffSummary(content, next);
  return {
    path: rel,
    matched: matches,
    added: d.added,
    removed: d.removed,
    diff: d.text ?? undefined,
  };
}

export interface FileWriteResult {
  path: string;
  bytes: number;
  created: boolean;
  appended: boolean;
  added: number;
  removed: number;
  diff?: string;
}

/**
 * Create, overwrite, or append to a plain-text file inside the sandbox. Parent
 * directories are created as needed (all of them stay inside the base by
 * construction). Refuses to target an existing directory or the launch
 * directory itself.
 *
 * `append` false (default): create or fully overwrite (truncating) — use for
 * new files or full rewrites. `append` true: add the text to the end of the
 * file, creating it if it does not yet exist — the chunked-write path, where
 * you start the file once with `append` false and send each following chunk
 * with `append` true.
 */
export async function writeFileInBase(
  baseDir: string,
  rawPath: unknown,
  rawContent: unknown,
  rawAppend?: unknown,
): Promise<FileWriteResult> {
  const abs = resolveInBase(baseDir, rawPath);
  const rel = relOf(baseDir, abs);
  if (resolve(baseDir) === abs) {
    throw new Error("the launch directory itself is not a writable file target");
  }
  if (rawContent === undefined || rawContent === null) {
    throw new Error("content is required");
  }
  const content = String(rawContent);
  const append = Boolean(rawAppend);

  const st = await stat(abs).catch(() => null);
  if (st !== null && st.isDirectory()) {
    throw new Error(rel + " is a directory");
  }
  // A write target that is a symlink must itself stay inside the base
  // (writing follows symlinks). Existing-parent symlinks that point outside
  // are caught by the realpath check below.
  await resolveExistingInBase(baseDir, abs);
  denyProtectedWrite(rel);
  // For an existing file, capture its current bytes as the pre-write content
  // (the undo-snapshot "original" — markRead skips if already present, so the
  // first/original content is kept). Refuse an overwrite that would clobber a
  // file changed since the model's last read_file.
  let prev: string | null = null;
  if (st !== null) {
    if (!append) checkStaleBeforeWrite(abs, st, rel);
    prev = await readFile(abs, "utf8").catch(() => {
      throw new Error("could not read " + rel + " before writing it");
    });
    await markRead(baseDir, abs, prev, st);
  }
  const realParent = await resolveExistingInBase(baseDir, dirname(abs));
  await mkdir(realParent, { recursive: true });
  const created = st === null;
  if (append) {
    await appendFile(abs, content, "utf8");
  } else {
    await atomicWriteInDir(abs, content);
  }
  const post = await stat(abs).catch(() => null);
  if (post !== null) recordRead(abs, post);
  // A file the client just created must be undoable: mark it as new so that
  // /undo deletes it.
  if (created) {
    await markWrite(baseDir, abs, false, post?.mtimeMs ?? 0, post?.size ?? 0);
  }
  const next = append ? (prev ?? "") + content : content;
  const d = prev !== null ? buildDiffSummary(prev, next) : { added: 0, removed: 0, text: null };
  return {
    path: rel,
    bytes: Buffer.byteLength(content, "utf8"),
    created,
    appended: append,
    added: d.added,
    removed: d.removed,
    diff: d.text ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// download_file — fetch a file from an http/https URL into the sandbox
// ---------------------------------------------------------------------------

export interface FileDownloadResult {
  path: string;
  bytes: number;
  url: string;
  status: number;
  contentType?: string;
}

/**
 * Fallback destination filename when `download_file` is called with no
 * `path`: the last non-empty segment of the URL path (with percent decoding
 * applied; query and fragment are not part of the path), or `"download"`
 * when the URL has no filename (e.g. a directory URL).
 */
function basenameOf(url: URL): string {
  const segments = url.pathname.split("/");
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg === "") continue;
    let name: string;
    try {
      name = decodeURIComponent(seg);
    } catch {
      name = seg;
    }
    if (name.length > 0) return name;
  }
  return "download";
}

/**
 * Wrap a fetch failure in a model-actionable error. `AbortError` (from the
 * `AbortSignal.timeout`) gets an explicit message; everything else carries
 * the underlying message through.
 */
function downloadNetworkError(e: unknown, urlStr: string): Error {
  if (e instanceof Error && e.name === "AbortError") {
    return new Error(
      "download from " +
        urlStr +
        " timed out after " +
        MAX_DOWNLOAD_TIMEOUT_MS +
        " ms; the file was not written",
    );
  }
  const msg = e instanceof Error ? e.message : String(e);
  return new Error("network error downloading from " + urlStr + ": " + msg);
}

/**
 * Download a file from an http/https URL and save it under the sandbox at
 * `path` (relative to the launch directory, must not escape it — same two
 * layer guard as `write_file`: string level and symlink level). Parent
 * directories are created as needed; an existing file at `path` is
 * overwritten. Omit `path` and the filename is taken from the URL.
 *
 * The payload is streamed to a hidden temporary file in the target's
 * directory and atomically renamed onto the target only after a complete,
 * successful download (2xx status, size within the cap). On any failure —
 * bad status, network error, size cap, timeout, sandbox escape — the target
 * is left untouched (absent, or with its previous contents) and a
 * model-actionable error is thrown.
 */
export async function downloadFileInBase(
  baseDir: string,
  rawUrl: unknown,
  rawPath?: unknown,
): Promise<FileDownloadResult> {
  const urlStr = String(rawUrl ?? "").trim();
  if (urlStr === "") {
    throw new Error("url is required");
  }
  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new Error("not a valid URL: " + urlStr);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      "only http and https URLs are supported (got " + url.protocol + ")",
    );
  }

  // Destination: relative to the launch directory, must not escape it
  // (same two layers as write_file). Omitted `path` → filename from URL.
  const relPath = String(rawPath ?? "").trim();
  const abs = resolveInBase(
    baseDir,
    relPath === "" ? basenameOf(url) : relPath,
  );
  const rel = relOf(baseDir, abs);
  if (resolve(baseDir) === abs) {
    throw new Error(
      "the launch directory itself is not a writable file target",
    );
  }
  const st = await stat(abs).catch(() => null);
  if (st !== null && st.isDirectory()) {
    throw new Error(rel + " is a directory");
  }
  await resolveExistingInBase(baseDir, abs);
  denyProtectedWrite(rel);
  const realParent = await resolveExistingInBase(baseDir, dirname(abs));
  await mkdir(realParent, { recursive: true });

  const signal = AbortSignal.timeout(MAX_DOWNLOAD_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      signal,
      headers: { "user-agent": "slask-mcp-client" },
    });
  } catch (e) {
    throw downloadNetworkError(e, urlStr);
  }

  // Declared size over cap → refuse before the transfer starts.
  const cl = res.headers?.get("content-length");
  const declared =
    cl === undefined || cl === "" ? null : Number(cl);
  if (declared !== null && declared > MAX_DOWNLOAD_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      "download from " +
        urlStr +
        " is declared " +
        declared +
        " bytes, larger than the " +
        MAX_DOWNLOAD_BYTES +
        " byte limit; the file was not written",
    );
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(
      "download failed: HTTP " +
        res.status +
        (res.statusText === "" ? "" : " " + res.statusText) +
        " from " +
        urlStr,
    );
  }

  const tmp = abs + ".slask-part." + randomBytes(8).toString("hex");
  const fh = await open(tmp, "w").catch((e) => {
    void rm(tmp).catch(() => {});
    throw e;
  });

  const reader = res.body?.getReader();
  if (reader === undefined) {
    await fh.close().catch(() => {});
    await rm(tmp).catch(() => {});
    throw new Error("download from " + urlStr + " had no response body");
  }

  let written = 0;
  let fail: Error | null = null;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value;
      if (chunk === undefined || chunk.length === 0) break;
      if (written + chunk.length > MAX_DOWNLOAD_BYTES) {
        fail = new Error(
          "download from " +
            urlStr +
            " exceeded the " +
            MAX_DOWNLOAD_BYTES +
            " byte limit; the file was not written",
        );
        break;
      }
      await fh.write(chunk);
      written += chunk.length;
    }
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      fail = new Error(
        "download from " +
          urlStr +
          " timed out after " +
          MAX_DOWNLOAD_TIMEOUT_MS +
          " ms; the file was not written",
      );
    } else {
      fail = e instanceof Error ? e : new Error(String(e));
    }
  } finally {
    await res.body?.cancel().catch(() => {});
    await fh.close().catch(() => {});
  }
  if (fail !== null) {
    await rm(tmp).catch(() => {});
    throw fail;
  }
  await rename(tmp, abs);
  const post = await stat(abs).catch(() => null);
  if (post !== null) recordRead(abs, post);
  return {
    path: rel,
    bytes: written,
    url: urlStr,
    status: res.status,
    contentType: res.headers?.get("content-type") ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// tool definitions + router
// ---------------------------------------------------------------------------

/**
 * The OpenAI function-calling definitions for the file tools. Every
 * description states the sandbox rule explicitly so the model self-corrects
 * (relative paths only) instead of burning tool iterations on rejected calls.
 */
/**
 * Search a text file for a regular expression and return only the matching
 * lines (with line numbers and optional context) — the cheap way to look
 * inside a large file instead of reading it. Sandboxed like read_file.
 */
export async function grepFileInBase(
  baseDir: string,
  rawPath: unknown,
  rawPattern: unknown,
  rawContext?: unknown,
  rawMax?: unknown,
  rawIgnoreCase?: unknown,
): Promise<string> {
  const abs = resolveInBase(baseDir, rawPath);
  const rel = relOf(baseDir, abs);
  const st = await stat(abs).catch(() => {
    throw new Error("no such file: " + rel);
  });
  if (st.isDirectory()) throw new Error(rel + " is a directory");
  await resolveExistingInBase(baseDir, abs);
  if (isSecretFileName(rel) && !sensitiveReadsEnabled(baseDir)) {
    denySecretRead(rel);
  }
  if (st.size > MAX_GREP_BYTES) {
    throw new Error(rel + " is " + st.size + " bytes (max " + MAX_GREP_BYTES + " for grep_file) — read a byte range instead");
  }
  const patternSrc = String(rawPattern ?? "");
  if (patternSrc === "") throw new Error("pattern must not be empty");
  let re: RegExp;
  try {
    re = new RegExp(patternSrc, rawIgnoreCase === false ? "" : "i");
  } catch {
    // not a valid regex: treat it as a literal string
    re = new RegExp(patternSrc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), rawIgnoreCase === false ? "" : "i");
  }
  const context = Math.min(3, Math.max(0, Number.isInteger(Number(rawContext)) ? Number(rawContext) : 0));
  const max = Math.min(MAX_GREP_MATCHES, Math.max(1, Number.isInteger(Number(rawMax)) && rawMax !== undefined ? Number(rawMax) : 20));
  const buf = await readFile(abs);
  if (!isText(buf)) throw new Error(rel + " is not a plain text file (binary content)");
  const lines = buf.toString("utf8").split(/\r?\n/);
  const clip = (l: string) => (l.length > MAX_GREP_LINE ? l.slice(0, MAX_GREP_LINE) + "…" : l);
  const out: string[] = [];
  let matches = 0;
  let lastShown = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (!re.test(lines[i])) continue;
    matches += 1;
    if (matches > max) continue; // keep counting
    const from = Math.max(lastShown + 1, i - context);
    if (lastShown >= 0 && from > lastShown + 1) out.push("--");
    for (let j = from; j <= Math.min(lines.length - 1, i + context); j += 1) {
      out.push("L" + (j + 1) + (j === i ? ": " : "- ") + clip(lines[j]));
      lastShown = j;
    }
  }
  const head =
    rel + ": " + matches + " matching line" + (matches === 1 ? "" : "s") + " of " + lines.length +
    (matches > max ? " (showing the first " + max + "; refine the pattern)" : "");
  return matches === 0 ? head : head + "\n" + out.join("\n");
}

/**
 * A parsed `.gitignore` line.
 */
type GitignoreRule = {
  /** `^...$`-anchored regex for the pattern. */
  re: RegExp;
  /** `!` prefix — un-ignores (checked against all rules, last match wins). */
  negated: boolean;
  /** Contains a `/` → must match the path (rel to the ignore-file dir),
   *   not just the file name. */
  anchored: boolean;
  /** Trailing `/` in the source → directories only. */
  dirOnly: boolean;
};

function relWithin(prefix: string, rel: string): string {
  if (prefix === "") return rel;
  if (rel === prefix) return ".";
  if (rel.startsWith(prefix + "/")) return rel.slice(prefix.length + 1);
  return "";
}

function gitignoreToRegexp(pattern: string): RegExp {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      // `**` — crosses `/` (matches any run of characters, possibly empty).
      out += ".*";
      i += 2;
      if (i < pattern.length && pattern[i] === "/") i += 1;
    } else if (c === "*") {
      out += "[^/]*";
      i += 1;
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) {
        out += "\\[";
        i += 1;
      } else {
        out += "[" + pattern.slice(i + 1, end) + "]";
        i = end + 1;
      }
    } else {
      out += c.replace(/[\\^$.|+?(){}[\]-]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + out + "$");
}

function parseGitignoreRules(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const raw of content.split(/\r?\n/)) {
    let line = raw.trimEnd();
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    let dirOnly = line.endsWith("/");
    if (dirOnly) line = line.slice(0, -1);
    if (line === "" || line.startsWith("/")) line = line.slice(1);
    if (line === "") continue;
    // A leading `/` and any internal `/` both anchor the pattern to the dir.
    rules.push({ re: gitignoreToRegexp(line), negated, anchored: line.includes("/"), dirOnly });
  }
  return rules;
}

/**
 * Is this entry (`rel`, base-relative; `isDir`) ignored, given a stack of
 * per-dir rule lists, base→deepest? Git semantics: the *last* matching rule
 * across the stack wins (deepest `.gitignore` prevails).
 */
function isEntryIgnored(
  entryRel: string,
  isDir: boolean,
  stack: { rel: string; rules: GitignoreRule[] }[],
): boolean {
  let lastNegated = false;
  let lastMatched = false;
  for (const s of stack) {
    const rel = relWithin(s.rel, entryRel);
    for (const rule of s.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.anchored) {
        if (rule.re.test(rel)) {
          lastMatched = true;
          lastNegated = rule.negated;
        }
      } else {
        const baseName = rel.split("/").pop() ?? "";
        if (baseName !== "" && rule.re.test(baseName)) {
          lastMatched = true;
          lastNegated = rule.negated;
        }
      }
    }
  }
  return lastMatched && !lastNegated;
}

/**
 * Format the matching lines of `lines` (regex `re`) with up to `context` lines
 * before/after each hit, clipped to `maxLine`, limited to `budget` shown hits.
 * `matches` is the file's *true* total; `shown` is how many were formatted.
 */
function grepMatchedLines(
  re: RegExp,
  lines: string[],
  context: number,
  maxLine: number,
  budget: number,
): { text: string[]; matches: number; shown: number } {
  const clip = (l: string): string => (l.length > maxLine ? l.slice(0, maxLine) + "…" : l);
  const text: string[] = [];
  let matches = 0;
  let shown = 0;
  let lastShown = -1;
  // Count the file's true match total even after the format budget is spent,
  // so the reported head is accurate when output is truncated.
  for (let i = 0; i < lines.length; i += 1) {
    if (!re.test(lines[i])) continue;
    matches += 1;
    if (shown >= budget) continue;
    const from = Math.max(lastShown + 1, i - context);
    if (lastShown >= 0 && from > lastShown + 1) text.push("--");
    const to = Math.min(lines.length - 1, i + context);
    for (let j = from; j <= to && shown < budget; j += 1) {
      text.push("L" + (j + 1) + (j === i ? ": " : "- ") + clip(lines[j]));
      if (j === i) shown += 1;
      lastShown = j;
    }
  }
  return { text, matches, shown };
}

/**
 * Recursive `search_code`: regex-search many files under `dir` (base-relative),
 * honoring `.gitignore` + `DEFAULT_IGNORED_DIRS`, with include/exclude globs.
 */
export async function searchCodeInBase(
  baseDir: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  const args = rawArgs;
  const patternSrc = String(args.pattern ?? "").trim();
  if (patternSrc === "") throw new Error("pattern must not be empty");
  const ignoreCase = args.ignore_case === undefined ? true : Boolean(args.ignore_case);
  let re: RegExp;
  try {
    re = new RegExp(patternSrc, ignoreCase ? "i" : "");
  } catch {
    re = new RegExp(
      patternSrc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      ignoreCase ? "i" : "",
    );
  }

  const dirRel = String(args.dir ?? "").trim();
  const dirAbs = resolveInBase(baseDir, dirRel === "" ? "." : dirRel);
  await resolveExistingInBase(baseDir, dirAbs);

  const context = clampInt(args.context, 0, 3, 0);
  const maxMatches = clampInt(args.max_matches, 1, MAX_SEARCH_MATCHES, DEFAULT_SEARCH_MATCHES);
  const maxLine = clampInt(args.max_line, 1, 1000, MAX_SEARCH_LINE);

  const includeGlob = String(args.include ?? "").trim();
  const excludeGlobsRaw = Array.isArray(args.exclude)
    ? (args.exclude as unknown[]).map(String).filter(Boolean)
    : String(args.exclude ?? "").split(",").filter(Boolean);
  const includeRe = includeGlob === "" ? null : globToRegExp(includeGlob);
  const excludeRes = excludeGlobsRaw.map((g) => globToRegExp(g));

  let baseRules: GitignoreRule[];
  try {
    baseRules = parseGitignoreRules(await readFile(join(baseDir, ".gitignore"), "utf8"));
  } catch {
    baseRules = [];
  }

  const realRoot = await resolveExistingInBase(baseDir, dirAbs);
  const entered = new Set<string>([realRoot]);
  let totalMatches = 0;
  let filesWithMatches = 0;
  let shownMatches = 0;
  let aborted = false;
  const out: string[] = [];

  async function walk(
    dirAbs2: string,
    dirRel2: string,
    stack: { rel: string; rules: GitignoreRule[] }[],
  ): Promise<void> {
    if (aborted) return;
    let localRules: GitignoreRule[];
    try {
      localRules = parseGitignoreRules(await readFile(join(dirAbs2, ".gitignore"), "utf8"));
    } catch {
      localRules = [];
    }
    const newStack = [...stack, { rel: dirRel2, rules: localRules }];

    let entries;
    try {
      entries = await readdir(dirAbs2, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const e of entries) {
      if (aborted) return;
      const name = e.name;
      const entryRel = dirRel2 === "" ? name : dirRel2 + "/" + name;
      const entryBaseRel =
        dirRel === "" ? entryRel : dirRel + "/" + entryRel;
      const childAbs = join(dirAbs2, name);
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) {
        const cst = await stat(childAbs).catch(() => null);
        isDir = cst !== null && cst.isDirectory();
      }
      // Always skip the universal runtime dirs, plus whatever .gitignore says.
      if (isDir && DEFAULT_IGNORED_DIRS.includes(name)) continue;
      if (isEntryIgnored(entryRel, isDir, newStack)) continue;
      if (!isDir && includeRe !== null && !includeRe.test(entryRel)) continue;
      if (!isDir && excludeRes.some((r) => r.test(entryRel))) continue;
      // Secrets: skip (never search/read by default), not an error.
      if (!isDir && isSecretFileName(entryRel) && !sensitiveReadsEnabled(baseDir)) continue;

      if (isDir) {
        try {
          const real = await resolveExistingInBase(baseDir, childAbs);
          if (entered.has(real)) continue;
          entered.add(real);
          await walk(childAbs, entryRel, newStack);
        } catch {
          /* symlink outside the base: skip */
        }
      } else {
        try {
          const buf = await readFile(childAbs);
          if (buf.length > MAX_SEARCH_FILE_BYTES) continue;
          if (!isText(buf)) continue;
          const budget = maxMatches - shownMatches;
          const res = grepMatchedLines(re, buf.toString("utf8").split(/\r?\n/), context, maxLine, budget);
          if (res.matches === 0) continue;
          totalMatches += res.matches;
          filesWithMatches += 1;
          out.push(
            entryBaseRel + ": " + res.matches + " match" + (res.matches === 1 ? "" : "s"),
          );
          if (res.text.length > 0) out.push(...res.text);
          shownMatches += res.shown;
          if (shownMatches >= maxMatches) {
            aborted = true;
            return;
          }
        } catch {
          /* unreadable: skip */
        }
      }
    }
  }

  await walk(dirAbs, "", [{ rel: "", rules: baseRules }]);

  let head =
    "search_code: " + patternSrc + " — " +
    totalMatches +
    (totalMatches === 1 ? " match" : " matches") +
    " across " +
    filesWithMatches +
    " file(s)";
  if (aborted) {
    head += " (showing the first " + maxMatches + "; refine the pattern or raise max_matches)";
  }
  return out.length === 0 ? head : head + "\n" + out.join("\n");
}

/**
 * Multi-file patch. Each entry is `{path, content}` (full rewrite) or
 * `{path, search, replace, replaceAll?}` (search-and-replace). The whole
 * patch is validated before anything is written: every target is sandbox-checked,
 * protected-state-denied, and stale-checked; only if ALL entries validate are
 * the writes applied. Per-file results (added/removed + a small diff) are
 * reported, so a single bad entry leaves no files changed.
 */
export async function patchFilesInBase(
  baseDir: string,
  rawArgs: Record<string, unknown>,
): Promise<string> {
  const files = rawArgs.files;
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error(
      "`files` must be a non-empty array of objects, each either " +
        "`{path, content}` (full rewrite) or " +
        "`{path, search, replace, replaceAll?}` (search-and-replace)",
    );
  }

  type Entry = {
    path: string;
    abs: string;
    kind: "write" | "edit";
    prev: string | null;
    st: { mtimeMs: number; size: number } | null;
    created: boolean;
    search?: string;
    replace?: string;
    replaceAll?: boolean;
    next: string;
  };
  const preps: Entry[] = [];

  for (const f of files) {
    if (f === null || typeof f !== "object") {
      throw new Error("each patch entry must be an object");
    }
    const e = f as Record<string, unknown>;
    const rawPath = e.path;
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      throw new Error("each patch entry needs a non-empty `path`");
    }
    const abs = resolveInBase(baseDir, rawPath);
    const rel = relOf(baseDir, abs);
    const st = await stat(abs).catch(() => null);
    await resolveExistingInBase(baseDir, abs);
    denyProtectedWrite(rel);
    if (st !== null && st.isDirectory()) throw new Error(rel + " is a directory");

    const content = e.content;
    const search = e.search;
    let entry: Entry;

    if (content !== undefined) {
      if (typeof content !== "string") {
        throw new Error(rel + ": `content` must be a string");
      }
      const prev = st !== null
        ? await readFile(abs, "utf8").catch(() => {
            throw new Error("could not read " + rel + " before rewriting it");
          })
        : null;
      if (st !== null) checkStaleBeforeWrite(abs, st, rel);
      entry = { path: rel, abs, kind: "write", prev, st, created: st === null, next: content };
    } else if (search !== undefined) {
      if (typeof search !== "string" || search === "") {
        throw new Error(rel + ": `search` must be a non-empty string");
      }
      if (typeof e.replace !== "string") {
        throw new Error(rel + ": `replace` must be a string");
      }
      if (st === null) {
        throw new Error(
          rel +
            ": `search` needs an existing file to match in — use `content` to create a new file",
        );
      }
      const replace = e.replace;
      const replaceAll = Boolean(e.replaceAll);
      const prev = await readFile(abs, "utf8").catch(() => {
        throw new Error("could not read " + rel + " before editing it");
      });
      checkStaleBeforeWrite(abs, st, rel);
      const matches = prev.split(search).length - 1;
      if (matches === 0) {
        throw new Error(
          rel +
            ": no match for the search string — re-read it and check the exact text (whitespace/line endings included)",
        );
      }
      if (matches > 1 && !replaceAll) {
        const lines = findMatchLines(prev, search);
        throw new Error(
          rel +
            ": the search string matches " +
            matches +
            " times (lines " +
            lines.slice(0, 5).join(", ") +
            (lines.length > 5 ? ", …" : "") +
            ") — pass replaceAll: true or make the search more specific",
        );
      }
      const next = replaceAll ? prev.split(search).join(replace) : prev.replace(search, replace);
      entry = { path: rel, abs, kind: "edit", prev, st, created: false, search, replace, replaceAll, next };
    } else {
      throw new Error(
        "each patch entry needs `content` (full rewrite) or `search` (search-and-replace)",
      );
    }
    preps.push(entry);
  }

  // All validated — now apply (each write atomic via temp+rename).
  const perFile: string[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const p of preps) {
    const d = buildDiffSummary(p.prev ?? "", p.next);
    if (!p.created) {
      if (p.st !== null) {
        await markRead(baseDir, p.abs, p.prev ?? "", p.st);
      }
    }
    await atomicWriteInDir(p.abs, p.next);
    const post = await stat(p.abs).catch(() => null);
    if (post !== null) recordRead(p.abs, post);
    if (p.created) {
      await markWrite(baseDir, p.abs, false, post?.mtimeMs ?? 0, post?.size ?? 0);
    }
    totalAdded += d.added;
    totalRemoved += d.removed;
    const tag = p.created ? "new" : (p.kind === "edit" ? "edit" : "write");
    perFile.push(tag + " " + p.path + " (" + d.added + "+/-" + d.removed + ")");
    if (d.text !== null) {
      for (const line of d.text.split("\n")) perFile.push("  " + line);
    }
  }

  const out: string[] = [
    "patch_files: applied " + preps.length + " file(s), " + totalAdded + " line(s) added, " + totalRemoved + " removed:",
  ];
  out.push(...perFile);
  return out.join("\n");
}

/**
 * Convert a path glob to an anchored `^...$` regex.
 *   - `*`  any run of characters other than `/`;
 *   - `**` crosses subdirectories — a lone `**` matches everything;
 *     a `**` followed by `/` and a name matches that name at any depth,
 *     including the top level;
 *   - `?`  one character other than `/`;
 *   - `[abc]` a character class; an empty class (`[]`) is emitted as the
 *     literal `[`/`]` characters; an unterminated `[` is literal;
 *   - everything else is literal (all other regex metacharacters escape).
 */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i += 2;
      if (glob[i] === "/") {
        // `**/`: zero or more full segments — so `**/x` also matches the
        // top-level `x`.
        out += "(?:[^/]+/)*";
        i += 1; // swallow the separator
      } else if (i >= glob.length) {
        // trailing `**`: matches the prefix itself too (`sub/**` → `sub`).
        if (out === "") {
          // lone `**` at the start: anything at any depth.
          out += ".*";
        } else {
          // drop a trailing `/` so the prefix alone still matches.
          if (out.endsWith("\\/")) {
            out = out.slice(0, out.length - 2);
          }
          out += "(?:/.*)?";
        }
      } else {
        // `**` mid-pattern (e.g. `a**b`): any run, possibly empty.
        out += ".*";
      }
    } else if (c === "*") {
      out += "[^/]*";
      i += 1;
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end === -1) {
        // unterminated class: literal `[`
        out += "\\[";
        i += 1;
      } else {
        const body = glob.slice(i + 1, end);
        out += body === "" ? "\\[]" : "[" + body + "]";
        i = end + 1;
      }
    } else {
      out += c.replace(/[\/\\^$*.+?()|{}-]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + out + "$");
}

/** Result of a `list_files` call. */
export interface FileListResult {
  /** The listed directory, relative to the launch directory (`.` for the base). */
  dirRel: string;
  /**
   * Entries, relative to the listed directory (directories carry a trailing
   * `/`), sorted depth-first, per-directory name order. Bounded to `max_count`.
   */
  entries: string[];
  /** Total matching entries found (before the `max_count` cap). */
  total: number;
  /** true iff `entries` is shorter than `total`. */
  truncated: boolean;
  /**
   * Symlinked subdirectories that resolve outside the launch directory: they
   * are listed by name but never entered.
   */
  skipped: number;
}

function parseListCount(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_LIST_COUNT;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || !Number.isInteger(n)) {
    throw new Error(
      "max_count must be a positive integer count (got " + JSON.stringify(value) + ")",
    );
  }
  return Math.min(MAX_LIST_COUNT, n);
}

/**
 * List directory entries under the sandbox base, optionally filtered by a
 * glob over each entry's relative path and bounded by `max_count`.
 *
 * `recursive` false: direct entries only. `recursive` true: full depth-first
 * walk (each directory's own entries sorted). A symlinked directory is entered
 * only when it resolves inside the launch directory and hasn't been entered
 * before — a link resolving outside is still *listed* by name, simply never
 * descended into (counted in `skipped`) — and the real-path set keeps
 * symlink cycles from looping the walk. Plain directories are always entered
 * (a symlink-free tree is acyclic), so a link to a plain dir is also entered
 * once, under the link's name. The pattern filters *displayed* entries only:
 * the full tree is always scanned, so `sub/**` finds entries even when `sub`
 * itself does not match.
 */
export async function listFilesInBase(
  baseDir: string,
  rawPath: unknown,
  rawPattern?: unknown,
  rawRecursive?: unknown,
  rawMaxCount?: unknown,
): Promise<FileListResult> {
  const abs = resolveInBase(baseDir, rawPath);
  const rel = relOf(baseDir, abs);
  let st;
  try {
    st = await stat(abs);
  } catch {
    throw new Error("no such directory: " + rel);
  }
  if (!st.isDirectory()) {
    throw new Error(rel + " is not a directory");
  }
  const realRoot = await resolveExistingInBase(baseDir, abs);

  const pattern =
    rawPattern === undefined || rawPattern === null ? null : String(rawPattern).trim();
  if (rawPattern !== undefined && rawPattern !== null && pattern === "") {
    throw new Error("pattern must not be empty");
  }
  const re = pattern === null ? null : globToRegExp(pattern);
  const recursive = Boolean(rawRecursive);
  const max = parseListCount(rawMaxCount);

  const matched: string[] = [];
  let skipped = 0;
  const entered = new Set<string>([realRoot]);

  const add = (relName: string, isDir: boolean): void => {
    if (re === null || re.test(relName)) {
      matched.push(isDir ? relName + "/" : relName);
    }
  };

  const walk = async (dirAbs: string, relDir: string): Promise<void> => {
    const attrs = await readdir(dirAbs, { withFileTypes: true });
    attrs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of attrs) {
      const name = e.name;
      const entryRel = relDir === "" ? name : relDir + "/" + name;
      let isDir = e.isDirectory();
      const childAbs = join(dirAbs, name);
      if (!isDir && e.isSymbolicLink()) {
        // symlinked regular files: `readdir` reports them as
        // `isDir === false` and `isSymbolicLink() === true`; a symlink *to*
        // a directory still shows `isDir === true` in `readdir`, so the
        // `stat` re-check is what makes the trailing-slash decision right.
        const cst = await stat(childAbs).catch(() => null);
        isDir = cst !== null && cst.isDirectory();
      }
      add(entryRel, isDir);
      if (recursive && isDir) {
        if (e.isSymbolicLink()) {
          // A symlinked directory is entered only when it resolves inside the
          // base and hasn't been entered before (cycle guard).
          try {
            const real = await resolveExistingInBase(baseDir, childAbs);
            if (entered.has(real)) continue;
            entered.add(real);
            await walk(childAbs, entryRel);
          } catch {
            // resolves outside the base (or vanished): listed, never entered.
            skipped += 1;
          }
        } else {
          // Plain directories are inside the base by construction and can't
          // participate in a cycle, so they're always entered; remembering
          // their real path keeps a later symlink to one from re-entering.
          const real = await resolveExistingInBase(baseDir, childAbs).catch(() => childAbs);
          entered.add(real);
          await walk(childAbs, entryRel);
        }
      }
    }
  };

  await walk(abs, "");

  const total = matched.length;
  return {
    dirRel: rel,
    entries: matched.slice(0, max),
    total,
    truncated: total > max,
    skipped,
  };
}

export function fileTools(): OpenAiFunctionTool[] {
  const note =
    "Paths are relative to the launch directory and may not leave it: " +
    "`..` climbs, absolute paths, and symlink escapes are rejected by the " +
    "client. Writes to `.git/`, `.slask-state/checkpoint.json`, and " +
    "`.slask-ralph/` are blocked (client-managed state); `plan.md` stays " +
    "writable. Files that look like secrets (`.env`, `*.key`, `*.pem`, " +
    "`id_rsa`, …) are blocked for reading by default — set " +
    "`.slask/sensitive.enabled` or `SLASK_SENSITIVE_ENABLED=true` to reveal " +
    "them.";

  return [
    {
      type: "function",
      function: {
        name: "read_file",
        description:
          "Read a plain-text file under the launch directory and return its " +
          "content plus the range that was returned. Byte mode: use `offset` " +
          "(0-based byte start) and `bytes` (byte count) to read an arbitrary " +
          "byte range of a large file and paginate — each read is capped at 65536 " +
          "bytes and the result reports the `next offset` to continue from. " +
          "Line mode: use `start_line`/`end_line` (1-based, inclusive) to read a " +
          "span of lines by number instead; byte mode is default. When either " +
          "line arg is set the byte args are ignored. " +
          note +
          " Binary content (NUL bytes in the returned range) is rejected. Byte " +
          "reads are byte-oriented: a boundary that splits a multi-byte UTF-8 " +
          "character renders as a replacement character — nudge `offset` a byte " +
          "or two for clean boundaries.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "relative path to the file (e.g. 'notes.txt' or 'src/utils.ts')",
            },
            offset: {
              type: "integer",
              description: "0-based byte offset to start reading from (default: 0)",
            },
            bytes: {
              type: "integer",
              description:
                "number of bytes to read from `offset` (default: 65536, the per-read cap)",
            },
            start_line: {
              type: "integer",
              description:
                "1-based first line to include (line mode; default: 1 when a line " +
                "arg is given)",
            },
            end_line: {
              type: "integer",
              description:
                "1-based last line to include, inclusive (line mode; default: whole " +
                "file when a line arg is given)",
            },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "grep_file",
        description:
          "Search ONE text file under the launch directory for a regular expression " +
          "(case-insensitive by default; an invalid regex is searched as plain text) and " +
          "return only the matching lines with line numbers (`L12: …`), optionally with " +
          "1-3 lines of `context` (shown as `L11- …`). Use this to look inside a large " +
          "file instead of reading it; then pull the interesting part with read_file " +
          "`offset`/`bytes`. At most 50 matches, long lines clipped. " + note,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "relative path to the file" },
            pattern: { type: "string", description: "regular expression (or plain text) to look for" },
            context: { type: "integer", description: "lines of context around each match, 0-3 (default 0)" },
            max_matches: { type: "integer", description: "max matches to return, 1-50 (default 20)" },
            ignore_case: { type: "boolean", description: "case-insensitive match (default true)" },
          },
          required: ["path", "pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_code",
        description:
          "Recursive regex search across many files under `dir` (base-relative; " +
          "default the launch directory) and return matching lines with file " +
          "names and line numbers (`rel/path L12: …`). Honors the repo's `.gitignore` " +
          "(plus local ones) and always skips universal runtime dirs. `include` is " +
          "an include glob over each file's relative path; `exclude` is a glob or " +
          "comma-separated globs to skip files. At most 30 matches are returned by " +
          "default (hard cap 200), up to 3 context lines around each, long lines " +
          "clipped to 300 chars. Files over 1 MiB and non-text files are skipped. " +
          "Secret-looking files are skipped, not searched. " + note,
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "regular expression (or plain text) to search for" },
            dir: { type: "string", description: "directory to search, relative to the launch directory (`.` = launch directory; default `.`)" },
            context: { type: "integer", description: "lines of context around each match, 0-3 (default 0)" },
            max_matches: { type: "integer", description: "max matches to return, 1-200 (default 30)" },
            max_line: { type: "integer", description: "max characters kept per output line, 1-300 (default 300)" },
            include: {
              type: "string",
              description: "optional glob over each file's relative path to include (`*` never crosses `/`, `**` does); omitted = all",
            },
            exclude: {
              type: "string",
              description:
                "optional glob or comma-separated globs over relative path to skip " +
                "(e.g. 'dist/*,*.lock'); omitted = none",
            },
            ignore_case: {
              type: "boolean",
              description: "case-insensitive match (default true)",
            },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "edit_file",
        description:
          "Search-and-replace edit of a text file under the launch directory: " +
          "the file is read, the replacement is applied in memory, and it is " +
          "written back in one atomic step — it is never modified unless the " +
          "edit succeeds. The search string must match exactly once, or pass " +
          "replaceAll to change every occurrence. `replace` may be the empty " +
          "string to delete a match. " + note,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "relative path to the file" },
            search: {
              type: "string",
              description: "exact substring to find (case-sensitive)",
            },
            replace: {
              type: "string",
              description: "replacement text (empty string deletes the match)",
            },
            replaceAll: {
              type: "boolean",
              description:
                "replace every occurrence, not just the first (default: false)",
            },
          },
          required: ["path", "search", "replace"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description:
          "Create, overwrite, or append to a plain-text file under the launch " +
          "directory; parent directories are created as needed. With `append` " +
          "false (the default) the file is created or fully overwritten — use " +
          "for new files or full rewrites. With `append` true the text is added " +
          "to the end of the file (creating it if it does not yet exist) — use " +
          "this to write a large file in chunks: one `write_file` call per " +
          "chunk, the first with `append` false and each following chunk with " +
          "`append` true. For targeted changes to an existing file prefer " +
          "edit_file. " + note,
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "relative path of the file to create, overwrite, or append to",
            },
            content: { type: "string", description: "text to write to the file" },
            append: {
              type: "boolean",
              description:
                "when true, append `content` to the end of the file instead of " +
                "overwriting it (the file is created if it does not exist). " +
                "Default: false.",
            },
          },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "patch_files",
        description:
          "Apply a multi-file patch atomically as one operation: the whole patch " +
          "is validated before anything is written (every target is sandbox- " +
          "checked, protected-state-denied, and stale-checked), so a single " +
          "bad entry leaves no files changed. Each entry is either `{path, content}` " +
          "for a full rewrite or `{path, search, replace, replaceAll?}` for a " +
          "search-and-replace (the search must match exactly once, or pass " +
          "`replaceAll: true`). Returns a per-file report (added/removed lines and " +
          "a small diff) and the totals. " + note,
        parameters: {
          type: "object",
          properties: {
            files: {
              type: "array",
              description:
                "non-empty array of entries; each is an object that is either " +
                "the full-rewrite form `{path, content}` or the search-and-replace " +
                "form `{path, search, replace, replaceAll?}`",
              items: {
                type: "object",
                properties: {
                  path: { type: "string", description: "relative path of the file" },
                  content: {
                    type: "string",
                    description:
                      "full file content after the rewrite (used for a full rewrite; " +
                      "omit when using `search`)",
                  },
                  search: {
                    type: "string",
                    description:
                      "exact substring to find for a search-and-replace (case- " +
                      "sensitive); used instead of `content`",
                  },
                  replace: {
                    type: "string",
                    description:
                      "replacement text for a search-and-replace (empty string " +
                      "deletes the match)",
                  },
                  replaceAll: {
                    type: "boolean",
                    description:
                      "replace every occurrence, not just the first (default: " +
                      "false)",
                  },
                },
              },
            },
          },
          required: ["files"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "download_file",
        description:
          "Download a file from an http or https URL into the launch " +
          "directory and save it at `path` (relative to the launch " +
          "directory; parent directories are created as needed; an existing " +
          "file at `path` is overwritten). Omit `path` to name the file from " +
          "the URL: the destination filename is the last non-empty segment of " +
          "the URL's path (or `download` if there is no segment). Only http " +
          "and https URLs are accepted; downloads are capped at 50 MiB and a " +
          "5 min timeout, and the target is written only once the download " +
          "completes fully — on failure nothing is written. " +
          note,
        parameters: {
          type: "object",
          properties: {
            url: {
              type: "string",
              description: "http or https URL of the file to download",
            },
            path: {
              type: "string",
              description:
                "relative destination path under the launch directory (parent " +
                "directories are created; an existing file is overwritten); " +
                "omitted = filename taken from the URL",
            },
          },
          required: ["url"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "list_files",
        description:
          "List the entries of a directory under the launch directory: files " +
          "and directories (directories end with `/`), relative to the directory " +
          "being listed. Optional `pattern` is a glob over each entry's relative " +
          "path: `*` matches any run that does not cross `/` (dotfiles match, so " +
          "`*` lists `.env`), `**` crosses subdirectories (a lone `**` matches " +
          "everything; `**/*.ts` matches `.ts` files at any depth, including the " +
          "top level). `recursive` (default false) walks the whole tree depth-" +
          "first from `path`; with `recursive: true` the full tree is scanned, so " +
          "`sub/**` also finds entries when `sub` itself does not match. " +
          "`max_count` (default 100, hard cap 1000) bounds the entries returned; " +
          "the total found is always reported in the header, so truncation is " +
          "visible. Symlinked subdirectories that resolve outside the launch " +
          "directory are listed but never entered (counted in the result). " +
          note,
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "directory to list, relative to the launch directory (`.` = the launch directory)",
            },
            pattern: {
              type: "string",
              description:
                "glob over each entry's relative path (`*`, `?`, `**`, `[...]`); " +
                "`*` never crosses `/`, `**` does; omitted = no filter",
            },
            recursive: {
              type: "boolean",
              description: "walk all subdirectories depth-first from `path` (default: false)",
            },
            max_count: {
              type: "integer",
              description:
                "max entries to return (default: 100, hard cap: 1000); the total found is always reported",
            },
          },
          required: ["path"],
        },
      },
    },
  ];
}

/** System-prompt paragraph for the file tools (tools are always available). */
export function fileSystemBlock(): string {
  return (
    "\n\nFile access: eight built-in file tools — `read_file`, `grep_file`, " +
    "`search_code`, `edit_file`, `write_file`, `patch_files`, `download_file`, " +
    "`list_files`. They are sandboxed to the directory you were launched in and " +
    "its subdirectories; any path that would leave it (absolute, `..`, or " +
    "symlink) is rejected by the client. Client-managed state is protected: " +
    "writes to `.git/`, `.slask-state/checkpoint.json`, and `.slask-ralph/` are " +
    "blocked, while `plan.md` remains writable. Secret-looking files (`.env`, " +
    "`*.key`, `*.pem`, `id_rsa`, …) are blocked for reading by default (set " +
    "`.slask/sensitive.enabled` or `SLASK_SENSITIVE_ENABLED=true` to reveal). " +
    "Each tool's schema lists its parameters, limits, and how to use it: large " +
    "files go through `read_file` byte or line ranges, `write_file` with " +
    "`append: true` per chunk, `edit_file` for single-file targeted changes, and " +
    "`patch_files` for multi-file atomic edits."
  );
}

/**
 * Router used by the agent loop: dispatches a named file tool to its
 * implementation and wraps the outcome in MCP's `CallToolResult` shape.
 * Unknown names, path escapes, and file errors throw — `runAgentTurn` feeds
 * any throw back to the model as `ERROR calling <name>: <message>`.
 */
export async function callFileTool(
  baseDir: string,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  let text: string;
  switch (name) {
    case "read_file": {
      const r = await readFileInBase(
        baseDir,
        args.path,
        args.offset,
        args.bytes,
        args.start_line,
        args.end_line,
      );
      let header;
      if (r.totalLines !== undefined) {
        header =
          r.path +
          ": " +
          r.totalLines +
          " line" +
          (r.totalLines === 1 ? "" : "s") +
          " (" +
          r.totalBytes +
          " byte" +
          (r.totalBytes === 1 ? "" : "s") +
          ")";
        if (
          r.lineStart === undefined ||
          r.lineEnd === undefined ||
          r.lineStart > r.lineEnd
        ) {
          header += " — no lines in range";
        } else {
          header += " — returned lines " + r.lineStart + "-" + r.lineEnd;
          if (r.truncated) {
            header +=
              "; file exceeds line-read cap (" +
              MAX_LINE_READ_BYTES +
              " bytes, " +
              Math.ceil(r.totalBytes / MAX_LINE_READ_BYTES) +
              " more pages may be unread)";
          }
        }
      } else {
        header =
          r.path +
          ": " +
          r.totalBytes +
          " byte" +
          (r.totalBytes === 1 ? "" : "s");
        if (r.returnedBytes === 0) {
          header +=
            " — nothing to return (offset " +
            r.start +
            " is at or past the file's end)";
        } else {
          const end = r.start + r.returnedBytes;
          const range =
            "(bytes " + r.start + "-" + end + " of " + r.totalBytes + ")";
          if (r.truncated) {
            header += " " + range + "; more available, next offset " + end;
          } else if (r.start > 0) {
            header += " " + range;
          }
        }
      }
      text = r.content === "" ? header : header + "\n" + r.content;
      break;
    }
    case "grep_file":
      text = await grepFileInBase(
        baseDir,
        args.path,
        args.pattern,
        args.context,
        args.max_matches,
        args.ignore_case,
      );
      break;
    case "search_code":
      text = await searchCodeInBase(baseDir, args);
      break;
    case "edit_file": {
      const r = await editFileInBase(
        baseDir,
        args.path,
        args.search,
        args.replace,
        args.replaceAll,
      );
      text =
        "edited " + r.path + ": replaced " + r.matched + " occurrence(s) (" +
        r.added + "+/" + r.removed + "-)";
      if (r.diff !== undefined) text += "\n" + r.diff;
      break;
    }
    case "write_file": {
      const r = await writeFileInBase(baseDir, args.path, args.content, args.append);
      text =
        (r.appended ? "appended" : "wrote") +
        " " +
        r.bytes +
        " bytes to " +
        r.path +
        (r.created ? " (new file)" : "") +
        " (" +
        r.added +
        "+/" +
        r.removed +
        "-)";
      if (r.diff !== undefined && r.created === false) text += "\n" + r.diff;
      break;
    }
    case "patch_files":
      text = await patchFilesInBase(baseDir, args);
      break;
    case "download_file": {
      const r = await downloadFileInBase(baseDir, args.url, args.path);
      text =
        "downloaded " +
        r.bytes +
        " bytes to " +
        r.path +
        (r.contentType ? " (" + r.contentType + ")" : "") +
        " (HTTP " +
        r.status +
        ") from " +
        r.url;
      break;
    }
    case "list_files": {
      const r = await listFilesInBase(
        baseDir,
        args.path,
        args.pattern,
        args.recursive,
        args.max_count,
      );
      const label = r.dirRel === "." ? "launch directory" : r.dirRel + "/";
      let header = label + ": " + r.total + " entr" + (r.total === 1 ? "y" : "ies");
      if (r.truncated) {
        header +=
          " (showing the first " +
          r.entries.length +
          " of " +
          r.total +
          "; raise max_count or refine the pattern)";
      }
      if (r.skipped > 0) {
        header +=
          " — skipped " +
          r.skipped +
          " symlinked director" +
          (r.skipped === 1 ? "y that resolves" : "ies that resolve") +
          " outside the launch directory";
      }
      text = r.entries.length === 0 ? header : header + "\n" + r.entries.join("\n");
      break;
    }
    default:
      throw new Error("unknown file tool " + JSON.stringify(name));
  }
  return { isError: false, content: [{ type: "text", text }] };
}
