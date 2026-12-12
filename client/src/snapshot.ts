// snapshot.ts — content snapshot of the files the client changed, to power
// `/undo`. The model's file tools (read/edit/write) can modify the workspace;
// this module tracks, per changed file, its pre-change bytes (base64) plus
// whether the file existed before the change. It auto-persists after every
// mark to `<cwd>/.slask-state/coding.snapshot.json`, so an interrupted run can
// still be undone.
//
// Mirrors `checkpoint.ts` conventions: atomic temp-file + rename, the
// `.slask-state/` cwd guard (a snapshot from another project dir is never
// restored), tolerant loads, and never throws — a failed write only warns.
//
// `restoreSnapshot` is git-agnostic (plain content restore, not `git checkout`
//), so it is testable in a plain tmpdir and works on non-repo workspaces.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// ---------------------------------------------------------------------------
// paths + schema
// ---------------------------------------------------------------------------

const SNAPSHOT_DIR = ".slask-state";
const SNAPSHOT_FILE = "coding.snapshot.json";

// `SLASK_SNAPSHOT_FILE` is set only for background-job children (jobs.ts), which
// keep their own undo record in the job directory instead of the workspace's.
const snapshotPath = (cwd: string) =>
  process.env.SLASK_SNAPSHOT_FILE || join(cwd, SNAPSHOT_DIR, SNAPSHOT_FILE);

const EMPTY_SNAPSHOT = { cwd: "", updatedAt: "", entries: {} };

/** A single file's pre-change record, keyed by its absolute resolved path. */
interface SnapshotEntry {
  /** Base64 of the pre-change content; `""` for files the client created. */
  content: string;
  /** Whether the file existed before the client changed it. */
  existedBefore: boolean;
  mtime: number;
  size: number;
}

/** The full on-disk schema. */
export interface Snapshot {
  /** cwd the snapshot was written for — restored only when it matches. */
  cwd: string;
  /** ISO-8601 timestamp of the last mark. */
  updatedAt: string;
  /** File (abs path) -> its pre-change record. */
  entries: Record<string, SnapshotEntry>;
}

// In-memory running store (the "current session" view). Marks update it and
// auto-persist to disk; `loadSnapshot`/restore read the disk (authoritative
// across process restarts).
const store = new Map<string, SnapshotEntry>();

// ---------------------------------------------------------------------------
// save / load / clear
// ---------------------------------------------------------------------------

/**
 * Atomically write the running store to `<cwd>/.slask-state/coding.snapshot.json`.
 * Never throws: a failed write only warns.
 */
export async function persistSnapshot(baseDir: string): Promise<void> {
  try {
    const snap: Snapshot = {
      cwd: baseDir,
      updatedAt: new Date().toISOString(),
      entries: Object.fromEntries(store),
    };
    const path = snapshotPath(baseDir);
    await mkdir(dirname(path), { recursive: true });
    const tmp =
      `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, JSON.stringify(snap, null, 2) + "\n", "utf8");
    await rename(tmp, path);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ⚠ could not save snapshot: ${msg}`);
  }
}

/** Validate one entry (used by the tolerant load). */
function isSnapshotEntry(o: unknown): o is SnapshotEntry {
  if (typeof o !== "object" || o === null) return false;
  const e = o as Record<string, unknown>;
  return (
    typeof e.content === "string" &&
    typeof e.existedBefore === "boolean" &&
    typeof e.mtime === "number" &&
    typeof e.size === "number"
  );
}

/**
 * Tolerantly load the snapshot for `baseDir`. Returns an empty snapshot unless
 * the parsed object matches the schema **and** `p.cwd === baseDir` (a
 * snapshot from a different project dir is never restored). Missing/corrupt
 * reads → empty snapshot. Never throws.
 */
export async function loadSnapshot(baseDir: string): Promise<Snapshot> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(snapshotPath(baseDir), "utf8"));
  } catch {
    return { ...EMPTY_SNAPSHOT, cwd: baseDir };
  }
  if (typeof parsed !== "object" || parsed === null)
    return { ...EMPTY_SNAPSHOT, cwd: baseDir };
  const p = parsed as Record<string, unknown>;
  if (typeof p.cwd !== "string" || p.cwd !== baseDir)
    return { ...EMPTY_SNAPSHOT, cwd: baseDir };
  const entries: Record<string, SnapshotEntry> = {};
  const rawEntries = p.entries;
  if (typeof rawEntries === "object" && rawEntries !== null) {
    for (const [k, v] of Object.entries(rawEntries as Record<string, unknown>)) {
      if (!isSnapshotEntry(v)) continue;
      entries[k] = v;
    }
  }
  return {
    cwd: baseDir,
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : "",
    entries,
  };
}

/** Remove the snapshot for `baseDir` and drop the in-memory store. A missing
 * snapshot is the same state as a cleared one, so absence is never an error. */
export async function clearSnapshot(baseDir: string): Promise<void> {
  store.clear();
  try {
    await rm(snapshotPath(baseDir));
  } catch {
    /* absent or unreadable — treat as cleared */
  }
}

// ---------------------------------------------------------------------------
// mark / restore
// ---------------------------------------------------------------------------

/**
 * Record the pre-change bytes of an **existing** file for later undo. Skipped
 * if the file is already present so the first/original content wins (a file
 * edited repeatedly keeps only its original bytes for undo). Auto-persists.
 */
export async function markRead(
  baseDir: string,
  abs: string,
  content: string,
  st: { mtimeMs: number; size: number },
): Promise<void> {
  if (store.has(abs)) return;
  store.set(abs, {
    content: Buffer.from(content, "utf8").toString("base64"),
    existedBefore: true,
    mtime: st.mtimeMs,
    size: st.size,
  });
  await persistSnapshot(baseDir);
}

/**
 * Record that the client **created** (or changed) a file. `existedBefore`
 * tells undo whether to restore the old bytes (true) or just delete the file
 * (false — a brand-new file). Content is stored only for existing files; a
 * created file has nothing to restore. Auto-persists.
 */
export async function markWrite(
  baseDir: string,
  abs: string,
  existedBefore: boolean,
  mtime: number,
  size: number,
): Promise<void> {
  store.set(abs, { content: "", existedBefore, mtime, size });
  await persistSnapshot(baseDir);
}

/**
 * Restore the files recorded in the snapshot: for each entry, write the original
 * bytes back if the file existed before (`existedBefore`), or delete the file
 * (if present) if it was created by the client. Returns a per-file report of
 * absolute paths that were restored vs. failed. Does NOT clear the snapshot
 * (the REPL `/undo` does restore → print → `clearSnapshot`). Never throws.
 */
export async function restoreSnapshot(
  baseDir: string,
): Promise<{ restored: string[]; failed: string[] }> {
  const snap = await loadSnapshot(baseDir);
  const restored: string[] = [];
  const failed: string[] = [];
  for (const [abs, e] of Object.entries(snap.entries)) {
    try {
      if (e.existedBefore) {
        const content = Buffer.from(e.content, "base64").toString("utf8");
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, content, "utf8");
        restored.push(abs);
      } else {
        await rm(abs).catch(() => {}); // absent is fine — already deleted
        restored.push(abs);
      }
    } catch {
      failed.push(abs);
    }
  }
  return { restored, failed };
}
