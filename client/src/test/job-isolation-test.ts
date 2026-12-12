// job-isolation-test.ts — a background-job child must not reach the workspace's
// session files and may only use the tools its job allows.
//
// Covers:
//   * jobToolAllowed table: shell/subagent/git-commit/ralph/schedule/job tools
//     never; write tools only with SLASK_JOB_WRITE=1; read tools and MCP tools pass.
//   * roleMayCall (the chokepoint for tool list and dispatch) follows the job
//     role when SLASK_JOB_ROLE=1, and is unchanged for the chat role.
//   * snapshot redirect: with SLASK_SNAPSHOT_FILE set, marks go to that file and
//     the workspace's .slask-state/coding.snapshot.json is not created.
//   * end-to-end through runOneShot with a scripted fake model: sentinel
//     .slask-state.json, .slask-state/coding.snapshot.json and
//     .slask-state/checkpoint.json are byte-identical after a write-enabled job
//     run; the write lands; a read-only job's write and shell calls are refused.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isJobChild, jobToolAllowed } from "../job-policy.js";
import { roleMayCall } from "../ralph.js";
import { markWrite } from "../snapshot.js";
import { runOneShot } from "../ui.js";

import type { OpenAI } from "openai";
import type { Registry } from "../types.js";

// ---- env helpers -----------------------------------------------------------
const ENV_KEYS = ["SLASK_JOB_ROLE", "SLASK_JOB_WRITE", "SLASK_SNAPSHOT_FILE", "SLASK_RALPH_DIR", "SLASK_USER_SKILLS_DIR"];
const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
function restoreEnv(): void {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

// ---- scripted model --------------------------------------------------------
function fakeModel(script: (n: number) => unknown): OpenAI {
  let n = 0;
  return {
    chat: {
      completions: {
        async create() {
          n++;
          return script(n);
        },
      },
    },
  } as unknown as OpenAI;
}

const toolCalls = (...calls: Array<[string, string, Record<string, unknown>]>) => ({
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        content: null,
        tool_calls: calls.map(([id, name, args]) => ({
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      },
    },
  ],
});
const answer = (text: string) => ({
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: text } }],
});

const emptyRegistry = { views: [], warnings: [], keyedViews: [], byKey: new Map() } as unknown as Registry;

const originalCwd = process.cwd();
process.env.SLASK_USER_SKILLS_DIR = "";
const workDir = join(tmpdir(), `job-isolation-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const outside = join(tmpdir(), `job-isolation-out-${Date.now()}-${Math.random().toString(36).slice(2)}`);

try {
  await mkdir(workDir, { recursive: true });
  await mkdir(outside, { recursive: true });
  process.chdir(workDir);

  // ---- Test 1: policy table ----------------------------------------------
  {
    const env = {} as NodeJS.ProcessEnv;
    const always = ["run_shell", "run_subagent", "git_commit", "ralph_start", "ralph_status", "schedule_add", "job_start"];
    for (const name of always) {
      assert(!jobToolAllowed(name, env), `${name} must be refused in any job`);
      assert(!jobToolAllowed(name, { SLASK_JOB_WRITE: "1" }), `${name} refused even with write`);
    }
    const writes = ["edit_file", "write_file", "patch_files", "download_file", "run_command", "run_skill_script"];
    for (const name of writes) {
      assert(!jobToolAllowed(name, env), `${name} refused without write`);
      assert(jobToolAllowed(name, { SLASK_JOB_WRITE: "1" }), `${name} allowed with write`);
    }
    for (const name of ["read_file", "grep_file", "search_code", "list_files", "git_status", "git_diff", "invoke_skill", "some_mcp_tool"]) {
      assert(jobToolAllowed(name, env), `${name} allowed read-only`);
    }
    assert(isJobChild({ SLASK_JOB_ROLE: "1" }) && !isJobChild({}), "isJobChild");
    console.log("PASS test1 — job tool policy table");
  }

  // ---- Test 2: roleMayCall follows the job role --------------------------
  {
    delete process.env.SLASK_RALPH_DIR;
    process.env.SLASK_JOB_ROLE = "1";
    delete process.env.SLASK_JOB_WRITE;
    assert(roleMayCall("read_file") === true, "job reads");
    assert(roleMayCall("run_shell") === false, "job has no shell");
    assert(roleMayCall("write_file") === false, "read-only job has no write");
    process.env.SLASK_JOB_WRITE = "1";
    assert(roleMayCall("write_file") === true, "write job writes");
    delete process.env.SLASK_JOB_ROLE;
    delete process.env.SLASK_JOB_WRITE;
    assert(roleMayCall("run_shell") === true, "chat role keeps the shell");
    console.log("PASS test2 — roleMayCall honours the job role; chat unchanged");
  }

  // ---- Test 3: snapshot redirect -----------------------------------------
  {
    const redirect = join(outside, "job-snapshot.json");
    process.env.SLASK_SNAPSHOT_FILE = redirect;
    await markWrite(workDir, join(workDir, "new.txt"), false, 0, 0);
    delete process.env.SLASK_SNAPSHOT_FILE;
    const written = JSON.parse(await readFile(redirect, "utf8")) as { entries: Record<string, unknown> };
    assert(Object.keys(written.entries).some((k) => k.endsWith("new.txt")), "mark recorded in redirected file");
    assert(!(await exists(join(workDir, ".slask-state", "coding.snapshot.json"))), "workspace snapshot not created");
    console.log("PASS test3 — snapshot writes go to SLASK_SNAPSHOT_FILE");
  }

  // ---- Test 4: end-to-end job runs ---------------------------------------
  const sentinels: Array<[string, string]> = [
    [".slask-state.json", "SENTINEL-STATE"],
    [join(".slask-state", "coding.snapshot.json"), "SENTINEL-SNAPSHOT"],
    [join(".slask-state", "checkpoint.json"), "SENTINEL-CHECKPOINT"],
  ];
  await mkdir(join(workDir, ".slask-state"), { recursive: true });
  for (const [rel, text] of sentinels) await writeFile(join(workDir, rel), text, "utf8");

  async function checkSentinels(label: string): Promise<void> {
    for (const [rel, text] of sentinels) {
      const now = await readFile(join(workDir, rel), "utf8");
      assert(now === text, `${label}: ${rel} was modified (${now.slice(0, 60)})`);
    }
  }

  {
    // Write-enabled job: the file lands, and the session files stay untouched.
    process.env.SLASK_JOB_ROLE = "1";
    process.env.SLASK_JOB_WRITE = "1";
    process.env.SLASK_SNAPSHOT_FILE = join(outside, "write-job-snapshot.json");
    const code = await runOneShot({
      registry: emptyRegistry,
      model: "test-model",
      base: null,
      prompt: "write a file",
      openai: fakeModel((n) => {
        if (n === 1) return toolCalls(["c1", "write_file", { path: "out.txt", content: "from job" }]);
        if (n === 2) return answer("written");
        throw new Error(`unexpected round ${n}`);
      }),
      quiet: true,
      answerOnly: true,
    });
    assert(code === 0, `write job exit code ${code}`);
    assert((await readFile(join(workDir, "out.txt"), "utf8")) === "from job", "job write landed");
    await checkSentinels("write job");
    const jobSnap = JSON.parse(await readFile(join(outside, "write-job-snapshot.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    assert(Object.keys(jobSnap.entries).some((k) => k.endsWith("out.txt")), "job undo record holds out.txt");
    console.log("PASS test4 — write-enabled job writes; session files untouched");
  }

  {
    // Read-only job: write_file and run_shell are refused, nothing is created.
    process.env.SLASK_JOB_WRITE = "0";
    process.env.SLASK_SNAPSHOT_FILE = join(outside, "read-job-snapshot.json");
    const code = await runOneShot({
      registry: emptyRegistry,
      model: "test-model",
      base: null,
      prompt: "try to write",
      openai: fakeModel((n) => {
        if (n === 1) {
          return toolCalls(
            ["c1", "write_file", { path: "blocked.txt", content: "nope" }],
            ["c2", "run_shell", { command: "echo nope > blocked2.txt" }],
          );
        }
        if (n === 2) return answer("could not write");
        throw new Error(`unexpected round ${n}`);
      }),
      quiet: true,
      answerOnly: true,
    });
    assert(code === 0, `read-only job exit code ${code}`);
    assert(!(await exists(join(workDir, "blocked.txt"))), "read-only job wrote nothing (write_file)");
    assert(!(await exists(join(workDir, "blocked2.txt"))), "read-only job wrote nothing (run_shell)");
    await checkSentinels("read-only job");
    console.log("PASS test5 — read-only job refused write and shell; session files untouched");
  }

  console.log("\nALL JOB-ISOLATION TESTS PASSED");
} finally {
  restoreEnv();
  process.chdir(originalCwd);
  await rm(workDir, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}
