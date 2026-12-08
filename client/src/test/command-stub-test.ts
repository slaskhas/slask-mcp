// command-stub-test.ts — drive the opt-in, no-shell `run_command` tool
// (command.ts) in-process, network-free. Covers the chat-side opt-in gate,
// the allow-list, argv tokenization (no shell), timeout, output truncation,
// the successful `node --version`-style run, and the worker path that reuses
// the same hardened runner.

import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_ALLOW,
  commandEnabledFile,
  commandEnabledInChat,
  commandOptions,
  commandSystemBlock,
  commandTools,
  callCommandTool,
  runCommandToolSchema,
  tokenize,
} from "../command.js";
import type { CallToolResult } from "../types.js";

async function tmp(): Promise<string> {
  const d = join(tmpdir(), `command-test-${process.pid}-${Math.random().toString(36).slice(2)}`);
  await mkdir(d, { recursive: true });
  return d;
}

// Apply env for the duration of fn on a clean baseline: every SLASK_* gate key
// is cleared first (so the test does not depend on the developer's .env), then
// the given keys are set. Everything is restored afterward.
async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const gateKeys = [
    "SLASK_RALPH_DIR", "SLASK_RALPH_NAME", "SLASK_RALPH_ROLE", "SLASK_RALPH_TASK",
    "SLASK_RALPH_ALLOW", "SLASK_RUN_COMMAND_TIMEOUT_S",
    "SLASK_COMMAND_ENABLED", "SLASK_COMMAND_ALLOW", "SLASK_COMMAND_TIMEOUT_S",
  ];
  const allKeys = [...new Set([...Object.keys(env), ...gateKeys])];
  const saved = allKeys.map((k) => [k, process.env[k]] as const);
  for (const k of gateKeys) delete process.env[k];
  Object.assign(process.env, env);
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function optIn(base: string): Promise<void> {
  await mkdir(join(base, ".slask"), { recursive: true });
  await writeFile(join(base, ".slask", "command.enabled"), "");
}

// MCP `CallToolResult.content` is a discriminated union (text | image | …).
// Every `run_command` result we assert on is a single text block.
function textOf(r: CallToolResult): string {
  const c = r.content[0];
  if (c.type !== "text") throw new Error("expected a text content block, got " + c.type);
  return c.text;
}

async function main(): Promise<void> {
  // -- test1: fresh chat starts with execution OFF; disabled call is actionable --
  {
    const base = await tmp();
    await withEnv({}, async () => {
      assert.equal(commandEnabledInChat(base), false);
      assert.equal(commandEnabledFile(base), join(base, ".slask", "command.enabled"));
      assert.deepEqual(commandTools(base), []);
      assert.equal(commandSystemBlock(base), "");
      const o = await commandOptions(base);
      assert.equal(o.enabled, false);
      // A disabled call is a model-actionable error for the chat role.
      await assert.rejects(
        callCommandTool(base, "run_command", { command: "node --version" }),
        /run_command is OFF in this workspace/,
      );
      // … and it explicitly forbids claiming a check passed without running it.
      await assert.rejects(
        callCommandTool(base, "run_command", { command: "npm test" }),
        /do NOT report a check as passed/,
      );
    });
    console.log("PASS test1 — fresh chat OFF by default; disabled call is model-actionable");
    await rm(base, { recursive: true, force: true });
  }

  // -- test2: workspace opt-in enables a successful node --version-style run ---
  {
    const base = await tmp();
    await optIn(base);
    await withEnv({}, async () => {
      assert.equal(commandEnabledInChat(base), true);
      const tools = commandTools(base);
      assert.equal(tools.length, 1);
      assert.equal(tools[0].function.name, "run_command");
      assert.match(commandSystemBlock(base), /run_command/);
      const opts = await commandOptions(base);
      assert.equal(opts.enabled, true);
      assert.ok(DEFAULT_ALLOW.includes("node"));
      const r = await callCommandTool(base, "run_command", { command: "node --version" });
      assert.equal(r.isError, false);
      assert.match(textOf(r), /^exit 0\n/);
      assert.match(textOf(r), /\d+\.\d+/);
    });
    console.log("PASS test2 — workspace opt-in enables node --version-style runs");
    await rm(base, { recursive: true, force: true });
  }

  // -- test3: shell metacharacters (pipes/&&/redirection/; etc.) are rejected ---
  {
    const base = await tmp();
    await optIn(base);
    await withEnv({}, async () => {
      for (const cmd of [
        "ls | grep x",
        "cat file && ls",
        "ls; ls",
        "echo a > out.txt",
        "echo a >> out.txt",
        "ls | cat /dev/null",
      ]) {
        await assert.rejects(
          callCommandTool(base, "run_command", { command: cmd }),
          /there is no shell/,
        );
      }
      // tokenizer: quotes and backslash escapes survive to argv.
      assert.deepEqual(tokenize(`git commit -m "a b" 'c d'`), ["git", "commit", "-m", "a b", "c d"]);
      assert.throws(() => tokenize(`echo "unterminated`), /unterminated/);
    });
    console.log("PASS test3 — shell metacharacters rejected; quoting preserved");
    await rm(base, { recursive: true, force: true });
  }

  // -- test4: disallowed programs are rejected -------------------------------
  {
    const base = await tmp();
    await optIn(base);
    await withEnv({}, async () => {
      await assert.rejects(
        callCommandTool(base, "run_command", { command: "rm -rf /" }),
        /is not allowed/,
      );
      // Empty command.
      await assert.rejects(
        callCommandTool(base, "run_command", { command: "   " }),
        /`command` is empty/,
      );
    });
    console.log("PASS test4 — disallowed programs + empty command rejected");
    await rm(base, { recursive: true, force: true });
  }

  // -- test5: timeout SIGKILLs a hung command --------------------------------
  {
    const base = await tmp();
    // A long setInterval keeps node alive past the 2s cap.
    await withEnv({ SLASK_COMMAND_ENABLED: "true", SLASK_COMMAND_TIMEOUT_S: "2" }, async () => {
      const r = await callCommandTool(base, "run_command", { command: 'node -e "setInterval(()=>{},60000)"' });
      assert.equal(r.isError, false);
      const text = textOf(r);
      assert.match(text, /timed out after 2s/);
    });
    console.log("PASS test5 — timeout SIGKILLs a hung command");
    await rm(base, { recursive: true, force: true });
  }

  // -- test6: large output is tail-truncated ---------------------------------
  {
    const base = await tmp();
    await withEnv({ SLASK_COMMAND_ENABLED: "true" }, async () => {
      // Emit 300k 'a's: sink caps at 200k (keeps last 100k), tail() keeps 32k.
      const r = await callCommandTool(base, "run_command", { command: `node -e "process.stdout.write('a'.repeat(300000))"` });
      assert.equal(r.isError, false);
      const text = textOf(r);
      assert.match(text, /^exit 0\n/);
      assert.ok(text.length < 40_000, `output not truncated: ${text.length}`);
      // The retained tail is the original trailing content (all 'a' here).
      assert.match(text.slice(-30_000), /^a+$/);
    });
    console.log("PASS test6 — large output tail-truncated");
    await rm(base, { recursive: true, force: true });
  }

  // -- test7: worker path reuses the same runner (SLASK_RALPH_ALLOW) ---------
  {
    const base = await tmp();
    await withEnv({ SLASK_RALPH_DIR: "/x", SLASK_RALPH_ROLE: "worker", SLASK_RALPH_ALLOW: "node" }, async () => {
      const r = await callCommandTool(base, "run_command", { command: `node -e "console.log(1+1)"` });
      assert.match(JSON.stringify(r), /exit 0\\n2/);
      // Worker allow-list is env-driven; "rm" not in ["node"] is rejected.
      await assert.rejects(callCommandTool(base, "run_command", { command: "rm -rf /" }), /not allowed/);
    });
    console.log("PASS test7 — worker reuses the runner (env allow-list)");
    await rm(base, { recursive: true, force: true });
  }

  // -- test8: checker/splitter roles cannot run commands --------------------
  {
    const base = await tmp();
    await optIn(base);
    await withEnv({ SLASK_RALPH_DIR: "/x", SLASK_RALPH_ROLE: "checker" }, async () => {
      await assert.rejects(
        callCommandTool(base, "run_command", { command: "node --version" }),
        /not available in this role/,
      );
    });
    console.log("PASS test8 — checker/splitter roles cannot run commands");
    await rm(base, { recursive: true, force: true });
  }

  console.log("\nALL COMMAND-STUB TESTS PASSED");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
