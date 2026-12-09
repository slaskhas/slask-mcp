// snapshot-stub-test.ts — markRead/markWrite/persistSnapshot/loadSnapshot/
// restoreSnapshot/clearSnapshot. No server, no model.
//
// The snapshot module keeps a module-level in-memory store that persists across
// calls in one process (every mark persists that store, whatever the cwd). So
// this file uses a SINGLE tmpdir cwd and calls clearSnapshot() at the end of each
// { } block, which wipes both the store and the disk file — every block starts
// clean. Mirrors the conventions of checkpoint-test.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearSnapshot,
  loadSnapshot,
  markRead,
  markWrite,
  restoreSnapshot,
} from "../snapshot.js";
import {
  editFileInBase,
  resolveInBase,
  resetFileState,
  writeFileInBase,
} from "../files.js";

const snapPath = (cwd: string) => join(cwd, ".slask-state", "coding.snapshot.json");
const disk = async (p: string) => readFile(p, "utf8").catch(() => "");
const exists = async (p: string): Promise<boolean> =>
  stat(p).then((s) => s.isFile(), () => false);
// (await loadSnapshot(d)).entries is a Record, which has no numeric .length.
const entryCount = async (d: string): Promise<number> =>
  Object.keys((await loadSnapshot(d)).entries).length;

// One tmpdir for every test (see header note).
const cwd = join(
  tmpdir(),
  `slask-snapshot-${Date.now()}-${Math.random().toString(36).slice(2)}`
);
await mkdir(cwd, { recursive: true });

// 1. File tools auto-persist; restoreSnapshot restores originals + deletes new files.
{
  resetFileState();
  await writeFile(join(cwd, "a.txt"), "original-a\n", "utf8"); // existing, seeded
  await editFileInBase(cwd, "a.txt", "original-a", "edited-a", false);
  assert((await disk(join(cwd, "a.txt"))) === "edited-a\n", "edit did not land");
  await writeFileInBase(cwd, "b.txt", "new-b\n");              // client-created file

  assert(await exists(snapPath(cwd)), "coding.snapshot.json not written");
  const snap = await loadSnapshot(cwd);
  const absA = resolveInBase(cwd, "a.txt");
  const absB = resolveInBase(cwd, "b.txt");
  assert(snap.entries[absA] !== undefined, "edited (existing) file not tracked");
  assert(snap.entries[absA].existedBefore === true);
  assert(
    Buffer.from(snap.entries[absA].content, "base64").toString() === "original-a\n",
    "pre-edit bytes not stored for undo"
  );
  assert(snap.entries[absB] !== undefined, "created file not tracked");
  assert(snap.entries[absB].existedBefore === false);
  assert(snap.entries[absB].content === "", "created file has nothing to restore");

  const { restored, failed } = await restoreSnapshot(cwd);
  assert(failed.length === 0, failed.join());
  assert((await disk(join(cwd, "a.txt"))) === "original-a\n", "existing file not restored");
  assert(!(await exists(join(cwd, "b.txt"))), "new file not deleted");
  assert(restored.includes(absA) && restored.includes(absB));
  await clearSnapshot(cwd);
  console.log("PASS test1 — file tools auto-persist; restore restores + deletes");
}

// 2. markRead is idempotent: the first/original content wins.
{
  const abs = resolveInBase(cwd, "c.txt");
  await writeFile(join(cwd, "c.txt"), "first\n", "utf8");
  const st = await stat(join(cwd, "c.txt"));
  await markRead(cwd, abs, "first\n", { mtimeMs: st.mtimeMs, size: st.size });
  await markRead(cwd, abs, "second\n", { mtimeMs: st.mtimeMs, size: st.size }); // ignored
  const s = await loadSnapshot(cwd);
  assert(
    s.entries[abs] !== undefined &&
      s.entries[abs].content === Buffer.from("first\n", "utf8").toString("base64"),
    "original content should win over a later markRead"
  );
  assert(s.entries[abs].existedBefore === true);
  await clearSnapshot(cwd);
  console.log("PASS test2 — markRead is idempotent (original bytes win)");
}

// 3. markWrite records created/changed files; loadSnapshot round-trips the schema.
{
  const abs = resolveInBase(cwd, "d.txt");
  await markWrite(cwd, abs, false, 123, 5);
  const s = await loadSnapshot(cwd);
  assert(s.entries[abs] !== undefined, "markWrite entry missing");
  assert(s.entries[abs].existedBefore === false);
  assert(s.entries[abs].content === "");
  assert(s.entries[abs].mtime === 123);
  assert(s.entries[abs].size === 5);
  assert(s.cwd === cwd);
  assert(s.updatedAt.length > 0 && s.updatedAt.includes("T"), s.updatedAt);
  assert(Object.values(s.entries).length === 1, "unexpected entries");
  await clearSnapshot(cwd);
  console.log("PASS test3 — markWrite + loadSnapshot schema round trip");
}

// 4. loadSnapshot is tolerant: missing / corrupt / wrong-cwd / bad entries all ->
//     empty (bad entries dropped, good ones kept).
{
  await clearSnapshot(cwd);
  assert.deepEqual(await loadSnapshot(cwd), { cwd, updatedAt: "", entries: {} });

  await writeFile(snapPath(cwd), "not json", "utf8");
  assert((await entryCount(cwd)) === 0, "corrupt JSON not tolerated");

  await writeFile(
    snapPath(cwd),
    JSON.stringify({ cwd: join(cwd, "other"), updatedAt: "x", entries: {} }) + "\n",
    "utf8"
  );
  assert((await entryCount(cwd)) === 0, "wrong cwd snapshot loaded");

  const goodKey = join(cwd, "e.txt");
  await writeFile(
    snapPath(cwd),
    JSON.stringify({
      cwd,
      updatedAt: "x",
      entries: {
        [goodKey]: { content: "x", existedBefore: true, mtime: 1, size: 1 },
        bad: { content: "x" }, // missing required fields -> dropped
      },
    }) + "\n",
    "utf8"
  );
  const s = await loadSnapshot(cwd);
  assert(Object.keys(s.entries).length === 1, "bad entry not dropped");
  assert(goodKey in s.entries, "good entry lost");
  await clearSnapshot(cwd);
  console.log("PASS test4 — loadSnapshot tolerates corrupt/cross-cwd/bad entries");
}

// 5. clearSnapshot removes the file + store (idempotent); restoring empty -> no-op.
{
  const abs = resolveInBase(cwd, "g.txt");
  await markWrite(cwd, abs, false, 1, 1);
  assert((await entryCount(cwd)) > 0, "nothing to clear");
  await clearSnapshot(cwd);
  assert((await entryCount(cwd)) === 0, "file not cleared");
  await clearSnapshot(cwd); // idempotent, never throws
  assert((await entryCount(cwd)) === 0);
  const r = await restoreSnapshot(cwd); // empty snapshot
  assert(r.restored.length === 0 && r.failed.length === 0);
  console.log("PASS test5 — clearSnapshot idempotent; empty restore is a no-op");
}

// 6. atomic temp+rename leaves no stray .tmp in .slask-state/.
{
  await markWrite(cwd, resolveInBase(cwd, "h.txt"), false, 1, 1);
  await markWrite(cwd, resolveInBase(cwd, "i.txt"), true, 1, 1);
  const files = await readdir(join(cwd, ".slask-state"));
  assert(files.every((f) => !f.endsWith(".tmp")), files.join(", "));
  assert(files.includes("coding.snapshot.json"));
  await clearSnapshot(cwd);
  console.log("PASS test6 — atomic write leaves no temp files");
}

await rm(cwd, { recursive: true, force: true });
console.log("\nALL SNAPSHOT TESTS PASSED");
process.exit(0);
