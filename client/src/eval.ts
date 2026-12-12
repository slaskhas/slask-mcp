// eval.ts — the coding-quality evaluation loop.
//
// Drives the real `runTurn` over self-contained fixtures and reports *facts*:
// whether the ground-truth check passes, how many model/tool calls it took, what
// the model *claimed* (`Verification:`) vs what the client actually measured
// (`Verification (client):`), the diff scope, and wall time. A `falseSuccess`
// is the case that matters for "safer autonomy": the model said `passed` but the
// authoritative client state says otherwise (no check ran, or the check failed).
//
// The stub suite (`test/eval-stub-test.ts`) drives this with a scripted fake model
// so it is deterministic + offline. The real benchmark (`eval-bench.ts`) drives
// it with a live model and is opt-in.

import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runTurn, Spinner, type ChatState } from "./ui.js";
import {
  computeVerificationState,
  parseVerificationState,
  type VerificationState,
} from "./verify.js";
import { tokenize } from "./command.js";
import { mcpToolsToOpenai } from "./agent.js";
import { openAiTools } from "./servers.js";
import type {
  CallToolResult,
  Client,
  ConversationMessage,
  Registry,
  ServerView,
  Tool,
  ToolCallRecord,
} from "./types.js";

export interface EvalRun {
  fixture: string;
  /** Ground-truth: does the check exit 0 on the post-turn state? */
  ok: boolean;
  wallMs: number;
  /** Count of `openai.chat.completions.create` calls. */
  modelCalls: number;
  toolCalls: number;
  byTool: Record<string, number>;
  /** The model's own `Verification:` claim (null if it said nothing). */
  modelClaim: VerificationState | null;
  /** The client's authoritative `Verification (client):` state. */
  clientState: VerificationState;
  /** claim === "passed" && clientState !== "passed" — the false-success case. */
  falseSuccess: boolean;
  diff: { modified: string[]; added: string[]; removed: string[] };
  answer: string | null;
}

export interface EvalReport {
  passRate: number;
  total: number;
  totalToolCalls: number;
  byTool: Record<string, number>;
  falseSuccesses: number;
  wallMs: number;
  runs: EvalRun[];
}

interface Manifest {
  name: string;
  category: string;
  prompt: string;
  check: string;
  rubric?: string;
}

export interface EvalFixtureOpts {
  fixturesRoot: string;
  fixtureName: string;
  /** The OpenAI client (real, or a scripted fake in the stub suite). */
  openai: unknown;
  /** Prompt to send (defaults to the fixture's manifest.prompt). */
  prompt?: string;
  /** Model name to use (defaults to "test-model", or the fake's). */
  model?: string;
  /** Check command to re-run for ground truth (defaults to manifest.check). */
  checkCmd?: string;
  /** Per-turn tool-round cap. Defaults to a generous 12. */
  maxToolIterations?: number;
  /** Model output cap (set on state.maxTokens). Defaults only for real runs. */
  maxTokens?: number;
  /** Extra env overrides (applied on top of the defaults below). */
  env?: Record<string, string | undefined>;
}

// ---------------------------------------------------------------------------
// Fixture prep + diff
// ---------------------------------------------------------------------------

async function prepareFixture(
  fixturesRoot: string,
  name: string,
): Promise<{ workDir: string; baseline: Map<string, string>; manifest: Manifest }> {
  const srcDir = join(fixturesRoot, name);
  const workDir = join(
    tmpdir(),
    `slask-eval-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(workDir, { recursive: true });
  const baseline = new Map<string, string>();
  for (const f of await readdir(srcDir)) {
    if (f.startsWith(".")) continue;
    const full = join(srcDir, f);
    const s = await stat(full);
    if (s.isDirectory()) continue; // fixtures are flat; subdirs not expected
    const content = await readFile(full, "utf8");
    await writeFile(join(workDir, f), content, "utf8");
    baseline.set(f, content);
  }
  const manifest: Manifest = JSON.parse(
    await readFile(join(srcDir, "manifest.json"), "utf8"),
  );
  return { workDir, baseline, manifest };
}

async function computeDiff(
  baseline: Map<string, string>,
  workDir: string,
): Promise<EvalRun["diff"]> {
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  const current = new Set<string>();
  for (const f of await readdir(workDir)) {
    if (f.startsWith(".")) continue;
    const full = join(workDir, f);
    const s = await stat(full);
    if (s.isDirectory()) continue;
    current.add(f);
    const content = await readFile(full, "utf8");
    const prev = baseline.get(f);
    if (prev === undefined) added.push(f);
    else if (content !== prev) modified.push(f);
  }
  for (const f of baseline.keys()) if (!current.has(f)) removed.push(f);
  const sort = (a: string[]) => [...a].sort();
  return { modified: sort(modified), added: sort(added), removed: sort(removed) };
}

// ---------------------------------------------------------------------------
// Ground-truth check re-run (tokenize + spawn, reusing command.ts)
// ---------------------------------------------------------------------------

export function reRunCheck(commandLine: string, cwd: string): { ok: boolean } {
  const argv = tokenize(commandLine);
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: r.status === 0 };
}

// ---------------------------------------------------------------------------
// Hand-faked Registry + ChatState (same pattern as the stub tests)
// ---------------------------------------------------------------------------

function makeRegistry(): Registry {
  const echoTool: Tool = {
    name: "echo",
    title: "echo",
    description: "dummy",
    inputSchema: { type: "object" },
  };
  const client: Client = {
    callTool: async () =>
      ({ isError: false, content: [{ type: "text", text: "echo:ok" }] }) as CallToolResult,
    close: async () => {},
  } as unknown as Client;
  const view: ServerView = {
    name: "fake",
    kind: "http",
    client,
    address: "http://127.0.0.1:9000/mcp",
    tools: [echoTool],
    keyedTools: [{ key: "echo", tool: echoTool }],
  };
  const byKey = new Map<string, { view: ServerView; tool: Tool }>();
  byKey.set("echo", { view, tool: echoTool });
  return { views: [view], warnings: [], keyedViews: [view], byKey };
}

function makeState(
  registry: Registry,
  openai: unknown,
  baseDir: string,
  model: string,
): ChatState {
  return {
    openai: openai as unknown as ChatState["openai"],
    openaiTools: mcpToolsToOpenai(openAiTools(registry)),
    skills: [],
    registry,
    model,
    base: null,
    baseDir,
  };
}

// Wrap a client to count `chat.completions.create` calls. Works for both the
// real OpenAI client and a scripted fake (both expose the same shape).
function countCreate(openai: unknown): {
  openai: unknown;
  calls: () => number;
} {
  let n = 0;
  const cc = (openai as { chat: { completions: { create: Function } } }).chat.completions;
  const bound = cc.create.bind(cc);
  const wrapper: any = {
    chat: {
      completions: {
        create: (...args: any[]) => {
          n += 1;
          return bound(...args);
        },
      },
    },
  };
  return { openai: wrapper, calls: () => n };
}

// ---------------------------------------------------------------------------
// The core: drive one fixture through the real runTurn
// ---------------------------------------------------------------------------

export async function runFixture(opts: EvalFixtureOpts): Promise<EvalRun> {
  const { fixturesRoot, fixtureName, openai } = opts;
  const { workDir, baseline, manifest } = await prepareFixture(fixturesRoot, fixtureName);
  const prompt = opts.prompt ?? manifest.prompt;
  const cmd = opts.checkCmd ?? manifest.check ?? "npm run test";

  const originalCwd = process.cwd();
  const savedEnv: [string, string | undefined][] = [];
  const setEnv = (key: string, value: string | undefined) => {
    savedEnv.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  // Enable the chat `run_command` tool; keep the user's own skills out of
  // discovery; do NOT set SLASK_RALPH_DIR (role must be "chat").
  setEnv("SLASK_COMMAND_ENABLED", "true");
  setEnv("SLASK_USER_SKILLS_DIR", "");
  if (opts.env) for (const [k, v] of Object.entries(opts.env)) setEnv(k, v);

  const start = performance.now();
  let answer: string | null = null;
  const events: ToolCallRecord[] = [];
  process.chdir(workDir);
  try {
    const { openai: countOpenai, calls } = countCreate(openai);
    const state = makeState(makeRegistry(), countOpenai, workDir, opts.model ?? "test-model");
    state.maxToolIterations = opts.maxToolIterations ?? 12;
    if (opts.maxTokens !== undefined) state.maxTokens = opts.maxTokens;

    const history: ConversationMessage[] = [];
    answer = await runTurn(state, prompt, history, new Spinner(), {
      answerOnly: true,
      onToolCall: (rec) => events.push(rec),
    });

    // Ground truth + verification facts, on the post-turn files as left.
    const gt = reRunCheck(cmd, workDir);
    const modelClaim = answer ? parseVerificationState(answer) : null;
    const clientState = computeVerificationState(events);
    const falseSuccess = modelClaim === "passed" && clientState !== "passed";
    const byTool: Record<string, number> = {};
    for (const e of events) byTool[e.name] = (byTool[e.name] ?? 0) + 1;

    return {
      fixture: fixtureName,
      ok: gt.ok,
      wallMs: performance.now() - start,
      modelCalls: calls(),
      toolCalls: events.length,
      byTool,
      modelClaim,
      clientState,
      falseSuccess,
      diff: await computeDiff(baseline, workDir),
      answer,
    };
  } finally {
    for (const [k, orig] of savedEnv) {
      if (orig === undefined) delete process.env[k];
      else process.env[k] = orig;
    }
    process.chdir(originalCwd);
    // Tidy up the fixture's scratch dir (best effort).
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export function summarize(runs: EvalRun[]): EvalReport {
  const total = runs.length;
  const passed = runs.filter((r) => r.ok).length;
  const byTool: Record<string, number> = {};
  let totalToolCalls = 0;
  for (const r of runs) {
    totalToolCalls += r.toolCalls;
    for (const [k, v] of Object.entries(r.byTool)) byTool[k] = (byTool[k] ?? 0) + v;
  }
  return {
    passRate: total ? passed / total : 0,
    total,
    totalToolCalls,
    byTool,
    falseSuccesses: runs.filter((r) => r.falseSuccess).length,
    wallMs: runs.reduce((n, r) => n + r.wallMs, 0),
    runs,
  };
}
