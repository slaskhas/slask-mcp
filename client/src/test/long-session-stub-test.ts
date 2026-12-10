// long-session-stub-test.ts — a synthetic long coding session driven through
// `runTurn` with a scripted fake model and the *real* file + command tools in a
// fresh tmpdir: the model reads many big files, then writes a file and runs a
// zero-exit check, then answers.
//
// Subtask 7 (c). With the per-turn budget derived from the model's window via
// the env knobs (`SLASK_CONTEXT_CHARS` / `SLASK_MAX_TOOL_RESULT_CHARS`), this
// asserts the three properties a long session must keep:
//   1. it still completes its edit/verify task and returns a non-null answer;
//   2. no single `openai.chat.completions.create` request carries a message list
//      whose `messageChars` total exceeds the whole-list budget (pruning keeps
//      it in range);
//   3. pruning stubs out *old tool outputs* without ever dropping a tool
//      response — i.e. every assistant `tool_call` is answered by a matching
//      `tool` message (no orphaned tool calls).
//
// The `messageChars` reimplementation below is copied from agent.ts (unexported)
// so the invariant is checked against the same measure the agent prunes on.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Spinner, runTurn, type ChatState } from "../ui.js";
import { mcpToolsToOpenai, PRUNED_STUB } from "../agent.js";
import { openAiTools } from "../servers.js";
import type {
  CallToolResult,
  Client,
  ConversationMessage,
  Registry,
  Tool,
} from "../types.js";

// Per-turn budget the agent prunes/caps against (mirrors runTurn ->
// resolveContextBudget when `contextWindow` is undefined and the env knobs are
// positive).
const BUDGET = 20_000;
const RESULT_CAP = 600;
const NUM_READS = 20;
const FILE_BYTES = 30_000; // > RESULT_CAP, so every read gets capped mid-list
// Writes verified.txt (zero-exit check) so the verify half leaves a disk
// side-effect the test can assert, instead of relying on the MCP call log.
const CMD_PASS = `node -e "require('fs').writeFileSync('verified.txt', 'ok')"`;

// ---------------------------------------------------------------------------
// scripted fake OpenAI (same shape as ui-stub-test.ts / verify-stub-test.ts)
// ---------------------------------------------------------------------------
function makeFakeModel(
  script: (n: number, req: any) => any,
): { fake: unknown; requests: any[] } {
  let n = 0;
  const requests: any[] = [];
  const fake = {
    chat: {
      completions: {
        async create(req: any) {
          n++;
          // Snapshot the message list at send time: the agent mutates a single
          // live array across the session (grows it, prunes it), so `req.messages`
          // is a reference that keeps changing after this request is recorded.
          // A frozen copy per request is the only faithful record of what the
          // model actually received.
          requests.push({ ...req, messages: (req.messages as any[]).map((m: any) => ({ ...m })) });
          const expected = script(n, req);
          assert(expected !== undefined, `no scripted response for round ${n}`);
          return expected;
        },
      },
    },
  };
  return { fake, requests };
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

// ---------------------------------------------------------------------------
// hand-faked Registry (no real connection) — same as the other stub tests
// ---------------------------------------------------------------------------
function mkTool(name: string): Tool {
  return {
    name,
    title: name,
    description: `dummy ${name}`,
    inputSchema: { type: "object" },
  } as Tool;
}
function makeClient(viewLabel: string): {
  calls: { name: string; args: Record<string, unknown> }[];
  client: Client;
} {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const client: Client = {
    callTool: async (req: { name?: string; arguments?: Record<string, unknown> }) => {
      calls.push({ name: req.name ?? "?", args: req.arguments ?? {} });
      return {
        isError: false,
        content: [{ type: "text", text: `${viewLabel}:${req.name ?? "?"}` }],
      } as CallToolResult;
    },
    close: async () => {},
  } as unknown as Client;
  return { calls, client };
}
function makeRegistry(
  tools: Tool[],
  serverName: string = "fake",
): { registry: Registry; calls: { name: string; args: Record<string, unknown> }[] } {
  const { calls, client } = makeClient(serverName);
  const view: any = {
    name: serverName,
    kind: "http",
    client,
    address: "http://127.0.0.1:9000/mcp",
    tools,
    keyedTools: tools.map((t) => ({ key: t.name, tool: t })),
  };
  const byKey = new Map<string, { view: any; tool: Tool }>();
  for (const { key, tool } of view.keyedTools) byKey.set(key, { view, tool });
  return {
    registry: { views: [view], warnings: [], keyedViews: [view], byKey } as Registry,
    calls,
  };
}

// Build a ChatState directly (bypassing buildChatState / skill discovery).
// No `contextWindow`, so `resolveContextBudget` falls back to the env knobs.
function makeState(registry: Registry, openai: unknown): ChatState {
  return {
    openai: openai as unknown as ChatState["openai"],
    openaiTools: mcpToolsToOpenai(openAiTools(registry)),
    skills: [],
    registry,
    model: "test-model",
    base: null,
    baseDir: workDir,
  };
}

// ---------------------------------------------------------------------------
// stdout capture
// ---------------------------------------------------------------------------
function captureStdout(): { text: () => string; stop: () => void } {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
    chunks.push(chunk.toString());
    return origWrite(chunk, ...rest);
  };
  return { text: () => chunks.join(""), stop: () => { (process.stdout as any).write = origWrite; } };
}

// Wrap the body in the env state it needs, restoring whatever was there after.
function withEnv<T>(
  env: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const saved: [string, string | undefined][] = [];
  for (const [key, value] of Object.entries(env)) {
    saved.push([key, process.env[key]]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, original] of saved) {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });
}

// ---------------------------------------------------------------------------
// Fresh tmpdir, many big files, a package.json so checks are discoverable.
// ---------------------------------------------------------------------------
const originalCwd = process.cwd();
const workDir = join(
  tmpdir(),
  `slask-long-session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
await mkdir(workDir, { recursive: true });
for (let i = 1; i <= NUM_READS; i++) {
  const name = `big${String(i).padStart(2, "0")}.txt`;
  await writeFile(join(workDir, name), "a".repeat(FILE_BYTES), "utf8");
}
await writeFile(
  join(workDir, "package.json"),
  JSON.stringify({ name: "long-session-project", version: "1.0.0", scripts: { test: "node --test" } }, null, 2),
);
process.chdir(workDir);
process.env.SLASK_USER_SKILLS_DIR = ""; // keep real user skills out of discovery

// Reimplement agent.ts's unexported `messageChars` exactly so the invariant is
// measured the same way the agent prunes on.
function messageChars(m: any): number {
  let n = typeof m.content === "string" ? m.content.length : 0;
  if (m.role === "assistant" && m.tool_calls) {
    for (const tc of m.tool_calls)
      n += (tc.function?.arguments ?? "").length + (tc.function?.name ?? "").length;
  }
  return n;
}

// Drive a full turn and return the recorded model calls + answer + tool-call log.
async function driveTurn(
  script: (n: number, req: any) => any,
): Promise<{ answer: string | null; requests: any[]; calls: { name: string; args: Record<string, unknown> }[] }> {
  const { fake, requests } = makeFakeModel(script);
  const { registry, calls } = makeRegistry([mkTool("echo")]);
  const state = makeState(registry, fake);
  // reads + write + run_command + final answer, plus a margin.
  state.maxToolIterations = NUM_READS + 5;
  const history: ConversationMessage[] = [];
  const out = captureStdout();
  const answer = await runTurn(state, "Read the big files, write note.txt, verify, then stop.", history, new Spinner(), {
    answerOnly: false,
  });
  out.stop();
  return { answer, requests, calls };
}

try {
  const { answer, requests, calls } = await withEnv(
    {
      SLASK_CONTEXT_CHARS: String(BUDGET),
      SLASK_MAX_TOOL_RESULT_CHARS: String(RESULT_CAP),
      SLASK_COMMAND_ENABLED: "true",
    },
    async () =>
      driveTurn((n) => {
        // Rounds 1..NUM_READS: read the big files, one per round.
        if (n <= NUM_READS)
          return choice(
            {
              tool_calls: [
                toolCall(`r${n}`, "read_file", JSON.stringify({ path: `big${String(n).padStart(2, "0")}.txt` })),
              ],
            },
            "tool_calls",
          );
        if (n === NUM_READS + 1)
          return choice(
            {
              tool_calls: [
                toolCall("w1", "write_file", JSON.stringify({ path: "note.txt", content: "done" })),
              ],
            },
            "tool_calls",
          );
        if (n === NUM_READS + 2)
          return choice(
            {
              tool_calls: [toolCall("c1", "run_command", JSON.stringify({ command: CMD_PASS }))],
            },
            "tool_calls",
          );
        // Final answer (no tool calls).
        return choice({ content: `Read ${NUM_READS} big files, wrote note.txt, ran the check (exit 0).` }, "stop");
      }),
  );

  // (1) The long session completed its edit/verify task and returned an answer.
  //     Local tools don't route through the MCP registry, so the edit/verify
  //     halves are checked via their on-disk side effects and the read half via
  //     the read_file tool calls in the recorded model requests (each was
  //     answered by a tool response — see the no-orphan assertion below — so
  //     the agent loop executed each).
  assert(answer !== null, "the long session returned null instead of an answer");
  assert(answer.length > 0, "the answer was empty");
  assert(calls.length === 0, `MCP calls expected 0 (local tools only), got ${calls.length}`);
  // Request message lists are cumulative (each carries all prior turns), so
  // count *distinct* read_file tool_call ids rather than raw occurrences.
  const readIds = new Set<string>();
  for (const r of requests as any[]) {
    for (const m of (r.messages ?? []) as any[]) {
      if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
      for (const tc of m.tool_calls) {
        if (tc.function?.name === "read_file") readIds.add(tc.id);
      }
    }
  }
  assert(readIds.size === NUM_READS, `expected ${NUM_READS} read_file calls, got ${readIds.size}`);
  const fileEquals = async (p: string, expected: string): Promise<boolean> => {
    try {
      return (await readFile(p, "utf8")) === expected;
    } catch {
      return false;
    }
  };
  assert(
    await fileEquals(join(workDir, "note.txt"), "done"),
    "no note.txt with content 'done' — the edit half was not done",
  );
  assert(
    await fileEquals(join(workDir, "verified.txt"), "ok"),
    "no verified.txt — the verify half was not done",
  );

  // (2) Every single model request stayed within the whole-list budget after
  //     pruning + per-result capping.
  assert(requests.length === NUM_READS + 3, `expected ${NUM_READS + 3} model calls, got ${requests.length}`);
  for (const [i, req] of requests.entries()) {
    const total = (req.messages as any[]).reduce((n, m) => n + messageChars(m), 0);
    assert(total <= BUDGET, `request ${i + 1} exceeded the ${BUDGET}-char budget: ${total}`);
  }

  // (3a) Pruning fired: at least one request carried a stubbed tool output.
  const stubFired = requests.some(
    (req) => (req.messages as any[]).some((m) => m.role === "tool" && m.content === PRUNED_STUB),
  );
  assert(stubFired, "PRUNED_STUB never appeared — pruning did not fire on this long session");

  // (3b) No orphaned tool calls: in every request, each assistant tool_call is
  //     answered by a later tool message with the same tool_call_id.
  for (const [i, req] of requests.entries()) {
    const open = new Set<string>();
    for (const m of req.messages as any[]) {
      if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) open.add(tc.id);
      }
      if (m.role === "tool") open.delete(m.tool_call_id);
    }
    assert(
      open.size === 0,
      `request ${i + 1} has ${open.size} orphaned tool call(s): ${[...open].join(", ")}`,
    );
  }

  // The final request is the answer round: the model was shown every prior
  // tool result (incl. the zero-exit check) and replied with plain text, which
  // runAgentTurn returns but does *not* append to the message list. So the last
  // message of the final request is the last tool result, and the reply itself
  // is the non-empty `answer` (already asserted in (1)).
  const lastMsg = (requests[requests.length - 1].messages as any[]).at(-1)!;
  assert(lastMsg.role === "tool", "final request should end on the last tool result");
  assert(typeof lastMsg.content === "string" && lastMsg.content.length > 0, "final tool result must be a non-empty string");
  assert(typeof answer === "string" && answer.length > 0, "final reply must be a non-empty plain-text answer");

  console.log(`PASS long-session — ${requests.length} calls, budget ${BUDGET}, cap ${RESULT_CAP}, pruning fired`);
} finally {
  process.chdir(originalCwd);
  await rm(workDir, { recursive: true, force: true });
}
process.exit(0);
