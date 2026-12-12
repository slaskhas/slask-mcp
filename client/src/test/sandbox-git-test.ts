// sandbox-git-test.ts — git commands mount the repository root in the sandbox.
// Pure: no Docker daemon; checks the argv that would be run.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDockerArgs, findGitRoot, isGitCommand, sandboxConfigFromEnv } from "../sandbox.js";

// Detection: a `git` word at a command boundary, not inside other words.
for (const c of ["git log", "cd x && git status", "git -C . log | head", "ls; git diff", "(git log)"]) {
  assert.equal(isGitCommand(c), true, c);
}
for (const c of ["echo hi", "github-cli log", "cat digit.txt", "ls ./gitignore"]) {
  assert.equal(isGitCommand(c), false, c);
}

// Repo root: nearest ancestor with .git; no .git anywhere → the start dir.
const tmp = await realpath(await mkdtemp(join(tmpdir(), "sandbox-git-")));
const repo = join(tmp, "repo");
const sub = join(repo, "client", "src");
await mkdir(sub, { recursive: true });
await mkdir(join(repo, ".git"));
assert.equal(await findGitRoot(sub), repo);
assert.equal(await findGitRoot(repo), repo);
const bare = join(tmp, "nogit");
await mkdir(bare);
assert.equal(await findGitRoot(bare), bare);

// Argv: git mode mounts the root and maps the launch dir into it.
const config = sandboxConfigFromEnv({});
const argsFor = (over: Partial<Parameters<typeof buildDockerArgs>[0]>) =>
  buildDockerArgs({ baseDir: sub, command: "git log", config, containerName: "t", ...over });
const mountOf = (a: string[]) => a.find((x) => x.startsWith("type=bind,"));

{
  const a = argsFor({ mountDir: repo });
  assert.equal(mountOf(a), `type=bind,src=${repo},dst=/workspace`);
  assert.equal(a[a.indexOf("--workdir") + 1], "/workspace/client/src");
}
// Non-git default: mount is the launch dir, workdir is /workspace.
{
  const a = argsFor({ baseDir: sub });
  assert.equal(mountOf(a), `type=bind,src=${sub},dst=/workspace`);
  assert.equal(a[a.indexOf("--workdir") + 1], "/workspace");
}
// cwd still works inside the mounted root; absolute cwd is rejected.
{
  const a = argsFor({ mountDir: repo, cwd: "../.." });
  assert.equal(a[a.indexOf("--workdir") + 1], "/workspace");
  assert.throws(() => argsFor({ mountDir: repo, cwd: "/etc" }), /relative to the launch directory/);
  assert.throws(() => argsFor({ mountDir: repo, cwd: "../../.." }), /escapes/);
}

console.log("sandbox-git-test: all assertions passed");
