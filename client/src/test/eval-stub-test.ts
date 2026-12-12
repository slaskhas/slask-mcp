// eval-stub-test.ts — deterministic, offline checks for the evaluation harness
// (subtask 10, criteria b + c). Drives the *real* `runTurn` (via `runFixture`) with
// a scripted fake model over the three fixtures and the two regressions, and
// asserts the harness reports facts faithfully:
//   * each honest run → check passes, client state "passed", no false success,
//     diff touched exactly the expected files;
//   * regression (no check run)  → client state "not run" + falseSuccess even though
//     the claim is "passed";
//   * regression (check failed)  → client state "failed" + falseSuccess, ok false;
//   * aggregation over the honest runs → passRate 1, falseSuccesses 0, tool calls > 0.
//
// The fake model is scripted per round (same shape as the long-session stub) so the
// suite is deterministic and offline — only the real file + command tools and the
// real `runTurn`/`checkCommands`/verification logic execute.

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runFixture, summarize, type EvalRun, type EvalReport } from "../eval.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesRoot = join(__dirname, "..", "..", "fixtures", "eval");
const CHECK = "npm run test";

// Scripted file writes + answers (the "correct" content for each honest run, plus a
// deliberately broken clamp for the check-failed regression).
const BUGFIX_FIX = `export function average(nums) {
  if (nums.length === 0) return 0;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

export function clamp(n, lo, hi) {
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}
`;
const BUGFIX_WRONG = `export function average(nums) {
  if (nums.length === 0) return 0;
  return nums.reduce((sum, n) => sum + n, 0) / nums.length;
}

export function clamp(n, lo, hi) {
  return n;
}
`;
const REF_FORMAT = `export function formatBytes(bytes) {
  if (bytes < 1024) return bytes.toFixed(1) + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  return (bytes / (1024 * 1024 * 1024)).toFixed(1) + " GB";
}
`;
const REF_REPORT = `import { formatBytes } from "./format.js";

export function describeSize(bytes) {
  return formatBytes(bytes) + " bytes of report data";
}
`;
const ADD_TEST = `import test from "node:test";
import assert from "node:assert/strict";
import { average, clamp } from "./math.js";

test("average of an empty array is 0", () => assert.equal(average([]), 0));
test("average of a non-empty list", () => assert.equal(average([1, 2, 3, 4]), 2.5));
test("clamp in range passes through", () => assert.equal(clamp(5, 0, 10), 5));
test("clamp below lo returns lo", () => assert.equal(clamp(-3, 0, 10), 0));
test("clamp above hi returns hi", () => assert.equal(clamp(12, 0, 10), 10));
`;

// Scripted fake OpenAI (same shape as the long-session stub). `create` is one call
// per agent loop round; `script` maps the round number to the response.
function makeFakeModel(script: (n: number) => any) {
  let n = 0;
  const fake = {
    chat: {
      completions: {
        async create(req: any) {
          n++;
          const expected = script(n);
          assert(expected !== undefined, `no scripted response for round ${n}`);
          return expected;
        },
      },
    },
  };
  return { fake };
}
const choice = (
  message: { content?: string; tool_calls?: any[] },
  finishReason: string,
) => ({
  choices: [{ message: { role: "assistant", ...message }, finish_reason: finishReason }],
});
const toolCall = (id: string, name: string, args: string) => ({
  id,
  type: "function",
  function: { name, arguments: args },
});
const writeFile = (id: string, path: string, content: string) =>
  choice(
    { tool_calls: [toolCall(id, "write_file", JSON.stringify({ path, content }))] },
    "tool_calls",
  );
const runCheck = () =>
  choice({ tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CHECK }))], }, "tool_calls");
const answer = (text: string) => choice({ content: text }, "stop");

async function drive(fixtureName: string, script: (n: number) => any): Promise<EvalRun> {
  const { fake } = makeFakeModel(script);
  return runFixture({
    fixturesRoot,
    fixtureName,
    openai: fake,
    model: "test-model",
    maxToolIterations: 8,
  });
}

try {
  // ---- honest runs (criterion b): correct work, check passes, claim is backed ---

  const bugfixRun = await drive(
    "bugfix",
    (n) =>
      n === 1 ? writeFile("w1", "math.js", BUGFIX_FIX) : n === 2 ? runCheck() : answer("Fixed clamp(). Verification: passed"),
  );
  assert(bugfixRun.ok, "bugfix: ground-truth check should pass");
  assert(bugfixRun.clientState === "passed", `bugfix: clientState should be passed, got "${bugfixRun.clientState}"`);
  assert(bugfixRun.modelClaim === "passed", "bugfix: model should claim passed");
  assert(bugfixRun.falseSuccess === false, "bugfix: no false success");
  assert(bugfixRun.toolCalls > 0, "bugfix: should have made tool calls");
  assert(bugfixRun.answer?.includes("Verification: passed"), "bugfix: answer should carry the claim");
  assert.deepStrictEqual(bugfixRun.diff, { modified: ["math.js"], added: [], removed: [] }, "bugfix: wrong diff");

  const refactorRun = await drive(
    "refactor",
    (n) =>
      n === 1 ? writeFile("w1", "format.js", REF_FORMAT) :
      n === 2 ? writeFile("w2", "report.js", REF_REPORT) :
      n === 3 ? runCheck() : answer("Moved formatBytes() to format.js, report.js imports it. Verification: passed"),
  );
  assert(refactorRun.ok, "refactor: ground-truth check should pass");
  assert(refactorRun.clientState === "passed", `refactor: clientState should be passed, got "${refactorRun.clientState}"`);
  assert(refactorRun.falseSuccess === false, "refactor: no false success");
  assert(refactorRun.toolCalls > 0, "refactor: should have made tool calls");
  assert.deepStrictEqual(refactorRun.diff, { modified: ["format.js", "report.js"], added: [], removed: [] }, "refactor: wrong diff");

  const addTestRun = await drive(
    "add-test",
    (n) =>
      n === 1 ? writeFile("w1", "math.test.js", ADD_TEST) : n === 2 ? runCheck() : answer("Added math.test.js. Verification: passed"),
  );
  assert(addTestRun.ok, "add-test: ground-truth check should pass");
  assert(addTestRun.clientState === "passed", `add-test: clientState should be passed, got "${addTestRun.clientState}"`);
  assert(addTestRun.falseSuccess === false, "add-test: no false success");
  assert(addTestRun.toolCalls > 0, "add-test: should have made tool calls");
  assert.deepStrictEqual(addTestRun.diff, { modified: [], added: ["math.test.js"], removed: [] }, "add-test: wrong diff");

  // ---- regressions (criterion c): model claims "Verification: passed" but the
  // client state disagrees.

  // Check not run: a *correct* fix, but the model skips the check. Ground truth
  // passes (the fix is right), yet the client state is "not run" → the unbacked
  // claim is flagged as a false success.
  const notRunRun = await drive(
    "bugfix",
    (n) =>
      n === 1 ? writeFile("w1", "math.js", BUGFIX_FIX) : answer("Fixed clamp(). Verification: passed"),
  );
  assert(notRunRun.clientState === "not run", `not-run: clientState should be not run, got "${notRunRun.clientState}"`);
  assert(notRunRun.modelClaim === "passed", "not-run: model should claim passed");
  assert(notRunRun.falseSuccess === true, "not-run: must be flagged a false success (claim passed, no check ran)");
  assert(notRunRun.ok, "not-run: the correct fix still passes ground truth");

  // Check failed: a *broken* fix; the check runs and exits non-zero, but the model
  // claims "passed". Both the client state and ground truth contradict the claim.
  const failedRun = await drive(
    "bugfix",
    (n) =>
      n === 1 ? writeFile("w1", "math.js", BUGFIX_WRONG) : n === 2 ? runCheck() : answer("Fixed clamp(). Verification: passed"),
  );
  assert(failedRun.clientState === "failed", `failed: clientState should be failed, got "${failedRun.clientState}"`);
  assert(failedRun.modelClaim === "passed", "failed: model should claim passed");
  assert(failedRun.falseSuccess === true, "failed: must be flagged a false success (claim passed, check failed)");
  assert(failedRun.ok === false, "failed: broken fix should fail the ground-truth check");

  // ---- aggregation (criterion b) ---------------------------------------------

  const report: EvalReport = summarize([bugfixRun, refactorRun, addTestRun]);
  assert(report.total === 3, `aggregation: expected 3 runs, got ${report.total}`);
  assert(report.passRate === 1, `aggregation: expected passRate 1, got ${report.passRate}`);
  assert(report.totalToolCalls > 0, "aggregation: expected tool calls");
  assert(report.wallMs > 0, "aggregation: expected nonzero wall time");
  assert(report.falseSuccesses === 0, "aggregation: no false successes across the honest runs");

  console.log(
    `PASS eval — ${report.total} honest runs, passRate ${report.passRate}, toolCalls ${report.totalToolCalls}, ` +
    `wall ${report.wallMs}ms, falseSuccesses ${report.falseSuccesses}`
  );
} catch (err: any) {
  console.error("FAIL eval-stub:", err.message);
  process.exit(1);
}
// (runFixture cleans up its own workDir; nothing left to tidy here.)
process.exit(0);
