// eval-bench.ts — opt-in real-model benchmark for the coding-quality eval loop
// (subtask 10, criterion d). Drives the *real* `runTurn` over the three fixtures
// with a live model and reports the same facts the stub suite checks (pass rate,
// tool calls, verification claim vs. client state, false successes, wall time).
//
// NOT wired into `test:all`: it hits a live API and costs money, so you run it
// explicitly, and only when you have a key.
//
//   npm run eval:real              # MODEL / OPENAI_MODEL (default gpt-4o-mini)
//   MODEL=gpt-4o npm run eval:real
//
// Exit 0 = no false successes; exit 1 = at least one false success; exit 2 =
// cannot build the OpenAI client (no key / bad base). The report is written to
// `.slask-state/eval-report.json` (git-ignored).

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runFixture, summarize } from "./eval.js";
import type { EvalRun, EvalReport } from "./eval.js";
import { createOpenAiClient } from "./agent.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesRoot = join(__dirname, "..", "fixtures", "eval");
const stateDir = join(__dirname, "..", ".slask-state");
const FIXTURES = ["bugfix", "refactor", "add-test"];

async function main(): Promise<void> {
  const model = process.env.MODEL || process.env.OPENAI_MODEL || "gpt-4o-mini";
  let openai;
  try {
    openai = createOpenAiClient({}); // API_BASE / OPENAI_API_KEY (or Bedrock env)
  } catch (err: any) {
    console.error(`eval:real: cannot build the OpenAI client:\n  ${err.message}\n\n`);
    console.error("  Set OPENAI_API_KEY (optionally API_BASE, MODEL) and retry.");
    process.exit(2);
  }

  const runs: EvalRun[] = [];
  for (const name of FIXTURES) {
    process.stderr.write(`eval:real: ${name}…\n`);
    const run = await runFixture({
      fixturesRoot,
      fixtureName: name,
      openai,
      model,
      maxToolIterations: 24,
      maxTokens: 32767,
    });
    runs.push(run);
    const flag = run.falseSuccess ? "  ⚠ FALSE SUCCESS" : "";
    console.log(
      `${run.fixture.padEnd(10)} ok=${run.ok ? "✓" : "✗"}  ` +
        `client=${run.clientState.padEnd(8)} claim=${(run.modelClaim ?? "n/a").padEnd(8)}` +
        `  wallMs=${run.wallMs}  modelCalls=${run.modelCalls}  toolCalls=${run.toolCalls}${flag}`
    );
  }

  const report: EvalReport = summarize(runs);
  const anyFalse = runs.some((r) => r.falseSuccess);

  await mkdir(stateDir, { recursive: true });
  const outFile = join(stateDir, "eval-report.json");
  await writeFile(
    outFile,
    JSON.stringify({
      model,
      writtenAt: new Date().toISOString(),
      passRate: report.passRate,
      total: report.total,
      totalToolCalls: report.totalToolCalls,
      byTool: report.byTool,
      falseSuccesses: report.falseSuccesses,
      wallMs: report.wallMs,
      runs: runs.map((r) => ({
        fixture: r.fixture,
        ok: r.ok,
        wallMs: r.wallMs,
        modelCalls: r.modelCalls,
        toolCalls: r.toolCalls,
        modelClaim: r.modelClaim,
        clientState: r.clientState,
        falseSuccess: r.falseSuccess,
        diff: r.diff,
        answer: (r.answer ?? "").slice(0, 1000),
      })),
    }),
    "utf8",
  );

  console.log("\n=== slask-mcp eval benchmark ===");
  console.log(`model         : ${model}`);
  console.log(`fixtures      : ${report.total}`);
  console.log(`pass rate     : ${(report.passRate * 100).toFixed(1)}%`);
  console.log(`false success : ${report.falseSuccesses} of ${report.total}`);
  console.log(
    `tool calls    : ${report.totalToolCalls}  ` +
      (Object.entries(report.byTool)
        .map(([k, v]) => `${k}×${v}`)
        .join(", ") || "n/a")
  );
  console.log(`wall time     : ${report.wallMs} ms`);
  console.log(`report        : ${outFile}`);
  console.log(
    anyFalse
      ? "\n⚠ at least one false success: the model claimed 'passed' but the client check did not back it."
      : "\n✓ no false successes."
  );

  process.exit(anyFalse ? 1 : 0);
}

main().catch((err: any) => {
  console.error("eval:real: unexpected error:", err);
  process.exit(1);
});
