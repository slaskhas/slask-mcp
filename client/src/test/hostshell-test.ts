// hostshell-test.ts — sandbox-off `run_shell`: confirmation gate, folder limits.
// Runs real /bin/sh commands inside throwaway temp dirs; no Docker needed.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { callHostShellTool, resolveFolders } from "../hostshell.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "hostshell-")));
const work = join(root, "work");
await mkdir(work);
await mkdir(join(root, "other"));

// Default designation is the launch directory.
assert.deepEqual(await resolveFolders(root, []), [root]);
assert.deepEqual(await resolveFolders(root, ["work"]), [work]);
await assert.rejects(resolveFolders(root, ["missing"]));

const folders = [work];
const textOf = (r: { content: unknown[] }): string => (r.content[0] as { text: string }).text;

// No confirmation channel → command is refused, nothing runs.
{
  const r = await callHostShellTool(folders, root, { command: "touch refused.txt" }, undefined);
  assert.equal(r.isError, true);
  assert.match(textOf(r), /command not run/);
  assert.equal(existsSync(join(work, "refused.txt")), false);
}

// User declines → command is refused, nothing runs.
{
  const asked: string[] = [];
  const r = await callHostShellTool(
    folders,
    root,
    { command: "touch declined.txt" },
    async (q) => (asked.push(q), false),
  );
  assert.equal(r.isError, true);
  assert.match(textOf(r), /declined/);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /touch declined\.txt/);
  assert.equal(existsSync(join(work, "declined.txt")), false);
}

// cwd outside the designated folders is rejected before asking.
{
  let asked = false;
  await assert.rejects(
    callHostShellTool(folders, root, { command: "true", cwd: "other" }, async () => {
      asked = true;
      return true;
    }),
    /outside the designated folders/,
  );
  assert.equal(asked, false);
}

// Approved command runs in the designated folder.
{
  const r = await callHostShellTool(folders, root, { command: "echo hi > ok.txt" }, async () => true);
  assert.equal(r.isError, false);
  assert.match(textOf(r), /exit code: 0/);
  assert.equal(existsSync(join(work, "ok.txt")), true);
}

// Approved command in a subfolder of a designated folder runs there.
{
  await mkdir(join(work, "sub"));
  const r = await callHostShellTool(folders, root, { command: "pwd", cwd: "work/sub" }, async () => true);
  assert.match(textOf(r), /work\/sub/);
}

// Non-zero exit is reported as an error result, not thrown.
{
  const r = await callHostShellTool(folders, root, { command: "exit 3" }, async () => true);
  assert.equal(r.isError, true);
  assert.match(textOf(r), /exit code: 3/);
}

console.log("hostshell-test: all assertions passed");
