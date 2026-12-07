// context-test.ts — unit tests for the context budget resolver + the planning
// (decomposition) contract. Fully network-free; env vars are saved and restored
// so a test's overrides never leak between tests or into the process.
//
// Covers:
//   * resolveContextBudget — the positive env override wins; the declared
//     contextWindow (or MAX_CONTEXT_TOKENS, or a default) drives contextChars;
//     an invalid/absent window falls through instead of yielding a non-positive
//     budget; the per-result cap defaults and overrides.
//   * planningSystemBlock() — mentions the plan file, Goal, Subtasks, Next
//     steps, resume/reorient, and the /ralph + prd escape hatch.
//   * readPlanFile() — returns the contents when present, null (no throw) when
//     absent, and PLAN_FILE points at .slask-state/plan.md.

import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  PLAN_FILE,
  planningSystemBlock,
  readPlanFile,
  resolveContextBudget,
} from "../context.js";

// Every env variable the budget resolver reads; tests flip them and restore them.
const ENV_NAMES = [
  "SLASK_CONTEXT_CHARS",
  "SLASK_MAX_TOOL_RESULT_CHARS",
  "MAX_CONTEXT_TOKENS",
] as const;

type EnvName = (typeof ENV_NAMES)[number];

function envSave(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const n of ENV_NAMES) snap[n] = process.env[n];
  return snap;
}

function envSet(vars: Partial<Record<EnvName, string | undefined>>): void {
  for (const n of ENV_NAMES) {
    const v = vars[n];
    if (v === undefined) delete process.env[n];
    else process.env[n as keyof typeof process.env] = v;
  }
}

function envRestore(snap: Record<string, string | undefined>): void {
  for (const n of ENV_NAMES) {
    const v = snap[n];
    if (v === undefined) delete process.env[n];
    else process.env[n as keyof typeof process.env] = v;
  }
}

const originalEnv = envSave();

try {
  // ---- Test 1: SLASK_CONTEXT_CHARS override wins, result cap still default ----
  {
    envSet({ SLASK_CONTEXT_CHARS: "1234" });
    const b = resolveContextBudget({});
    assert(b.contextChars === 1234, `env ctx chars: ${b.contextChars}`);
    assert(b.maxResultChars === 16384, `default result chars: ${b.maxResultChars}`);
  }

  // ---- Test 2: declared contextWindow drives contextChars (0.5 * 3) ----
  {
    envSet({}); // clear all overrides
    const b = resolveContextBudget({ contextWindow: 32000 });
    assert(
      b.contextChars === Math.floor(32000 * 0.5 * 3),
      `window-derived: ${b.contextChars}`
    ); // = 48000
  }

  // ---- Test 3: MAX_CONTEXT_TOKENS fallback when no window is declared --------
  {
    envSet({ MAX_CONTEXT_TOKENS: "24000" });
    const b = resolveContextBudget({ contextWindow: undefined });
    assert(
      b.contextChars === Math.floor(24000 * 0.5 * 3),
      `max-context-tokens: ${b.contextChars}`
    ); // = 36000
  }

  // ---- Test 4: all-absent -> DEFAULT_CONTEXT_WINDOW + default result cap ------
  {
    envSet({});
    const b = resolveContextBudget({});
    assert(
      b.contextChars === Math.floor(32768 * 0.5 * 3),
      `default window: ${b.contextChars}`
    ); // = 49152
    assert(b.maxResultChars === 16384, `default result chars: ${b.maxResultChars}`);
  }

  // ---- Test 5: SLASK_MAX_TOOL_RESULT_CHARS override --------------------------
  {
    envSet({ SLASK_MAX_TOOL_RESULT_CHARS: "4096" });
    const b = resolveContextBudget({});
    assert(b.maxResultChars === 4096, `result override: ${b.maxResultChars}`);
  }

  // ---- Test 6: an invalid declared window falls through (no negatives) --------
  {
    envSet({});
    const fallback = Math.floor(32768 * 0.5 * 3);
    for (const bad of [-100, 0, Number.NaN, Number.POSITIVE_INFINITY] as number[]) {
      const b = resolveContextBudget({ contextWindow: bad });
      assert(b.contextChars === fallback, `bad window ${bad}: ${b.contextChars}`);
    }
    // A positive env override still wins even when the window is bad.
    envSet({ SLASK_CONTEXT_CHARS: "500" });
    assert(resolveContextBudget({ contextWindow: -1 }).contextChars === 500);
  }

  // ---- Test 7: PLAN_FILE + planningSystemBlock content ------------------------
  {
    assert(PLAN_FILE === ".slask-state/plan.md", `plan file: ${PLAN_FILE}`);
    const block = planningSystemBlock();
    assert(block.includes(PLAN_FILE), "block must mention the plan file");
    assert(/Goal/i.test(block), "block must mention Goal");
    assert(/Subtasks/i.test(block), "block must mention Subtasks");
    assert(/Next steps/i.test(block), "block must mention Next steps");
    assert(/resume|pruned/i.test(block), "block must mention resume/reorientation");
    assert(/ralph/i.test(block), "block must mention the /ralph escape hatch");
    assert(/prd/i.test(block), "block must mention the prd skill for a spec");
  }

  // ---- Test 8: readPlanFile reads it back; absent -> null (no throw) ---------
  {
    const dir = join(
      tmpdir(),
      `slask-context-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    try {
      await mkdir(join(dir, ".slask-state"), { recursive: true });
      const text = "# Plan\n\n**Goal**: be tested.\n\n**Subtasks**: 1. read me.\n\n**Next steps**: read me now.\n";
      await writeFile(join(dir, PLAN_FILE), text, "utf8");
      assert(await readPlanFile(dir) === text, `readPlanFile present: ${JSON.stringify((await readPlanFile(dir)) ?? "")}`);
      assert(await readPlanFile(join(dir, "nope")) === null, "readPlanFile absent -> null");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  console.log("\nALL CONTEXT TESTS PASSED");
} finally {
  envRestore(originalEnv);
}
process.exit(0);
