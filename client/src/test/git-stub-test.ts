// git-stub-test.ts — subtask 6: git-aware review and commit UX.
//
// No MCP server or model needed. A throwaway git repo in a temp dir is driven
// with the real git binary (via `defaultExec`) plus the client's git tools
// (`callGitTool`, `gitStatusText`, `gitDiffText`). The file tools
// (`callFileTool`) are used to make the *client-changed* set, which is what
// `git_commit` stages. Pre-existing dirty/untracked files (touched only via
// the filesystem, never the file tools) must stay untouched by `git_commit`.
//
// Covers the subtask acceptance criteria:
//   (a) git_status / git_diff reflect working-tree state;
//   (b) git_commit without an explicit "commit" in the turn is refused;
//   (c) git_commit stages ONLY the client-changed files;
//   (d) the commit message carries the example-skill attribution footer;
//   (e) a second commit on an already-clean client tree → "nothing to commit".
import assert from "node:assert/strict";
import {
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CallToolResult } from "../types.js";
import {
  callFileTool,
} from "../files.js";
import {
  callGitTool,
  gitStatusText,
  gitDiffText,
} from "../git.js";
import { defaultExec } from "../ralph.js";

const textOf = (r: CallToolResult): string => {
  const first = r.content[0];
  assert(first.type === "text", JSON.stringify(first));
  return first.text;
};

// assert.throws only catches synchronous throws; capture rejections **and**
// sync throws by awaiting inside a try/catch.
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

const runGit = async (cmd: string, base: string): Promise<string> => {
  const r = await defaultExec(cmd, base, 60_000);
  const out = (r.output ?? "").replace(/\r/g, "");
  if (r.code !== 0) {
    console.log(`  git failed (code ${r.code}): ${cmd}` + (out ? " -> " + out : ""));
    throw new Error("git command failed: " + cmd);
  }
  return out;
};

const porcelain = async (base: string): Promise<string[]> => {
  const r = await defaultExec("git status --porcelain", base, 60_000);
  const out = (r.output ?? "").replace(/\r/g, "");
  return out
    .split("\n")
    .map((l) => l.slice(2).trim())
    .filter(Boolean);
};

// ---------------------------------------------------------------------------
// one throwaway repo, driven end-to-end (all sections share it, so the
// in-memory snapshot store only ever knows this repo's files)
// ---------------------------------------------------------------------------
const base = join(
  tmpdir(),
  `git-stub-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
await mkdir(base, { recursive: true });
await runGit("git init -q", base);
await runGit("git config user.name \"Test User\" && git config user.email \"test@example.com\"", base);

// committed at init: a tracked file the client will edit (existing.ts)
await writeFile(join(base, "README.md"), "# repo\n", "utf8");
await writeFile(join(base, "existing.ts"), "const a = 1;\nexport { a };\n", "utf8");
await runGit("git add README.md existing.ts && git commit -q -m \"init\"", base);

// pre-existing **dirty** file: committed, then modified via the filesystem
// (NOT the file tools), so it is dirty but *not* in the client snapshot.
await writeFile(join(base, "user-work.txt"), "user's pre-existing work\n", "utf8");
await runGit("git add user-work.txt && git commit -q -m \"user work\"", base);
await writeFile(join(base, "user-work.txt"), "user edited this after the session\n", "utf8");

// pre-existing **untracked** file: created via the filesystem, never added.
await writeFile(join(base, "loose.txt"), "untracked pre-existing\n", "utf8");

// second throwaway repo — only to exercise the "message already carries the
// footer → don't double it" path; must have a client-changed file to commit.
const base2 = join(
  tmpdir(),
  `git-stub-foot-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
await mkdir(base2, { recursive: true });
await runGit("git init -q", base2);
await runGit("git config user.name \"T\" && git config user.email \"t@e\"", base2);
await writeFile(join(base2, "f.txt"), "x\n", "utf8");
await runGit("git add f.txt && git commit -q -m \"init\"", base2);
await callFileTool(base2, "write_file", { path: "g.txt", content: "y\n" });

// ---------------------------------------------------------------------------
// (a) git_status / git_diff reflect the working tree (pre-existing state)
// ---------------------------------------------------------------------------
{
  const status = await gitStatusText(base);
  assert(status.includes("user-work.txt"), "git_status missing user-work.txt: " + status);
  assert(status.includes("loose.txt"), "git_status missing loose.txt: " + status);
  assert(status.includes("existing.ts") === false, "existing.ts should be clean yet: " + status);
  console.log("PASS test1 — git_status reflects pre-existing dirty/untracked state");

  const diff = await gitDiffText(base);
  // user-work.txt is the only tracked-and-modified file, so it must be in the diff.
  assert(diff.length > 0, "git_diff should not be empty");
  assert(diff.includes("user-work.txt"), "git_diff should show user-work.txt: " + diff);
  console.log("PASS test2 — git_diff reflects pre-existing dirty file");
}

// ---------------------------------------------------------------------------
// client changes: new file via write_file, existing file via edit_file
// ---------------------------------------------------------------------------
const wRes = await callFileTool(base, "write_file", {
  path: "app.ts",
  content: "export const app = 1;\n",
});
assert(textOf(wRes).length > 0, "write_file app.ts should return text");

const eRes = await callFileTool(base, "edit_file", {
  path: "existing.ts",
  search: "const a = 1;",
  replace: "const a = 2;",
});
assert(textOf(eRes).length > 0, "edit_file existing.ts should return text");

assert(await readFile(join(base, "app.ts"), "utf8") === "export const app = 1;\n", "app.ts not written");
assert((await readFile(join(base, "existing.ts"), "utf8")).includes("const a = 2;"), "existing.ts not edited");

// ---------------------------------------------------------------------------
// (a) git_status / git_diff now reflect the client changes too
// ---------------------------------------------------------------------------
{
  const status = await gitStatusText(base);
  assert(status.includes("app.ts"), "git_status missing client file app.ts: " + status);
  assert(status.includes("existing.ts"), "git_status missing edited existing.ts: " + status);
  assert(status.includes("user-work.txt"), "git_status lost user-work.txt: " + status);
  assert(status.includes("loose.txt"), "git_status missing loose.txt: " + status);
  console.log("PASS test3 — git_status reflects client changes + pre-existing state");

  const diff = await gitDiffText(base);
  assert(diff.includes("existing.ts"), "git_diff should include edited existing.ts: " + diff);
  console.log("PASS test4 — git_diff reflects the client-edited file");
}

// ---------------------------------------------------------------------------
// (b) git_commit is refused when the turn didn't ask for a commit
// ---------------------------------------------------------------------------
{
  const m = await thrown(() => callGitTool(base, "git_commit", { message: "client: wire git-aware commit" }, "please add a new feature to app.ts"));
  assert(/explicitly asks for a commit/.test(m), "expected commit-request refusal, got: " + m);
  console.log("PASS test5 — git_commit refused without an explicit commit request");

  // unknown tool name also throws model-actionably
  const mu = await thrown(() => callGitTool(base, "git_blast", {}, "commit"));
  assert(/unknown git tool/.test(mu), "expected unknown-tool error, got: " + mu);
  console.log("PASS test6 — unknown git tool is model-actionable");
}

// ---------------------------------------------------------------------------
// (c) git_commit with a commit request stages ONLY the client-changed files;
//     pre-existing dirty/untracked files are left alone
// ---------------------------------------------------------------------------
{
  const commitMsg = "client: wire git-aware commit path";
  const res = await callGitTool(base, "git_commit", { message: commitMsg }, "commit the changes");
  assert(textOf(res) === "committed", "git_commit should say committed, got: " + textOf(res));

  const after = await porcelain(base);
  assert(after.includes("user-work.txt"), "pre-existing dirty file should still be dirty: " + after.join("\n"));
  assert(after.includes("loose.txt"), "pre-existing untracked file should still be untracked: " + after.join("\n"));
  assert(!after.includes("app.ts"), "client file app.ts should be clean after commit: " + after.join("\n"));
  assert(!after.includes("existing.ts"), "client file existing.ts should be clean after commit: " + after.join("\n"));

  // confirm the last commit touched exactly the client-changed files, not the
  // pre-existing dirty user-work.txt (tracked, but never staged/committed)
  const commitFiles = (await defaultExec("git log -1 --name-only", base, 60_000)).output.replace(/\r/g, "").split("\n").filter(Boolean);
  assert(commitFiles.includes("app.ts"), "app.ts should be in the commit: " + commitFiles.join(", "));
  assert(commitFiles.includes("existing.ts"), "existing.ts should be in the commit: " + commitFiles.join(", "));
  assert(!commitFiles.includes("user-work.txt"), "user-work.txt must NOT be in the commit: " + commitFiles.join(", "));

  // the client snapshot file itself must stay untracked, not committed; git
  // may report the all-untracked state dir as ".slask-state/" rather than the
  // individual file, so match the dir prefix.
  assert(after.some((l) => l.includes(".slask-state")), "snapshot file should remain untracked (client state): " + after.join("\n"));
  // git ls-files exits 0 even with no match, so prove emptiness via output
  const snapList = (await defaultExec("git ls-files -- .slask-state/coding.snapshot.json", base, 60_000)).output.replace(/\r/g, "").trim();
  assert(snapList === "", "snapshot file must not be tracked: " + snapList);
  console.log("PASS test7 — git_commit stages only client-changed files, pre-existing work untouched");
}

// ---------------------------------------------------------------------------
// (d) the committed message carries the example-skill attribution footer
// ---------------------------------------------------------------------------
{
  const log = await defaultExec("git log -1 --pretty=%B", base, 60_000);
  assert(log.code === 0, "git log failed");
  const msg = (log.output ?? "").replace(/\r/g, "").trim();
  assert(msg.includes("client: wire git-aware commit path"), "commit subject missing: " + msg);
  assert(
    msg.includes("Co-Authored-By: Claude Code <noreply@anthropic.com>"),
    "attribution footer missing from commit message: " + msg,
  );
  console.log("PASS test8 — commit message carries the attribution footer");

  // base2 (module scope) already carries a client-changed file (g.txt), so
  // a commit that already ends with the footer must not double it.
  const footer = "Co-Authored-By: Claude Code <noreply@anthropic.com>";
  const res = await callGitTool(
    base2,
    "git_commit",
    { message: "docs: note\n\n" + footer },
    "commit please",
  );
  const count = (await defaultExec("git log -1 --pretty=%B", base2, 60_000))
    .output.replace(/\r/g, "")
    .split("Co-Authored-By: Claude Code").length - 1;
  assert(count === 1, "attribution appended once per commit, got " + count);
  console.log("PASS test9 — a message already carrying the footer is not double-footed");
}

// ---------------------------------------------------------------------------
// (e) committing again on an already-clean client tree → "nothing to commit"
// ---------------------------------------------------------------------------
{
  const res = await callGitTool(base, "git_commit", { message: "client: more work" }, "commit again");
  assert(textOf(res).includes("nothing to commit"), "second commit should be a no-op: " + textOf(res));
  console.log("PASS test10 — re-commit on a clean client tree reports nothing to commit");

  // the pre-existing dirty file is still uncommitted after both commits
  const after = await porcelain(base);
  assert(after.includes("user-work.txt"), "user-work.txt should still be uncommitted: " + after.join("\n"));
  assert(after.includes("loose.txt"), "loose.txt should still be untracked: " + after.join("\n"));
  console.log("PASS test11 — pre-existing work survives the whole commit flow");
}

// ---------------------------------------------------------------------------
// (f) non-repo: git_status / git_diff degrade to a plain message
// ---------------------------------------------------------------------------
{
  const bare = join(tmpdir(), `git-stub-bare-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(bare, { recursive: true });
  assert((await gitStatusText(bare)).includes("not a git repo"), "git_status should report non-repo");
  // git diff in a non-repo fails inside gitDiffText → "git diff failed: …"
  const d = await gitDiffText(bare);
  assert(/git diff failed/.test(d), "git_diff on a non-repo should degrade gracefully: " + d);
  console.log("PASS test12 — git tools degrade on a non-repo dir");
}

// teardown
await rm(base, { recursive: true, force: true }).catch(() => {});
await rm(base2, { recursive: true, force: true }).catch(() => {});

console.log("git-stub-test OK");
