// files-stub-test.ts — standalone tests for the built-in file tools (files.ts).
//
// No MCP server and no model endpoint needed: `baseDir` is an explicit argument
// (not `process.cwd()`), so everything runs against a throwaway temp tree and an
// "outside" temp tree that must stay unreachable. Symlinks crossing from `root`
// to `outside` are the escape vector. Mirrors the skills-stub patterns:
// `assert/strict`, a `thrown` helper for async rejections, `tmpdir()` workspaces.
import assert from "node:assert/strict";
import http from "node:http";
import {
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CallToolResult } from "../types.js";
import {
  callFileTool,
  FILE_TOOL_NAMES,
  downloadFileInBase,
  editFileInBase,
  fileTools,
  globToRegExp,
  grepFileInBase,
  listFilesInBase,
  MAX_DOWNLOAD_BYTES,
  patchFilesInBase,
  resolveExistingInBase,
  resolveInBase,
  readFileInBase,
  resetFileState,
  searchCodeInBase,
  writeFileInBase,
} from "../files.js";

// callFileTool always returns a single text part.
const textOf = (r: CallToolResult): string => {
  const first = r.content[0];
  assert(first.type === "text", JSON.stringify(first));
  return first.text;
};

// assert.throws only sees *synchronous* throws; capture rejections **and**
// synchronous throws (used for both sync `resolveInBase` and the async ops)
// by awaiting inside a try/catch.
const thrown = async (f: () => unknown): Promise<string> => {
  let message = "";
  try {
    await f();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  assert(message !== "", "expected a throw but got none");
  return message;
};

// ---------------------------------------------------------------------------
// workspaces: `root` is the launch dir (baseDir); `outside` must stay
// unreachable. Symlinks crossing from root to outside are the escape vector.
// ---------------------------------------------------------------------------
const root = join(tmpdir(), `slask-files-stub-${Date.now()}`);
const outside = join(
  tmpdir(),
  `slask-files-outside-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
await mkdir(root, { recursive: true });
await mkdir(outside, { recursive: true });

const insideOutTxt = join(outside, "outside.txt");
await writeFile(join(root, "notes.txt"), "line one\nline two\nline three\n", "utf8");
await writeFile(insideOutTxt, "secret outside content", "utf8");
await writeFile(join(outside, "secret.txt"), "secret outside file", "utf8");

const disk = async (p: string): Promise<string> => readFile(p, "utf8");

// ---------------------------------------------------------------------------
// 1. resolveInBase — string-level containment (empty, absolute, escapes) -----
// ---------------------------------------------------------------------------
{
  assert(resolveInBase(root, "notes.txt").endsWith("notes.txt"));
  assert(resolveInBase(root, "./notes.txt").endsWith("notes.txt"));
  assert(resolveInBase(root, "sub/dir/f.txt").endsWith("sub/dir/f.txt"));

  const mAbs = await thrown(() => resolveInBase(root, "/etc/passwd"));
  assert(/absolute paths are not allowed/.test(mAbs), mAbs);

  const m1 = await thrown(() => resolveInBase(root, ".."));
  assert(/escapes the launch directory/.test(m1), m1);
  const m2 = await thrown(() => resolveInBase(root, "../x.txt"));
  assert(/escapes the launch directory/.test(m2), m2);
  const m3 = await thrown(() => resolveInBase(root, "a/../../etc/passwd"));
  assert(/escapes the launch directory/.test(m3), m3);
  const m4 = await thrown(() => resolveInBase(root, ""));
  assert(/path must not be empty/.test(m4), m4);
  console.log("PASS test1 — resolveInBase escapes are rejected");
}

// ---------------------------------------------------------------------------
// 2. symlink escape: a link inside root pointing outside is refused; a link
// inside root pointing inside root is fine; a symlinked *dir* pointing outside
// is refused when followed into a file ----------------------------------------
// ---------------------------------------------------------------------------
{
  // link inside root -> file outside (string layer passes, symlink layer must reject)
  const linkInsideOut = join(root, "link.txt");
  await symlink(insideOutTxt, linkInsideOut);
  const m = await resolveExistingInBase(root, linkInsideOut).catch((e: Error) => e);
  assert(
    m instanceof Error && /escapes the launch directory \(symlink\)/.test(m.message),
    `expected symlink-escape rejection, got ${m instanceof Error ? m.message : String(m)}`
  );

  // link inside root -> file inside root (allowed)
  await writeFile(join(root, "inner.txt"), "inner content", "utf8");
  const innerLink = join(root, "inlink.txt");
  await symlink(join(root, "inner.txt"), innerLink);
  await resolveExistingInBase(root, innerLink); // must not throw

  // symlinked directory pointing outside, followed into a file
  await symlink(outside, join(root, "escdir"));
  const mDir = await resolveExistingInBase(
    root,
    join(root, "escdir", "secret.txt"),
  ).catch((e: Error) => e);
  assert(
    mDir instanceof Error && /escapes the launch directory \(symlink\)/.test(mDir.message),
    `expected symlinked-dir escape rejection, got ${mDir instanceof Error ? mDir.message : String(mDir)}`
  );
  console.log("PASS test2 — symlink escapes rejected, in-base links allowed");
}

// ---------------------------------------------------------------------------
// 3. readFileInBase: round-trip, missing, directory, binary, empty, truncation
// ---------------------------------------------------------------------------
{
  const r = await readFileInBase(root, "notes.txt");
  assert(r.path.endsWith("notes.txt"), r.path);
  assert(r.content === "line one\nline two\nline three\n", r.content);
  assert(r.totalBytes > 0, String(r.totalBytes));
  assert(r.truncated === false, String(r.truncated));

  const mMiss = await thrown(() => readFileInBase(root, "nope.txt"));
  assert(/no such file/.test(mMiss), mMiss);

  await mkdir(join(root, "subdir"), { recursive: true });
  const mDir = await thrown(() => readFileInBase(root, "subdir"));
  assert(/is a directory/.test(mDir), mDir);

  await writeFile(join(root, "bin.dat"), Buffer.from([0x68, 0x65, 0x00, 0x6c, 0x6c, 0x6f]));
  const mBin = await thrown(() => readFileInBase(root, "bin.dat"));
  assert(/not a plain text file/.test(mBin), mBin);

  await writeFile(join(root, "empty.txt"), "");
  const empty = await readFileInBase(root, "empty.txt");
  assert(empty.content === "" && empty.totalBytes === 0 && empty.truncated === false);

  // oversize -> truncated flag, totalBytes = real size, content capped at 64KiB
  const BIG = 200_000;
  await writeFile(join(root, "big.txt"), "a".repeat(BIG));
  const big = await readFileInBase(root, "big.txt");
  assert(big.truncated === true, String(big.truncated));
  assert(big.totalBytes === BIG, String(big.totalBytes));
  assert(big.content.length === 65536, String(big.content.length));
  console.log("PASS test3 — readFileInBase (round-trip, missing, dir, binary, truncated)");
}

// ---------------------------------------------------------------------------
// 4. editFileInBase: no match, multi (with/without replaceAll), empty search,
// delete, single match, subdir ----------------------------------------------
// ---------------------------------------------------------------------------
{
  await writeFile(join(root, "f.txt"), "a b a b\nx y\n", "utf8");

  // no match -> throw
  const mNoMatch = await thrown(() =>
    editFileInBase(root, "f.txt", "zzz", "q", false),
  );
  assert(/no match for the search string/.test(mNoMatch), mNoMatch);

  // empty search -> throw
  const mEmptySearch = await thrown(() =>
    editFileInBase(root, "f.txt", "", "q", false),
  );
  assert(/search must be a non-empty string/.test(mEmptySearch), mEmptySearch);

  // multiple matches, replaceAll false -> throw with count
  const mMulti = await thrown(() => editFileInBase(root, "f.txt", "a", "X", false));
  assert(/matches 2 times/.test(mMulti), mMulti);

  // multiple matches, replaceAll true -> replaces all (verify on disk)
  await editFileInBase(root, "f.txt", "a", "X", true);
  assert((await disk(join(root, "f.txt"))) === "X b X b\nx y\n");

  // single match (replace "x" — appears once now)
  await editFileInBase(root, "f.txt", "x", "y", false);
  assert((await disk(join(root, "f.txt"))) === "X b X b\ny y\n");

  // delete via empty replace
  await writeFile(join(root, "f2.txt"), "keep REMOVE this keep\n", "utf8");
  const dr = await editFileInBase(root, "f2.txt", "REMOVE", "", false);
  assert(dr.matched === 1, String(dr.matched));
  assert((await disk(join(root, "f2.txt"))) === "keep  this keep\n");

  // subdir edit
  await mkdir(join(root, "deeper"), { recursive: true });
  await writeFile(join(root, "deeper", "g.txt"), "one\ntwo\n");
  await editFileInBase(root, "deeper/g.txt", "two", "TWO", false);
  assert((await disk(join(root, "deeper", "g.txt"))) === "one\nTWO\n");

  console.log("PASS test4 — editFileInBase (no-match, multi, delete, subdir)");
}

// ---------------------------------------------------------------------------
// 5. writeFileInBase: create, nested parents, overwrite, missing content,
// directory target, escape, symlinked-escape-parent --------------------------
// ---------------------------------------------------------------------------
{
  // create
  const w = await writeFileInBase(root, "new.txt", "hello");
  assert(w.created === true, String(w.created));
  assert(w.path === "new.txt", w.path);
  assert((await disk(join(root, "new.txt"))) === "hello");

  // nested path auto-creates parents (all inside base)
  const w2 = await writeFileInBase(root, "a/b/c.txt", "deep");
  assert(w2.created === true, String(w2.created));
  assert((await disk(join(root, "a", "b", "c.txt"))) === "deep");

  // overwrite
  const w3 = await writeFileInBase(root, "new.txt", "hello again");
  assert(w3.created === false, String(w3.created));
  assert((await disk(join(root, "new.txt"))) === "hello again");

  // missing content -> throw
  const mNoContent = await thrown(() => writeFileInBase(root, "nope.txt", undefined));
  assert(/content is required/.test(mNoContent), mNoContent);

  // existing directory as target -> throw
  const mDir = await thrown(() => writeFileInBase(root, "subdir", "x"));
  assert(/is a directory/.test(mDir), mDir);

  // string-layer escape
  const mEsc = await thrown(() => writeFileInBase(root, "../outside.txt", "x"));
  assert(/escapes the launch directory/.test(mEsc), mEsc);

  // symlinked parent pointing outside -> symlink-layer reject
  await symlink(outside, join(root, "escparent"));
  const mEscParent = await thrown(() =>
    writeFileInBase(root, "escparent/new.txt", "x"),
  );
  assert(
    /escapes the launch directory \(symlink\)/.test(mEscParent),
    mEscParent,
  );

  console.log("PASS test5 — writeFileInBase (create, nested, overwrite, reject)");
}

// ---------------------------------------------------------------------------
// 5b. writeFileInBase append mode: extend existing, create-if-missing,
//     chunked write, preserve existing content, escapes still reject ----------
// ---------------------------------------------------------------------------
{
  // append to an existing file preserves and extends its content
  await writeFileInBase(root, "app.txt", "first", false);
  const a1 = await writeFileInBase(root, "app.txt", "second", true);
  assert(a1.appended === true, String(a1.appended));
  assert(a1.created === false, String(a1.created));
  assert((await disk(join(root, "app.txt"))) === "firstsecond");

  // chunked write: first chunk overwrites, the rest append
  await writeFileInBase(root, "chunk.txt", "AAA", false);
  await writeFileInBase(root, "chunk.txt", "BBB", true);
  await writeFileInBase(root, "chunk.txt", "CCC", true);
  assert((await disk(join(root, "chunk.txt"))) === "AAABBBCCC");

  // append on a missing file creates it (created: true, appended: true)
  const a2 = await writeFileInBase(root, "newappend.txt", "solo", true);
  assert(a2.created === true, String(a2.created));
  assert((await disk(join(root, "newappend.txt"))) === "solo");

  // existing content is preserved (never truncated) when append: true
  await writeFileInBase(root, "app2.txt", "keep", false);
  await writeFileInBase(root, "app2.txt", " more", true);
  assert((await disk(join(root, "app2.txt"))) === "keep more");

  // append is sandboxed identically: directory + escape targets are refused
  const mDirAppend = await thrown(() => writeFileInBase(root, "subdir", "x", true));
  assert(/is a directory/.test(mDirAppend), mDirAppend);
  const mEscAppend = await thrown(() => writeFileInBase(root, "../outside.txt", "x", true));
  assert(/escapes the launch directory/.test(mEscAppend), mEscAppend);
  const mEscParentAppend = await thrown(() =>
    writeFileInBase(root, "escparent/new.txt", "x", true),
  );
  assert(/escapes the launch directory \(symlink\)/.test(mEscParentAppend), mEscParentAppend);

  console.log("PASS test5b — writeFileInBase append (extend, chunk, create, preserve, reject)");
}

// ---------------------------------------------------------------------------
// 6. fileTools(): 8 tools, names, required arrays, non-empty descriptions ----
// ---------------------------------------------------------------------------
{
  const tools = fileTools();
  assert(tools.length === 8, String(tools.length));
  const byName = new Map(tools.map((t) => [t.function.name, t]));
  for (const n of [
    "read_file",
    "grep_file",
    "search_code",
    "edit_file",
    "write_file",
    "patch_files",
    "download_file",
    "list_files",
  ]) {
    assert(byName.has(n), n);
  }
  const req = (t: any) => JSON.stringify(t.function.parameters.required);
  assert(req(byName.get("read_file")!) === JSON.stringify(["path"]));
  assert(req(byName.get("search_code")!) === JSON.stringify(["pattern"]));
  assert(req(byName.get("edit_file")!) === JSON.stringify(["path", "search", "replace"]));
  assert(req(byName.get("write_file")!) === JSON.stringify(["path", "content"]));
  assert(req(byName.get("patch_files")!) === JSON.stringify(["files"]));
  assert(req(byName.get("download_file")!) === JSON.stringify(["url"]));
  assert(req(byName.get("list_files")!) === JSON.stringify(["path"]));
  const rp = (byName.get("read_file")!.function.parameters) as any;
  assert(rp.properties.path.type === "string", "read_file.path should be a string");
  assert(rp.properties.offset.type === "integer", "read_file.offset should be an integer");
  assert(rp.properties.bytes.type === "integer", "read_file.bytes should be an integer");
  assert(rp.properties.start_line.type === "integer", "read_file.start_line should be an integer");
  assert(rp.properties.end_line.type === "integer", "read_file.end_line should be an integer");
  const wp = (byName.get("write_file")!.function.parameters) as any;
  assert(wp.properties.append.type === "boolean", "write_file.append should be a boolean");
  const lp = (byName.get("list_files")!.function.parameters) as any;
  assert(lp.properties.path.type === "string", "list_files.path should be a string");
  assert(lp.properties.pattern.type === "string", "list_files.pattern should be a string");
  assert(lp.properties.recursive.type === "boolean", "list_files.recursive should be a boolean");
  assert(lp.properties.max_count.type === "integer", "list_files.max_count should be an integer");
  const dp = (byName.get("download_file")!.function.parameters) as any;
  assert(dp.properties.url.type === "string", "download_file.url should be a string");
  assert(dp.properties.path.type === "string", "download_file.path should be a string");
  const sp = (byName.get("search_code")!.function.parameters) as any;
  assert(sp.properties.pattern.type === "string", "search_code.pattern should be a string");
  assert(sp.properties.ignore_case.type === "boolean", "search_code.ignore_case should be a boolean");
  const pp = (byName.get("patch_files")!.function.parameters) as any;
  assert(pp.properties.files.type === "array", "patch_files.files should be an array");
  for (const t of tools) {
    assert(t.type === "function", t.function.name);
    const d = t.function.description;
    assert(typeof d === "string" && d.length > 0, t.function.name);
    assert(d.includes("launch directory"), t.function.name);
  }
  console.log("PASS test6 — fileTools() shape (eight tools)");
}

// ---------------------------------------------------------------------------
// 7. callFileTool: routes each name; truncated read header; unknown name +
// escaped path throw ---------------------------------------------------------
// ---------------------------------------------------------------------------
{
  await writeFile(join(root, "route.txt"), "orig\n");
  const readRes = await callFileTool(root, "read_file", { path: "route.txt" });
  assert(readRes.isError === false, JSON.stringify(readRes));
  assert(textOf(readRes).includes("orig"), textOf(readRes));

  // truncated read surfaces the byte-range header in the router text
  const readBig = await callFileTool(root, "read_file", { path: "big.txt" });
  assert(/bytes 0-65536 of 200000/.test(textOf(readBig)), textOf(readBig));

  const editRes = await callFileTool(root, "edit_file", {
    path: "route.txt",
    search: "orig",
    replace: "edited",
  });
  assert(editRes.isError === false, JSON.stringify(editRes));
  assert((await disk(join(root, "route.txt"))) === "edited\n");
  assert(textOf(editRes).includes("route.txt"), textOf(editRes));

  const writeRes = await callFileTool(root, "write_file", {
    path: "route2.txt",
    content: "fresh\n",
  });
  assert(writeRes.isError === false, JSON.stringify(writeRes));
  assert((await disk(join(root, "route2.txt"))) === "fresh\n");
  assert(textOf(writeRes).includes("route2.txt"), textOf(writeRes));

  // append routes through the router and extends the existing file
  const appRes = await callFileTool(root, "write_file", {
    path: "route2.txt",
    content: " and more\n",
    append: true,
  });
  assert(appRes.isError === false, JSON.stringify(appRes));
  assert((await disk(join(root, "route2.txt"))) === "fresh\n and more\n");
  assert(/appended/.test(textOf(appRes)), textOf(appRes));

  // unknown name -> throw (not an isError result)
  const mUnknown = await thrown(() => callFileTool(root, "no_such_tool", {}));
  assert(/unknown file tool/.test(mUnknown), mUnknown);

  // escaped path through the router -> reject
  const mEscRouter = await thrown(() =>
    callFileTool(root, "read_file", { path: "../outside.txt" }),
  );
  assert(/escapes the launch directory/.test(mEscRouter), mEscRouter);

  console.log("PASS test7 — callFileTool routing, truncated header, unknown/escape");
}

// ---------------------------------------------------------------------------
// 8. range reads (offset / bytes): correct substring, per-call cap, remaining,
//    empty/past-EOF, invalid args, range-only binary scan, router headers ----
// ---------------------------------------------------------------------------
{
  // predictable ASCII file (1 byte per char) so byte offsets == char offsets
  const pat = Array.from(
    { length: 300 },
    (_, i) => String.fromCharCode(97 + (i % 26)),
  ).join("");
  await writeFile(join(root, "range.txt"), pat, "utf8");

  // plain in-file range -> correct slice + pagination flag
  const rr = await readFileInBase(root, "range.txt", 100, 30);
  assert(rr.path === "range.txt", rr.path);
  assert(rr.content === pat.slice(100, 130), rr.content);
  assert(rr.totalBytes === 300, String(rr.totalBytes));
  assert(rr.start === 100, String(rr.start));
  assert(rr.returnedBytes === 30, String(rr.returnedBytes));
  assert(rr.truncated === true, String(rr.truncated));

  // bytes > remaining -> returns the rest, not truncated (no next page)
  const tail = await readFileInBase(root, "range.txt", 290, 50);
  assert(tail.content === pat.slice(290), tail.content);
  assert(tail.returnedBytes === 10, String(tail.returnedBytes));
  assert(tail.truncated === false, String(tail.truncated));

  // offset at file end / past EOF -> empty, nothing to read (clamped start)
  const atEnd = await readFileInBase(root, "range.txt", 300, 50);
  assert(
    atEnd.content === "" && atEnd.returnedBytes === 0 && atEnd.truncated === false,
  );
  const past = await readFileInBase(root, "range.txt", 99999, 50);
  assert(
    past.content === "" && past.returnedBytes === 0 && past.truncated === false,
    String(past.start),
  );
  assert(past.start === 300, String(past.start));

  // per-call cap: requesting >65536 bytes still returns at most 65536
  // (big.txt from test 3 = 200000 'a's)
  const capped = await readFileInBase(root, "big.txt", 1000, 999999);
  assert(capped.returnedBytes === 65536, String(capped.returnedBytes));
  assert(capped.truncated === true, String(capped.truncated));
  assert(capped.content === "a".repeat(65536), String(capped.content.length));

  // invalid offset / bytes -> actionable throws
  const mOffNeg = await thrown(() => readFileInBase(root, "range.txt", -5, 10));
  assert(/offset must be a non-negative integer byte offset/.test(mOffNeg), mOffNeg);
  const mOffNaN = await thrown(() => readFileInBase(root, "range.txt", "abc", 10));
  assert(/offset must be a non-negative integer byte offset/.test(mOffNaN), mOffNaN);
  const mBytesZero = await thrown(() => readFileInBase(root, "range.txt", 0, 0));
  assert(/bytes must be a positive integer byte count/.test(mBytesZero), mBytesZero);
  const mBytesStr = await thrown(() => readFileInBase(root, "range.txt", 0, "ten"));
  assert(/bytes must be a positive integer byte count/.test(mBytesStr), mBytesStr);

  // range-only binary scan: a NUL *inside* the requested range is rejected;
  // a NUL *outside* it is not scanned, so that range reads fine.
  const bin = Buffer.alloc(300);
  for (let i = 0; i < 300; i += 1) bin[i] = i === 50 ? 0 : 97 + (i % 26);
  await writeFile(join(root, "bin-range.txt"), bin);
  const mInRange = await thrown(() =>
    readFileInBase(root, "bin-range.txt", 40, 20),
  );
  assert(/not a plain text file \(binary content\)/.test(mInRange), mInRange);
  const okOutside = await readFileInBase(root, "bin-range.txt", 0, 20);
  assert(
    okOutside.returnedBytes === 20 && okOutside.truncated === true,
    String(okOutside.returnedBytes),
  );

  // router: a range read surfaces the byte range + "next offset" hint; an
  // empty range surfaces the "nothing to return" message.
  const rRange = await callFileTool(root, "read_file", {
    path: "range.txt",
    offset: 100,
    bytes: 30,
  });
  assert(/bytes 100-130 of 300/.test(textOf(rRange)), textOf(rRange));
  assert(/more available, next offset 130/.test(textOf(rRange)), textOf(rRange));
  const rEmpty = await callFileTool(root, "read_file", {
    path: "range.txt",
    offset: 99999,
  });
  assert(/nothing to return/.test(textOf(rEmpty)), textOf(rEmpty));

  console.log("PASS test8 — range reads (substring, cap, remaining, empty, invalid, binary)");
}

// ---------------------------------------------------------------------------
// 9. grep_file: matching lines only, context, caps, sandbox ------------------
// ---------------------------------------------------------------------------
{
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1} ${i % 50 === 0 ? "NEEDLE here" : "filler"}`);
  await writeFile(join(root, "big.txt"), lines.join("\n"));
  const r = textOf(await callFileTool(root, "grep_file", { path: "big.txt", pattern: "needle" }));
  assert(/big\.txt: 4 matching lines of 200/.test(r), r);
  assert(r.includes("L1: line 1 NEEDLE here") && r.includes("L51: ") && !r.includes("filler"), r);
  const c = textOf(await callFileTool(root, "grep_file", { path: "big.txt", pattern: "NEEDLE", context: 1, max_matches: 2 }));
  assert(/showing the first 2/.test(c), c);
  assert(c.includes("L2- line 2 filler") && c.includes("\n--\nL50- "), c);
  const cs = textOf(await callFileTool(root, "grep_file", { path: "big.txt", pattern: "needle", ignore_case: false }));
  assert(/0 matching lines/.test(cs), cs);
  const lit = textOf(await callFileTool(root, "grep_file", { path: "big.txt", pattern: "line 1 (" }));
  assert(/0 matching lines/.test(lit), "an invalid regex is searched literally: " + lit);
  await writeFile(join(root, "wide.txt"), "x".repeat(2000) + " hit");
  assert(textOf(await callFileTool(root, "grep_file", { path: "wide.txt", pattern: "hit" })).length < 500, "long lines are clipped");
  assert(/must not be empty/.test(await thrown(() => callFileTool(root, "grep_file", { path: "big.txt", pattern: "" }))));
  assert(/no such file/.test(await thrown(() => callFileTool(root, "grep_file", { path: "nope.txt", pattern: "a" }))));
  assert(/escapes the launch directory/.test(await thrown(() => callFileTool(root, "grep_file", { path: "../x", pattern: "a" }))));
  await writeFile(join(root, "bin.dat"), Buffer.from([65, 0, 66]));
  assert(/binary/.test(await thrown(() => callFileTool(root, "grep_file", { path: "bin.dat", pattern: "A" }))));
  console.log("PASS test9 — grep_file (matches, context, caps, literal fallback, sandbox, binary)");
}

// ---------------------------------------------------------------------------
// 10. list_files: fixture, direct listing, glob patterns --------------------
// ---------------------------------------------------------------------------
{
  const lr = join(root, "listroot");
  await mkdir(join(lr, "sub/nested"), { recursive: true });
  await mkdir(join(lr, "sub2"), { recursive: true });
  await writeFile(join(lr, "a.txt"), "x", "utf8");
  await writeFile(join(lr, "b.md"), "y", "utf8");
  await writeFile(join(lr, ".env"), "z", "utf8");
  await writeFile(join(lr, "sub/c.txt"), "c", "utf8");
  await writeFile(join(lr, "sub/.hidden"), "h", "utf8");
  await writeFile(join(lr, "sub/nested/d.txt"), "d", "utf8");
  await writeFile(join(lr, "sub/nested/.git"), "g", "utf8");
  await writeFile(join(lr, "sub2/empty.txt"), "e", "utf8");
  // symlinked dir -> outside (listed, never entered); symlinked dir -> in-base
  // (entered; cycle-safe via the visited real-path set)
  await symlink(outside, join(lr, "escsub"));
  await symlink(join(lr, "sub"), join(lr, "goodlink"));

  const ls = (
    pattern?: string,
    recursive = false,
    maxCount?: unknown,
  ) => listFilesInBase(root, "listroot", pattern, recursive, maxCount);

  // globToRegExp directly — the contract the tool description promises
  assert(globToRegExp("*").test(".env"), "* must match dotfiles");
  assert(!globToRegExp("*").test("sub/c.txt"), "* must not cross /");
  assert(globToRegExp("**").test("a.txt") && globToRegExp("**").test("sub/nested/.git"), "** matches everything at any depth");
  assert(globToRegExp("a/*.txt").test("a/b.txt") && !globToRegExp("a/*.txt").test("a/b/c.txt"), "single * stays one level");
  assert(globToRegExp("sub/**").test("sub"), "sub/** matches sub itself");
  assert(globToRegExp("sub/**").test("sub/nested/x.txt"), "sub/** crosses below sub");
  assert(!globToRegExp("sub/**/*.ts").test("sub"), "sub/**/*.ts does not match the prefix alone");
  assert(globToRegExp("[ab]").test("a") && !globToRegExp("[ab]").test("c"), "char class");
  assert(globToRegExp("x?y").test("xzy") && !globToRegExp("x?y").test("xy"), "? is one non-slash char");
  assert(globToRegExp("a+").test("a+") && !globToRegExp("a+").test("a"), "metachars are literal");
  assert(globToRegExp("x[y").test("x[y"), "unterminated [ is literal");
  assert(globToRegExp("[]").test("[]"), "empty class is literal");

  // direct listing: 7 entries, sorted, directories carry a trailing /, dotfile present
  const dir = await ls();
  assert(dir.dirRel === "listroot", dir.dirRel);
  assert(
    dir.entries.join(", ") === ".env, a.txt, b.md, escsub/, goodlink/, sub/, sub2/",
    dir.entries.join(", "),
  );
  assert(dir.total === 7 && dir.truncated === false && dir.skipped === 0, JSON.stringify(dir));

  // patterns: * (everything incl. dotfiles), literal match, wildcards, literal
  // metachars, rejected empty pattern
  assert((await ls("*")).entries.length === 7, (await ls("*")).entries.join(","));
  const exact = await ls(".env");
  assert(exact.entries.length === 1 && exact.entries[0] === ".env", exact.entries.join(","));
  const star = await ls("a*.txt");
  assert(star.entries.length === 1 && star.entries[0] === "a.txt", star.entries.join(","));
  const q = await ls("b.m?");
  assert(q.entries.length === 1 && q.entries[0] === "b.md", q.entries.join(","));
  assert((await ls("b.md")).entries.length === 1, "b.md matches with the dot literal");
  assert((await ls("a+")).entries.length === 0, "a+ is literal; no such file");
  assert((await ls("sub/*.txt")).entries.length === 0, "single * doesn't cross / (non-recursive)");
  assert((await ls("escsub/*")).entries.length === 0, "escsub has no direct children");
  assert(/pattern must not be empty/.test(await thrown(() => ls(""))), "empty pattern");

  console.log("PASS test10 — list_files direct listing + glob patterns");
}

// ---------------------------------------------------------------------------
// 11. list_files: recursive walk, symlink handling, max_count ---------------
// ---------------------------------------------------------------------------
{
  const ls = (
    pattern?: string,
    recursive = false,
    maxCount?: unknown,
  ) => listFilesInBase(root, "listroot", pattern, recursive, maxCount);

  const rec = await ls(undefined, true);
  assert(rec.total === 18 && rec.entries.length === 18 && rec.truncated === false, JSON.stringify(rec));
  assert(rec.skipped === 1, String(rec.skipped));
  assert(
    rec.entries.includes("sub/c.txt") && rec.entries.includes("goodlink/c.txt"),
    "linked subtree is entered under both names",
  );
  const uniq = new Set(rec.entries);
  assert(uniq.size === rec.entries.length, "no duplicate entries");

  const starRec = await ls("*", true);
  assert(starRec.total === 7, String(starRec.total));
  assert((await ls("**", true)).total === 18, "lone ** matches the whole tree");
  const txtAll = await ls("**/*.txt", true);
  assert(txtAll.total === 6, String(txtAll.total));
  assert(txtAll.entries.includes("a.txt"), "zero-segment **/ matches the top level");
  const dTxt = await ls("**/d.txt", true);
  assert(dTxt.entries.length === 2, dTxt.entries.join(","));
  const subAll = await ls("sub/**", true);
  assert(
    subAll.entries.length === 6 && subAll.entries.includes("sub/"),
    subAll.entries.join(","),
  );
  assert(subAll.entries.includes("sub/nested/.git"), subAll.entries.join(","));
  assert(!subAll.entries.includes("goodlink/c.txt"), "sub/** matches nowhere else");
  const subOne = await ls("sub/*.txt", true);
  assert(subOne.entries.length === 1 && subOne.entries[0] === "sub/c.txt", subOne.entries.join(","));

  // max_count: default 100 covers the small tree; a small cap truncates;
  // out-of-range values clamp or throw
  assert(rec.entries.length === 18, "default 100 covers the whole tree");
  const capped = await ls(undefined, true, 4);
  assert(capped.truncated === true && capped.entries.length === 4, JSON.stringify(capped));
  assert(capped.entries.join(", ") === ".env, a.txt, b.md, escsub/", capped.entries.join(", "));
  assert((await ls(undefined, true, 99999)).entries.length === 18, "1500 clamps to 1000 (tree is smaller)");
  assert(/max_count must be a positive integer/.test(await thrown(() => ls(undefined, true, 0))), "max_count 0");
  assert(/max_count must be a positive integer/.test(await thrown(() => ls(undefined, true, "-1"))), "max_count -1");
  assert(/max_count must be a positive integer/.test(await thrown(() => ls(undefined, true, "ten"))), "max_count 'ten'");

  // 1100-file tree: real truncation at the default cap, clamp at the hard cap
  const big = join(root, "bigroot");
  await mkdir(big, { recursive: true });
  for (let i = 0; i < 1100; i += 1) {
    await writeFile(join(big, "f" + i + ".txt"), "x", "utf8");
  }
  const bdef = await listFilesInBase(root, "bigroot");
  assert(bdef.total === 1100 && bdef.entries.length === 100 && bdef.truncated === true, JSON.stringify({ total: bdef.total, n: bdef.entries.length }));
  const bcap = await listFilesInBase(root, "bigroot", undefined, false, 1500);
  assert(bcap.entries.length === 1000, String(bcap.entries.length));
  const few = await listFilesInBase(root, "bigroot", "f11*.txt");
  assert(few.total === 11 && few.truncated === false, JSON.stringify(few));

  console.log("PASS test11 — list_files recursive walk, symlinks, max_count");
}

// ---------------------------------------------------------------------------
// 12. list_files: errors + router headers -----------------------------------
// ---------------------------------------------------------------------------
{
  // path-level errors (same sandbox contract as the other file tools)
  assert(/no such directory/.test(await thrown(() => listFilesInBase(root, "listroot/nope"))));
  assert(/is not a directory/.test(await thrown(() => listFilesInBase(root, "listroot/a.txt"))));
  assert(/escapes the launch directory/.test(await thrown(() => listFilesInBase(root, "../listroot"))));
  assert(/escapes the launch directory \(symlink\)/.test(await thrown(() => listFilesInBase(root, "listroot/escsub"))));

  const direct = textOf(await callFileTool(root, "list_files", { path: "listroot" }));
  assert(direct.startsWith("listroot/: 7 entries"), direct);
  assert(direct.includes(".env") && direct.includes("sub/") && !direct.includes("showing"), direct);

  const rec = textOf(
    await callFileTool(root, "list_files", { path: "listroot", recursive: true }),
  );
  assert(
    rec.startsWith("listroot/: 18 entries — skipped 1 symlinked directory that resolves"),
    rec,
  );
  assert(rec.includes("sub/c.txt") && rec.includes("goodlink/c.txt"), rec);

  const launch = textOf(await callFileTool(root, "list_files", { path: "." }));
  assert(launch.startsWith("launch directory:"), launch);

  const zero = textOf(await callFileTool(root, "list_files", { path: "listroot", pattern: "zzz" }));
  assert(zero === "listroot/: 0 entries", zero);

  const bigHead = textOf(await callFileTool(root, "list_files", { path: "bigroot" }));
  assert(
    /bigroot\/: 1100 entries \(showing the first 100 of 1100; raise max_count or refine the pattern\)/.test(bigHead),
    bigHead,
  );

  console.log("PASS test12 — list_files errors + router headers");
}

// ---------------------------------------------------------------------------
// 13. download_file: local HTTP server — happy path, redirect, refusals,
//     declared vs streamed size caps, router text ----------------------------
{
  const payload = "slask-mcp-download-test-payload-".repeat(500);

  const server = http.createServer((req, res) => {
    if (req.url === "/served.bin") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(payload.length),
      });
      res.end(payload);
    } else if (req.url === "/redirect") {
      res.writeHead(302, { location: "/served.bin" });
      res.end();
    } else if (req.url === "/declared-big") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(MAX_DOWNLOAD_BYTES * 2),
      });
      res.end("");
    } else if (req.url === "/big") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(MAX_DOWNLOAD_BYTES + 1));
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("nope");
    }
  });
  server.on("clientError", () => {});
  const port = await new Promise<number>((resolve, reject) => {
    server.on("error", reject);
    server.listen({ port: 0, host: "127.0.0.1" }, () => {
      const addr = server.address();
      if (typeof addr === "object" && addr !== null) {
        resolve(addr.port);
      } else {
        reject(
          new Error(
            "expected an AddressInfo from server.address(), got a string: " +
              addr,
          ),
        );
      }
    });
  });
  const base = "http://127.0.0.1:" + port;

  // Happy path: nested parent directories created, bytes preserved
  const r = await downloadFileInBase(root, base + "/served.bin", "dl/nested/a.bin");
  assert(r.path === "dl/nested/a.bin", r.path);
  assert(r.bytes === payload.length, String(r.bytes));
  assert(r.status === 200, String(r.status));
  assert((await disk(join(root, "dl/nested/a.bin"))) === payload, "payload corrupted");

  // Router text (via callFileTool) — exact format match
  const t = textOf(
    await callFileTool(root, "download_file", {
      url: base + "/served.bin",
      path: "dl/router.bin",
    }),
  );
  assert(
    t ===
      "downloaded " +
        payload.length +
        " bytes to dl/router.bin (application/octet-stream) (HTTP 200) from " +
        base +
        "/served.bin",
    t,
  );

  // Omitted path: filename derived from the URL
  await downloadFileInBase(root, base + "/served.bin");
  assert((await disk(join(root, "served.bin"))) === payload, "derived name failed");

  // Redirect followed
  await downloadFileInBase(root, base + "/redirect", "dl/red.bin");
  assert((await disk(join(root, "dl/red.bin"))) === payload, "redirect failed");

  // 404: actionable error, nothing written
  const m404 = await thrown(() => downloadFileInBase(root, base + "/missing", "dl/missing.bin"));
  assert(/HTTP 404/.test(m404), m404);
  assert((await disk(join(root, "dl/missing.bin")).catch(() => "")) === "", "no partial file");

  // Destination sandboxing (same contract as the other file tools)
  const mAbs = await thrown(() => downloadFileInBase(root, base + "/served.bin", "/etc/passwd"));
  assert(/absolute paths are not allowed/.test(mAbs), mAbs);
  const mEsc = await thrown(() => downloadFileInBase(root, base + "/served.bin", "../dl-outside.bin"));
  assert(/escapes the launch directory/.test(mEsc), mEsc);
  const mLaunch = await thrown(() => downloadFileInBase(root, base + "/served.bin", "."));
  assert(/launch directory itself/.test(mLaunch), mLaunch);
  const mDir = await thrown(() => downloadFileInBase(root, base + "/served.bin", "bigroot"));
  assert(/is a directory/.test(mDir), mDir);
  await symlink(join(outside, "outside.txt"), join(root, "dl-link"));
  const mLink = await thrown(() => downloadFileInBase(root, base + "/served.bin", "dl-link"));
  assert(/escapes the launch directory \(symlink\)/.test(mLink), mLink);
  await rm(join(root, "dl-link"));

  // URL scheme + validity
  const mFile = await thrown(() => downloadFileInBase(root, "file://" + join(root, "notes.txt")));
  assert(/only http and https/.test(mFile), mFile);
  const mFtp = await thrown(() => downloadFileInBase(root, "ftp://example.com/f.txt"));
  assert(/only http and https/.test(mFtp), mFtp);
  const mBad = await thrown(() => downloadFileInBase(root, "not a url at all"));
  assert(/not a valid URL/.test(mBad), mBad);
  const mEmpty = await thrown(() => downloadFileInBase(root, "   "));
  assert(/url is required/.test(mEmpty), mEmpty);

  // Size caps: declared (Content-Length) and streamed — no partial file left
  const mDecl = await thrown(() => downloadFileInBase(root, base + "/declared-big", "dl/declared.bin"));
  assert(/is declared/.test(mDecl), mDecl);
  const mBig = await thrown(() => downloadFileInBase(root, base + "/big", "dl/big.bin"));
  assert(/exceeded the.*byte limit/.test(mBig), mBig);
  assert((await disk(join(root, "dl/declared.bin")).catch(() => "")) === "", "declared-cap partial left behind");
  assert((await disk(join(root, "dl/big.bin")).catch(() => "")) === "", "streamed-cap partial left behind");

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      reject(new Error("server close timed out"));
    }, 5000);
    server.once("close", () => {
      clearTimeout(t);
      resolve();
    });
    server.close();
  });

  console.log("PASS test13 — download_file (happy path, redirect, refusals, size caps)");
}

// ---------------------------------------------------------------------------
// 14. write protection: `.git/`, `.slask-state/checkpoint.json` and
//     `.slask-ralph/` are blocked; `.slask-state/plan.md` stays writable ----
// ---------------------------------------------------------------------------
{
  // Seed the protected paths via raw fs (the sandbox itself would refuse to
  // write them, so the harness must seed them out of band).
  await mkdir(join(root, ".git"), { recursive: true });
  await writeFile(join(root, ".git", "config"), "user = test\n", "utf8");
  await mkdir(join(root, ".slask-state"), { recursive: true });
  await writeFile(join(root, ".slask-state", "checkpoint.json"), "{}\n", "utf8");
  await mkdir(join(root, ".slask-ralph"), { recursive: true });
  await writeFile(join(root, ".slask-ralph", "run-state.json"), "{}\n", "utf8");

  const mGit = await thrown(() => writeFileInBase(root, ".git/config", "x"));
  assert(mGit.includes("is blocked") && mGit.includes("git metadata"), mGit);

  const mCheck = await thrown(() => writeFileInBase(root, ".slask-state/checkpoint.json", "x"));
  assert(mCheck.includes("is blocked") && mCheck.includes("transcript checkpoint"), mCheck);

  const mRalph = await thrown(() => writeFileInBase(root, ".slask-ralph/run-state.json", "x"));
  assert(mRalph.includes("is blocked") && mRalph.includes("Ralph run state"), mRalph);

  // edit_file on a pre-seeded protected path is blocked the same way.
  const mEditGit = await thrown(() => editFileInBase(root, ".git/config", "user", "nope", false));
  assert(mEditGit.includes("is blocked") && mEditGit.includes("git metadata"), mEditGit);

  // plan.md stays writable (the model manages its own plan; only client-owned
  // state is protected).
  const p = await writeFileInBase(root, ".slask-state/plan.md", "# plan\n");
  assert(p.created === true, String(p.created));
  assert(p.path === ".slask-state/plan.md", p.path);
  assert((await disk(join(root, ".slask-state", "plan.md"))) === "# plan\n");

  console.log("PASS test14 — write protection: .git/.slask-ralph/checkpoint blocked, plan.md writable");
}

// ---------------------------------------------------------------------------
// 15. secret reads: `.env`/`id_rsa`/`*.key` are blocked by default by both
//     read_file and grep_file; `.slask/sensitive.enabled` or
//     SLASK_SENSITIVE_ENABLED=true reveals them; absent -> blocked again -----
// ---------------------------------------------------------------------------
{
  await writeFile(join(root, ".env"), "SECRET=1\n");
  await writeFile(join(root, "id_rsa"), "keydata\n");
  await writeFile(join(root, "app.key"), "keydata\n");

  const mEnv = await thrown(() => readFileInBase(root, ".env"));
  assert(mEnv.includes("is blocked") && mEnv.includes("secret file"), mEnv);
  assert(mEnv.includes(".slask/sensitive.enabled"), "hints file opt-in: " + mEnv);

  const mId = await thrown(() => readFileInBase(root, "id_rsa"));
  assert(mId.includes("is blocked") && mId.includes("secret file"), mId);

  const mKey = await thrown(() => readFileInBase(root, "app.key"));
  assert(mKey.includes("is blocked") && mKey.includes("secret file"), mKey);

  // grep_file is protected on the same rule.
  const mGrep = await thrown(() => grepFileInBase(root, ".env", "SECRET"));
  assert(mGrep.includes("is blocked") && mGrep.includes("secret file"), mGrep);

  // Opt-in via the workspace file -> secrets readable.
  await mkdir(join(root, ".slask"), { recursive: true });
  await writeFile(join(root, ".slask", "sensitive.enabled"), "true\n");
  assert((await readFileInBase(root, ".env")).content.includes("SECRET"), "file opt-in");
  assert((await grepFileInBase(root, ".env", "SECRET")).includes("SECRET"), "grep after file opt-in");

  // Opt-in via the env var (file removed) -> secrets readable.
  await rm(join(root, ".slask", "sensitive.enabled"));
  const envBefore = process.env.SLASK_SENSITIVE_ENABLED;
  process.env.SLASK_SENSITIVE_ENABLED = "true";
  try {
    assert((await readFileInBase(root, ".env")).content.includes("SECRET"), "env opt-in");
  } finally {
    process.env.SLASK_SENSITIVE_ENABLED = envBefore;
  }

  // Back to default (no file, env cleared) -> blocked again.
  assert((await thrown(() => readFileInBase(root, ".env"))).includes("secret file"), "blocked again");

  console.log("PASS test15 — secret reads blocked by default; opt-in via file or env var");
}

// ---------------------------------------------------------------------------
// 16. stale-write conflict: writing/editing a file that changed on disk since
//     the last read is refused; re-reading clears the baseline; brand-new
//     files (never read) and unchanged writes always succeed -----------------
// ---------------------------------------------------------------------------
{
  resetFileState(); // fresh baseline: no read history in this session yet
  const f = "stal.txt";
  await writeFile(join(root, f), "abc", "utf8"); // 3 bytes
  assert((await readFileInBase(root, f)).content === "abc", "baseline read");

  // External modification (raw fs): size and mtime both change.
  await writeFile(join(root, f), "abcde", "utf8"); // 5 bytes

  const mWrite = await thrown(() => writeFileInBase(root, f, "x"));
  assert(/changed after you last read it/.test(mWrite), mWrite);
  const mEdit = await thrown(() => editFileInBase(root, f, "abc", "xyz", false));
  assert(/changed after you last read it/.test(mEdit), mEdit);

  // Re-read resets the baseline; writing the same bytes is now allowed.
  assert((await readFileInBase(root, f)).content === "abcde", "re-read");
  const w = await writeFileInBase(root, f, "abcde");
  assert(w.created === false, String(w.created));
  assert(w.bytes === 5, String(w.bytes));
  assert((await disk(join(root, f))) === "abcde", "content after unchanged overwrite");

  // A file the model never read has no baseline -> writable.
  const nw = await writeFileInBase(root, "stal-new.txt", "hi\n");
  assert(nw.created === true, String(nw.created));
  assert(nw.bytes === 3, String(nw.bytes));

  console.log("PASS test16 — stale-write conflict (external mod blocks; re-read clears; new file OK)");
}

// ---------------------------------------------------------------------------
// 17. search_code: recursive regex search honoring .gitignore + default
//     ignored dirs, include/exclude path globs, 1-based line numbers, the
//     max_matches cap; invalid regex → literal search; routed via
//     callFileTool ----------------------------------------------------------
// ---------------------------------------------------------------------------
{
  await mkdir(join(root, "sc", "src"), { recursive: true });
  await mkdir(join(root, "sc", "build"), { recursive: true });
  await writeFile(join(root, "sc", ".gitignore"), "build/\n*.min.js\n");
  await writeFile(join(root, "sc", "src", "a.js"), "alpha\nfoo bar\n");
  await writeFile(join(root, "sc", "src", "b.txt"), "bar baz\nqaz\n");
  await writeFile(join(root, "sc", "build", "c.js"), "bar quux\n");
  await writeFile(join(root, "sc", "d.min.js"), "bar min\n");

  const r = await searchCodeInBase(root, { pattern: "bar", dir: "sc" });
  assert(/^search_code: bar — 2 matches across 2 file\(s\)\n/.test(r), r);
  assert(r.includes("sc/src/a.js: 1 match"), r);
  assert(r.includes("L2: foo bar"), r);
  assert(r.includes("L1: bar baz"), r);
  assert(!r.includes("build"), "gitignored dir must not be searched");
  assert(!r.includes("d.min.js"), "gitignored pattern must not be searched");

  const ri = await searchCodeInBase(root, {
    pattern: "bar",
    dir: "sc",
    include: "**/*.js",
  });
  assert(/across 1 file/.test(ri), ri);
  assert(ri.includes("sc/src/a.js: 1 match"), ri);
  assert(!ri.includes("b.txt"), ri);

  const rx = await searchCodeInBase(root, {
    pattern: "bar",
    dir: "sc",
    exclude: "**/*.txt",
  });
  assert(rx.includes("sc/src/a.js: 1 match"), rx);
  assert(!rx.includes("b.txt"), rx);

  // Invalid regex falls back to a literal search → no hits, header only.
  const rl = await searchCodeInBase(root, { pattern: "bar(", dir: "sc" });
  assert(/^search_code: bar\( — 0 matches across 0 file\(s\)$/.test(rl), rl);

  // 100 hits in one file → only the first 30 (default cap) are shown.
  await writeFile(
    join(root, "sc", "many.txt"),
    Array.from({ length: 100 }, () => "hit x").join("\n"),
  );
  const rc = await searchCodeInBase(root, { pattern: "hit", dir: "sc" });
  assert(/search_code: hit — 100 matches across 1 file\(s\)/.test(rc), rc);
  assert(/showing the first 30/.test(rc), rc);

  const rt = await callFileTool(root, "search_code", { pattern: "bar", dir: "sc" });
  assert(rt.isError === false, JSON.stringify(rt));
  assert(textOf(rt).includes("2 matches across 2 file(s)"), textOf(rt));
  assert(textOf(rt).includes("L2: foo bar"), textOf(rt));

  console.log("PASS test17 — search_code (gitignore, globs, line numbers, cap, router)");
}

// ---------------------------------------------------------------------------
// 18. patch_files: mixed edit / rewrite / new entries in one patch, the whole
//     patch validated before application (a bad entry leaves every file
//     untouched), per-file report with a small diff; snapshot persisted;
//     protected / missing-file / malformed entries rejected; router ----------
// ---------------------------------------------------------------------------
{
  resetFileState();
  await mkdir(join(root, "pc"), { recursive: true });
  const P = "pc";
  await writeFile(join(root, P, "one.txt"), "one\n");
  await writeFile(join(root, P, "two.txt"), "two\n");

  const ok = await patchFilesInBase(root, {
    files: [
      { path: P + "/one.txt", search: "one", replace: "ONE", replaceAll: true },
      { path: P + "/two.txt", content: "TWO\n" },
      { path: P + "/three.txt", content: "three\n" },
    ],
  });
  assert(ok.startsWith("patch_files: applied 3 file(s)"), ok);
  assert(ok.includes("edit pc/one.txt (1+/-1)"), ok);
  assert(ok.includes("write pc/two.txt (1+/-1)"), ok);
  assert(ok.includes("new pc/three.txt (0+/-0)"), ok);
  assert((await disk(join(root, P, "one.txt"))) === "ONE\n", "edit applied");
  assert((await disk(join(root, P, "two.txt"))) === "TWO\n", "rewrite applied");
  assert((await disk(join(root, P, "three.txt"))) === "three\n", "new file applied");

  const snapRaw = await readFile(
    join(root, ".slask-state", "coding.snapshot.json"),
  ).catch(() => "");
  assert(snapRaw.length > 0, "snapshot persisted after patch");
  assert(
    snapRaw.includes(Buffer.from("one\n").toString("base64")) &&
      snapRaw.includes(Buffer.from("two\n").toString("base64")),
    "pre-edit bytes recorded for undo",
  );

  // Atomic: a bad second entry must leave the first (good) entry unapplied.
  const before =
    (await disk(join(root, P, "one.txt"))) +
    "|" +
    (await disk(join(root, P, "two.txt")));
  const mBad = await thrown(() =>
    patchFilesInBase(root, {
      files: [
        { path: P + "/one.txt", content: "MUST_NOT_APPLY\n" },
        { path: P + "/two.txt", search: "NOPE", replace: "X" },
      ],
    }),
  );
  assert(/no match/.test(mBad), mBad);
  assert(
    before ===
      (await disk(join(root, P, "one.txt"))) +
      "|" +
      (await disk(join(root, P, "two.txt"))),
    "a bad entry must leave every file unchanged",
  );

  const mProt = await thrown(() =>
    patchFilesInBase(root, {
      files: [{ path: ".git/scope.txt", content: "x\n" }],
    }),
  );
  assert(/is blocked/.test(mProt), mProt);

  const mNew = await thrown(() =>
    patchFilesInBase(root, {
      files: [{ path: P + "/brandnew.txt", search: "x", replace: "y" }],
    }),
  );
  assert(/needs an existing file/.test(mNew), mNew);

  const mEmpty = await thrown(() => patchFilesInBase(root, { files: [] }));
  assert(/non-empty array/.test(mEmpty), mEmpty);

  const mEntry = await thrown(() =>
    patchFilesInBase(root, { files: [{ path: P + "/x.txt" }] }),
  );
  assert(/needs `content`/.test(mEntry), mEntry);

  const rt = await callFileTool(root, "patch_files", {
    files: [{ path: P + "/two.txt", content: "TWO2\n" }],
  });
  assert(rt.isError === false, JSON.stringify(rt));
  assert(textOf(rt).startsWith("patch_files: applied 1 file(s)"), textOf(rt));
  assert((await disk(join(root, P, "two.txt"))) === "TWO2\n", textOf(rt));

  console.log("PASS test18 — patch_files (mixed entries, atomic on failure, report, router)");
}

// ---------------------------------------------------------------------------
// 19. read_file line mode: start_line / end_line (1-based, inclusive)
//     alongside byte mode — byte results carry no line fields, start-after-end
//     → "no lines in range", out-of-range start clamps, >2MiB sets
//     `truncated`; all exercised through callFileTool --------------------
// ---------------------------------------------------------------------------
{
  const range = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n"; // 10 lines / 20 bytes
  await writeFile(join(root, "range.txt"), range);

  const r = await readFileInBase(root, "range.txt", undefined, undefined, 3, 7);
  assert(r.content === "c\nd\ne\nf\ng", r.content);
  assert(r.lineStart === 3 && r.lineEnd === 7 && r.totalLines === 10, "3..7");

  const rs = await readFileInBase(root, "range.txt", undefined, undefined, 3);
  assert(rs.content === "c\nd\ne\nf\ng\nh\ni\nj" && rs.lineEnd === 10, "start only");

  const re = await readFileInBase(root, "range.txt", undefined, undefined, undefined, 4);
  assert(re.content === "a\nb\nc\nd" && re.lineStart === 1, "end only");

  const rn = await readFileInBase(root, "range.txt", undefined, undefined, 8, 4);
  assert(rn.content === "" && rn.totalLines === 10, "start after end");

  const rc = await readFileInBase(root, "range.txt", undefined, undefined, 100);
  assert(rc.content === "j" && rc.lineStart === 10 && rc.lineEnd === 10, "clamp");

  const rb = await readFileInBase(root, "range.txt", 0, 5);
  assert(rb.content === "a\nb\nc" && rb.totalBytes === 20, rb.content);
  assert(
    rb.lineStart === undefined &&
    rb.lineEnd === undefined &&
    rb.totalLines === undefined,
    "byte mode has no line fields",
  );

  const rt = await callFileTool(root, "read_file", {
    path: "range.txt",
    start_line: 2,
    end_line: 3,
  });
  assert(rt.isError === false, JSON.stringify(rt));
  const t = textOf(rt);
  assert(/range\.txt: 10 lines \(20 bytes\) — returned lines 2-3/.test(t), t);
  assert(t.includes("b\nc"), t);

  const rtNo = await callFileTool(root, "read_file", {
    path: "range.txt",
    start_line: 8,
    end_line: 4,
  });
  assert(/— no lines in range/.test(textOf(rtNo)), textOf(rtNo));

  const big = Buffer.alloc(2100000).fill("a").toString("utf8");
  await writeFile(join(root, "bigrange.txt"), big);
  const rtBig = await callFileTool(root, "read_file", {
    path: "bigrange.txt",
    start_line: 1,
  });
  assert(/exceeds line-read cap/.test(textOf(rtBig)), textOf(rtBig));

  console.log("PASS test19 — read_file line ranges (router, clamp, no-lines, truncation)");
}

// ---------------------------------------------------------------------------
// 20. post-edit summaries: write_file / edit_file results carry added / removed
//     line counts + a small diff; the on-disk bytes are exactly the written
//     content (temp + rename — no truncation); router edit text -------------
// ---------------------------------------------------------------------------
{
  resetFileState();
  const w = await writeFileInBase(root, "diff.txt", "a\nb\nc\n");
  assert(
    w.created === true &&
      w.added === 0 &&
      w.removed === 0 &&
      w.diff === undefined,
    "new file: no diff",
  );

  const e = await editFileInBase(root, "diff.txt", "b", "B2\nB3", false);
  assert(e.matched === 1 && e.added === 2 && e.removed === 1, e.added + "/" + e.removed);
  assert(typeof e.diff === "string" && e.diff.includes("B2"), "edit diff missing B2");
  assert((await disk(join(root, "diff.txt"))) === "a\nB2\nB3\nc\n", "edit exact");

  const w2 = await writeFileInBase(root, "diff.txt", "a\nb\nc\n");
  assert(!w2.created && w2.added === 1 && w2.removed === 2, w2.added + "/" + w2.removed);
  assert(typeof w2.diff === "string", "rewrite has a diff");
  assert((await disk(join(root, "diff.txt"))) === "a\nb\nc\n", "rewrite exact");

  const rt = await callFileTool(root, "edit_file", {
    path: "diff.txt",
    search: "b",
    replace: "B",
  });
  assert(rt.isError === false, JSON.stringify(rt));
  assert(textOf(rt).includes("replaced 1 occurrence(s)"), textOf(rt));
  assert((await disk(join(root, "diff.txt"))) === "a\nB\nc\n", "router edit exact");

  console.log("PASS test20 — post-edit diffs (write_file, edit_file, exact content, router)");
}

await rm(root, { recursive: true, force: true });
await rm(outside, { recursive: true, force: true });
console.log("\nALL FILE STUB TESTS PASSED");
process.exit(0);
