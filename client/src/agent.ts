// agent.ts — the OpenAI + MCP agent loop.
//
// Runs one user turn through an OpenAI Chat Completions "function calling"
// loop: the model decides which tools to call, `callTool` (a resolver supplied
// by the caller) routes the call to the right server, the (text) results are
// appended back to the message history, and the loop repeats until the model
// produces a final answer. A per-turn cap on tool iterations bounds runaway
// loops. Tools may span several servers; their names are whatever the caller
// put in `tools` (raw name, or `<server>__<name>` when names collide).
//
// The model side is any **OpenAI-compatible** chat endpoint:
//   - real OpenAI (default: https://api.openai.com, requires OPENAI_API_KEY)
//   - local servers such as Ollama (no API key needed) — point API_BASE at
//     the host; the SDK is configured to ignore a placeholder key.

import { OpenAI } from "openai";

import { mcpResultToText } from "./client.js";
import type {
  AgentTurnConfig,
  ConversationMessage,
  FunctionToolCall,
  McpToolLike,
  OpenAiFunctionTool,
  ToolCallRecord,
} from "./types.js";

export const DEFAULT_MODEL = "gpt-4o-mini"; // cheap/fast for real OpenAI; override via models.json/MODEL/OPENAI_MODEL/--model
export const DEFAULT_API_BASE = "https://api.openai.com"; // normalize to /v1 below
export const DEFAULT_CONTEXT_TOKENS = 32000; // model context window fallback; see models.json / MAX_CONTEXT_TOKENS
export const MAX_TOOL_ITERATIONS = 12; // safety cap: default tool round-trips per turn
const MAX_TOKENS = 32767; // hard cap on each completion

// Both caps are overridable by env (read per turn). Ralph iterations set higher
// values for their child processes — real coding turns need many tool rounds.
export function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The model's context window from the environment (.env): `MAX_CONTEXT_TOKENS`.
 * The value must be an integer ≥ 2000 to be used; a bad/empty value is treated as
 * "not set" (undefined) so callers fall through to defaults.
 */
export function envContextTokens(): number | undefined {
  const raw = process.env.MAX_CONTEXT_TOKENS;
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 2000 ? n : undefined;
}

// Context control. Chat turns always derive a per-turn budget from the model's
// declared `contextWindow` (`resolveContextBudget`), so pruning + result capping
// are ON by default; Ralph iterations do the same per iteration so a long run
// fits the model's window. Positive env knobs override the derived values:
//   SLASK_MAX_TOOL_RESULT_CHARS  cap each tool result (head kept, rest dropped)
//   SLASK_CONTEXT_CHARS          budget for the whole message list; when over,
//                                the oldest tool outputs are replaced by a stub
export const PRUNED_STUB = "[older tool output removed to save context]";

/** Truncate `s` to `max` chars (0/negative = unlimited), with a notice. */
export function capText(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return (
    s.slice(0, max) +
    `\n[... truncated ${s.length - max} of ${s.length} chars to save context — ` +
    "ask for a narrower slice (offset, selector, smaller query) instead of the whole thing]"
  );
}

function messageChars(m: ConversationMessage): number {
  let n = typeof m.content === "string" ? m.content.length : 0;
  if (m.role === "assistant" && m.tool_calls) {
    for (const tc of m.tool_calls) n += tc.function.arguments.length + tc.function.name.length;
  }
  return n;
}

/**
 * Keep the message list under `budget` chars by replacing the oldest tool
 * outputs with a stub (the last two tool messages are always kept). The
 * assistant tool_calls stay, so the transcript remains well-formed. Returns a
 * new array when something was pruned. budget <= 0 disables pruning.
 */
export function pruneMessages(messages: ConversationMessage[], budget: number): ConversationMessage[] {
  if (budget <= 0) return messages;
  let total = messages.reduce((n, m) => n + messageChars(m), 0);
  if (total <= budget) return messages;
  const toolIdx = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const prunable = toolIdx.slice(0, Math.max(0, toolIdx.length - 2));
  const out = [...messages];
  for (const i of prunable) {
    if (total <= budget) break;
    const m = out[i];
    if (m.role !== "tool" || m.content === PRUNED_STUB) continue;
    total -= m.content.length - PRUNED_STUB.length;
    out[i] = { role: "tool", tool_call_id: m.tool_call_id, content: PRUNED_STUB };
  }
  return out;
}

// The OpenAI SDK appends /chat/completions to your baseURL, so the base must
// already point at the /v1 root. Normalize any input (with or without /v1,
// with or without a trailing slash) to that form.
export function ensureV1Path(base: string): string {
  let url = base.replace(/\/+$/, "");
  if (!url.endsWith("/v1")) {
    url += "/v1";
  }
  return url;
}

// A request is aimed at the real OpenAI service only when the host is
// api.openai.com (independent of path/port). Only that case requires an
// API key; every other (local/compatible) endpoint gets a placeholder key.
function isRealOpenAi(base: string): boolean {
  try {
    return new URL(base).hostname === "api.openai.com";
  } catch {
    return false;
  }
}

export const SYSTEM_PROMPT = [
  "You are a helpful agent that answers the user's requests using the tools",
  "passed in via `tools`. Call only tools that appear in that list; never invent",
  "names. Each tool's name is exactly the `name` in the list — when several MCP",
  "servers are connected, tools that would otherwise collide are prefixed with",
  "their server name (e.g. `slask__echo`, `weather__forecast`). Use the exact",
  "names provided.",
  "Use a tool when the user's request needs it; otherwise just answer directly.",
  "Keep answers concise and in the user's language. If a tool call fails, say so",
  "clearly and continue with what you can (do not pretend the tool succeeded).",
].join("\n");

// True for AWS Bedrock runtime endpoints (bedrock-runtime.<region>.amazonaws.com).
function isBedrock(base: string): boolean {
  try {
    return /^bedrock-runtime[.-][^/]*\.amazonaws\.com(\.cn)?$/i.test(new URL(base).hostname);
  } catch {
    return false;
  }
}

// Resolve the OpenAI client config from env + the (optional) base-url flag.
//
// A local OpenAI-compatible server (e.g. Ollama at http://host:11434) needs
// no API key, so when the target is anything other than the real OpenAI
// endpoint we pass a placeholder key instead of requiring one. Pointing at
// the real OpenAI endpoint without a key is an error.
function resolveApiConfig({
  base,
  apiKey,
}: { base?: string | null; apiKey?: string | null }): {
  baseURL: string;
  apiKey: string;
} {
  const rawBase = base ?? process.env.API_BASE ?? DEFAULT_API_BASE;
  // Bedrock endpoints use AWS_BEARER_TOKEN_BEDROCK only (never OPENAI_API_KEY, so an
  // OpenAI key is not sent to AWS); every other endpoint uses OPENAI_API_KEY.
  const bedrock = isBedrock(rawBase);
  const key = (
    apiKey ??
    (bedrock ? process.env.AWS_BEARER_TOKEN_BEDROCK : process.env.OPENAI_API_KEY) ??
    ""
  ).trim();
  if (bedrock && !key) {
    throw new Error(
      "the target is AWS Bedrock but no API key is set. Set AWS_BEARER_TOKEN_BEDROCK " +
        '(or a provider "apiKey" in models.json).'
    );
  }
  const real = isRealOpenAi(rawBase);
  const effectiveKey = key || (real ? "" : "local");
  if (!effectiveKey) {
    throw new Error(
      "no API key is set and the target is the real OpenAI endpoint (" +
        `${DEFAULT_API_BASE}). Set OPENAI_API_KEY (or a provider "apiKey" in ` +
        "models.json) to use the real API, or point API_BASE (or --base-url) at an " +
        "OpenAI-compatible server that needs no key (e.g. an Ollama host) to skip the key."
    );
  }
  return { baseURL: ensureV1Path(rawBase), apiKey: effectiveKey };
}

/**
 * Build the OpenAI client. `base` (a `--base-url` flag or provider `baseUrl`)
 * and the provider `apiKey` take precedence over `API_BASE` / `OPENAI_API_KEY`.
 */
export function createOpenAiClient({
  base,
  apiKey,
}: { base?: string | null; apiKey?: string | null }): InstanceType<typeof OpenAI> {
  const cfg = resolveApiConfig({ base, apiKey });
  return new OpenAI({ baseURL: cfg.baseURL, apiKey: cfg.apiKey });
}

/**
 * Give every `type: "object"` schema a `properties` object (recursively).
 * Some MCP tools omit it (e.g. `{"type":"object","additionalProperties":false}`);
 * OpenAI tolerates that but Ollama rejects it with
 * `500 JSON schema error at #: properties must be an object`.
 */
function withObjectProperties(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withObjectProperties);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    out[k] = withObjectProperties(v);
  }
  if (out.type === "object" && (out.properties === null || typeof out.properties !== "object" || Array.isArray(out.properties))) {
    out.properties = {};
  }
  return out;
}

/**
 * Convert the MCP `tools/list` tools into the OpenAI function-calling `tools`
 * array. The MCP `inputSchema` may carry a `$schema` key, which we strip to
 * avoid strict-mode surprises in OpenAI.
 */
export function mcpToolsToOpenai(mcpTools: McpToolLike[]): OpenAiFunctionTool[] {
  const parametersFromSchema = (schema?: Record<string, unknown> | null) => {
    const p = withObjectProperties({ ...(schema ?? {}) }) as Record<string, unknown>;
    delete p.$schema;
    return p;
  };
  return mcpTools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: parametersFromSchema(t.inputSchema),
    },
  }));
}

/**
 * Remove `<reasoning>…</reasoning>` blocks that some models (e.g. gpt-oss on
 * Bedrock) emit inline in `content`. They show how the model thought, not the
 * answer, so they are kept out of both the displayed reply and the history.
 */
export function stripReasoning(text: string): string {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").trim();
}

/**
 * A turn that stopped before producing an answer (safety cap, API error,
 * token cut-off). `transcript` is the conversation as far as it got — the
 * request messages plus every assistant/tool message produced this turn — so
 * the REPL can keep completed tool work instead of discarding it. The system
 * prompt is excluded.
 */
export class AgentTurnError extends Error {
  readonly transcript: ConversationMessage[];
  constructor(
    message: string,
    transcript: ConversationMessage[],
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AgentTurnError";
    this.transcript = transcript;
  }
}

/**
 * Run one user turn.
 *
 * @param cfg
 *   - `tools`    OpenAI-function-shaped array (names are the caller's keys).
 *   - `callTool` resolver: `async (toolName, args) => result`, routed to the
 *     right per-server client.
 * @param requestMessages prior conversation (no system)
 * @param onToolCall optional callback the UI prints a tool trace for each MCP
 *        tool the model calls.
 * @param onProgress optional callback invoked after each tool round with the
 *        current non-system transcript (`messages.slice(1)`) so a caller
 *        (the REPL's checkpoint) can persist mid-turn state.
 * @returns the model's final answer.
 * @throws AgentTurnError when the turn stops without an answer; its
 *         `transcript` holds the work completed before the stop.
 */
export async function runAgentTurn(
  cfg: AgentTurnConfig,
  requestMessages: ConversationMessage[],
  onToolCall?: (record: ToolCallRecord) => void,
  onProgress?: (transcript: ConversationMessage[]) => void | Promise<void>,
): Promise<string> {
  const { openai, model, systemPrompt, tools, callTool, maxTokens: modelCap, abort } = cfg;
  // Per-turn tool-cap precedence: the caller's runtime value (set by the REPL's
  // `/budget` command) wins, then the `SLASK_MAX_TOOL_ITERATIONS` env knob,
  // then the default. Ralph sets the env knob in each child process.
  const runtimeCap = cfg.maxIterations;
  const maxIterations =
    runtimeCap !== undefined && Number.isInteger(runtimeCap) && runtimeCap > 0
      ? runtimeCap
      : envInt("SLASK_MAX_TOOL_ITERATIONS", MAX_TOOL_ITERATIONS);
  // Completion cap: a valid SLASK_MAX_TOKENS env knob (the user, or Ralph's
  // window-fit budget) wins, clamped to the model's declared output capability
  // so a completion can never exceed it; otherwise the model's capability, and
  // if neither is set the hard default (MAX_TOKENS).
  const knobRaw = process.env.SLASK_MAX_TOKENS;
  const knob = knobRaw !== undefined ? Number.parseInt(knobRaw, 10) : undefined;
  const validKnob =
    knob !== undefined && Number.isFinite(knob) && knob > 0 ? knob : undefined;
  const maxTokens: number =
    validKnob !== undefined
      ? (modelCap !== undefined ? Math.min(validKnob, modelCap) : validKnob)
      : (modelCap !== undefined ? modelCap : MAX_TOKENS);
  const maxResultChars =
    cfg.maxResultChars ?? envInt("SLASK_MAX_TOOL_RESULT_CHARS", 0);
  const contextChars = cfg.contextChars ?? envInt("SLASK_CONTEXT_CHARS", 0);
  const required = cfg.requireTool ?? [];
  const calledOk = new Set<string>();
  let nudges = 0;
  const unmet = () => required.length > 0 && !required.some((n) => calledOk.has(n));
  let messages: ConversationMessage[] = [
    { role: "system", content: systemPrompt },
    ...requestMessages,
  ];

  // Abort a turn cleanly (Ctrl+C): throw an `AgentTurnError` whose transcript is
  // the work completed so far, so the REPL preserves completed tool work and a
  // follow-up "continue" resumes it.
  const abortTurn = () => {
    throw new AgentTurnError("turn aborted (Ctrl+C)", messages.slice(1));
  };

  // The tool budget is per-turn by design: every call to runAgentTurn (i.e. each
  // message the REPL answers) gets its own fresh `maxIterations`. No counter is
  // shared across turns, so a budget exhausted on one turn cannot shrink the next
  // — each new message starts with the full budget again.
  try {
    for (let i = 0; i < maxIterations; i++) {
      if (abort?.aborted) abortTurn();
      messages = pruneMessages(messages, contextChars);
      const res = await openai.chat.completions.create({
        model,
        messages,
        tools,
        max_tokens: maxTokens,
      }, abort ? { signal: abort } : undefined);
      if (abort?.aborted) abortTurn();
      const choice = res.choices?.[0];
      const message = choice?.message;
      if (!message) {
        // The model returned no message body; nothing to act on this iteration.
        continue;
      }
      const finishReason = choice?.finish_reason;
      const toolCalls = message.tool_calls;
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        // Narrow to function tool calls — the only kind we can execute. The SDK
        // tool-call type also covers custom tool calls, which have no `function`
        // and are dropped rather than run.
        const funcCalls: FunctionToolCall[] = toolCalls.filter(
          (tc): tc is FunctionToolCall => tc.type === "function",
        );
        // Emit the assistant turn that requested the tools, then run each one
        // and append its result; loop back for the model's next decision.
        messages.push({
          role: "assistant",
          content: message.content ? stripReasoning(message.content) || null : null,
          tool_calls: funcCalls,
        });
        for (const tc of funcCalls) {
          const toolName = tc.function.name;
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(tc.function.arguments ?? "{}");
          } catch {
            args = {};
          }
          let resultText: string;
          if (abort?.aborted) abortTurn();
          try {
            const result = await callTool(toolName, args);
            resultText = mcpResultToText(result);
            if (!result.isError) calledOk.add(toolName);
          } catch (e) {
            // A bad/unknown tool, a transport error, or a 4xx/5xx from the
            // server: feed the failure back to the model instead of crashing the
            // session.
            const msg = e instanceof Error ? e.message : String(e);
            resultText = `ERROR calling ${toolName}: ${msg}`;
          }
          resultText = capText(resultText, maxResultChars);
          onToolCall?.({ name: toolName, args, resultText });
          messages.push({ role: "tool", tool_call_id: tc.id, content: resultText });
        }
        // Persist the full in-flight transcript after every tool round. slice(1)
        // drops the system prompt prepended above, matching what the REPL's
        // `history` holds.
        if (onProgress) await onProgress(messages.slice(1));
        continue;
      }

      if (finishReason === "length" && unmet() && nudges < 2) {
        // Rambled until the completion limit instead of acting: don't keep the long
        // text in context, just insist on the tool call.
        nudges++;
        messages.push({ role: "assistant", content: "[reply cut off]" });
        messages.push({
          role: "user",
          content: `Your last reply was cut off because it was too long. Do not explain or analyse: call ${required.join(" or ")} now, with short field values.`,
        });
        continue;
      }
      if (finishReason === "length") {
        throw new Error(
          "the response was cut off by the token limit — try a shorter prompt " +
            `(max_tokens=${maxTokens}; set SLASK_MAX_TOKENS to raise it; this also happens when the model's context window is full)`,
        );
      }
      if (unmet() && nudges < 2) {
        nudges++;
        messages.push({ role: "assistant", content: stripReasoning(message.content ?? "") });
        messages.push({
          role: "user",
          content: `You have not called ${required.join(" or ")} yet. Do not write more text: call it now.`,
        });
        continue;
      }
      return stripReasoning(message.content ?? "");
    }

    throw new Error(
      `stopped after ${maxIterations} tool calls in one turn (safety cap); the per-turn ` +
      `tool budget resets with each new message. If a task legitimately needs more ` +
      `rounds, raise the cap with SLASK_MAX_TOOL_ITERATIONS.`
    );
  } catch (err) {
    // Any failure mid-turn (cap, API error, cut-off) carries the work done so
    // far, so the REPL can keep it and a follow-up "continue" has context.
    if (abort?.aborted) {
      // A signal fired mid-turn (between calls or inside the network request).
      // Re-throw a clean `AgentTurnError` from `abortTurn()` verbatim; otherwise
      // (e.g. an abort thrown by the SDK inside `create`) present the same
      // clean abort so the REPL distinguishes "interrupted" from a real error.
      if (err instanceof AgentTurnError) throw err;
      throw new AgentTurnError("turn aborted (Ctrl+C)", messages.slice(1));
    }
    if (err instanceof AgentTurnError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new AgentTurnError(message, messages.slice(1), { cause: err });
  }
}
