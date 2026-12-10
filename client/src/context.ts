// context.ts — per-turn context budget + the in-chat planning (decomposition)
// discipline.
//
// Two jobs, both about keeping a turn's context bounded so a big task can't
// balloon into an overflow:
//
//   1. `resolveContextBudget` picks a conservative character budget for pruning
//      (`contextChars`) and per-tool-result capping (`maxResultChars`). It
//      defaults from the model's declared `contextWindow` (or `MAX_CONTEXT_TOKENS`),
//      falls back to a safe constant, and always yields to a positive env override
//      (`SLASK_CONTEXT_CHARS` / `SLASK_MAX_TOOL_RESULT_CHARS`).
//
//   2. `planningSystemBlock` is the base-prompt contract that makes the model
//      break big tasks into small, verifiable subtasks tracked in a durable plan
//      file (`PLAN_FILE`). That file is the source of truth for "where am I /
//      what's next", so the model never has to hold the whole effort in its
//      (pruneable) context.

import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { envContextTokens, envInt } from "./agent.js";
import { loadSnapshot } from "./snapshot.js";
import type { ConversationMessage } from "./types.js";
import type { VerificationState } from "./verify.js";

// Fraction of the model's token window (converted to chars) we let the whole
// transcript use before pruning begins. Kept under 1.0 to always leave headroom
// for the system prompt, the model's reply, and the recent tool outputs.
const BUDGET_FRACTION = 0.5;
// Conservative chars/token estimate; lower prunes earlier rather than risking a
// cut-off.
const CHARS_PER_TOKEN = 3;
// Fallback window (tokens) when neither the model entry nor `MAX_CONTEXT_TOKENS`
// is set.
const DEFAULT_CONTEXT_WINDOW = 32768;
// Default per-tool-result cap (chars): small enough that one big read can't eat
// the context, big enough to stay useful.
const DEFAULT_RESULT_CHARS = 16384;

// The durable in-chat plan file. Kept with the checkpoint/work-log in
// `.slask-state/` (git-ignored), not in the project tree.
export const PLAN_FILE = ".slask-state/plan.md";

export interface ContextBudget {
  /** Budget (chars) for the whole message list before pruning kicks in. */
  contextChars: number;
  /** Cap per tool result (chars); head kept, tail dropped with a note. */
  maxResultChars: number;
}

/**
 * Resolve the budget for one turn.
 *
 * `contextChars` = a positive `SLASK_CONTEXT_CHARS` if set, else
 * `floor(window * BUDGET_FRACTION * CHARS_PER_TOKEN)` where `window` is the
 * first valid (finite, > 0) value in: the declared `contextWindow`, the
 * `MAX_CONTEXT_TOKENS` env, and finally `DEFAULT_CONTEXT_WINDOW`. An
 * invalid/absent declared window falls through rather than yielding a
 * non-positive budget.
 *
 * `maxResultChars` = a positive `SLASK_MAX_TOOL_RESULT_CHARS` if set, else
 * `DEFAULT_RESULT_CHARS`.
 *
 * Defaults are ON (the point of the fix): the env vars are positive-value
 * overrides, there is no explicit "off".
 */
export function resolveContextBudget(opts: { contextWindow?: number }): ContextBudget {
  const window: number =
    opts.contextWindow && Number.isFinite(opts.contextWindow) && opts.contextWindow > 0
      ? opts.contextWindow
      : envContextTokens() ?? DEFAULT_CONTEXT_WINDOW;
  const contextChars =
    envInt("SLASK_CONTEXT_CHARS", 0) > 0
      ? envInt("SLASK_CONTEXT_CHARS", 0)
      : Math.floor(window * BUDGET_FRACTION * CHARS_PER_TOKEN);
  const maxResultChars =
    envInt("SLASK_MAX_TOOL_RESULT_CHARS", 0) > 0
      ? envInt("SLASK_MAX_TOOL_RESULT_CHARS", 0)
      : DEFAULT_RESULT_CHARS;
  return { contextChars, maxResultChars };
}

/**
 * Read the in-chat plan file for a cwd, returning its text, or `null` if it
 * does not exist / is unreadable. Never throws. Backs the REPL's `/plan`
 * command.
 */
export async function readPlanFile(baseDir: string): Promise<string | null> {
  try {
    return await readFile(join(baseDir, PLAN_FILE), "utf8");
  } catch {
    return null;
  }
}

// Base-prompt contract for task decomposition. Concatenated into `runTurn`'s
// system prompt so every model call carries it (unlike the skill blocks, which
// are only injected after `invoke_skill`).
export function planningSystemBlock(): string {
  return (
    "\n\nPlanning & task breakdown\n" +
    "When a request is more than a quick one-off — multi-step, multi-file, or the user " +
    "explicitly asks you to plan or make a plan — break it into small, verifiable " +
    "subtasks and track them in the durable plan file " + PLAN_FILE + " (create it with " +
    "write_file, keep it updated with edit_file). Structure it as: **Goal** (one or two " +
    "sentences); **Subtasks** (a numbered list; each item = one deliverable, 2-4 " +
    "*verifiable* acceptance criteria you can check without guessing, and which small " +
    "files it touches); **Next steps** (exactly what you do next, one line). " +
    "Work one subtask at a time, and check its criteria off in the plan as you go. " +
    "On resume (or after context was pruned), read " + PLAN_FILE + " *first* to " +
    "reorient — it is the source of truth for where things stand, so you never need to " +
    "keep the whole effort in memory. " +
    "If the user only asked for a plan and not an implementation, the plan file *is* the " +
    "deliverable: write it, break the work down, then stop and hand it back — do not " +
    "start implementing unless the user says to. " +
    "For a large multi-area *implementation*, prefer /ralph (with the prd skill for a " +
    "spec) over trying it all in this one context. Keep the plan concise.\n"
  );
}

/**
 * A small, stable block of *durable* session state that survives pruning and
 * compaction. `summarizeHistory` is model-generated and may drop specifics
 * (file paths, plan, verification state); this block is re-derivable from the
 * disk + the current history, so it is re-appended *verbatim* after each
 * compaction rather than re-guessed. Only non-empty sections are emitted;
 * returns `""` when there is nothing durable to preserve (failure-safe: the
 * caller then behaves exactly as it did before this fix).
 *
 * Sections:
 *   Goal — the first user message (capped), the session's intent.
 *   Plan — the durable plan file (`.slask-state/plan.md`, capped).
 *   Changed files — the client's running snapshot (its undo scope), sorted.
 *   Verification — the last coding turn's authoritative `Verification (client)` state.
 */
export async function sessionStateBlock(
  baseDir: string,
  history: ConversationMessage[],
  lastVerification?: VerificationState,
): Promise<string> {
  const sections: string[] = [];

  // Goal — the first user message, capped to 2000 chars.
  const goal =
    history
      .find((m) => m.role === "user" && typeof m.content === "string" && m.content.trim() !== "")
      ?.content ??
    "";
  if (goal.trim() !== "") {
    sections.push(`**Goal**\n${goal.slice(0, 2000)}`);
  }

  // Plan — the durable plan file (capped, skip when absent/empty).
  const plan = await readPlanFile(baseDir);
  if (plan && plan.trim() !== "") {
    sections.push(`**Plan**\n${plan.slice(0, 4000)}`);
  }

  // Changed files — the client's running snapshot (its undo scope), sorted.
  const snap = await loadSnapshot(baseDir);
  const changed = Object.keys(snap.entries)
    .map((p) => relative(baseDir, p))
    .sort();
  if (changed.length > 0) {
    sections.push(`**Changed files**\n${changed.join("\n")}`);
  }

  // Verification — the last coding turn's authoritative state.
  if (lastVerification !== undefined) {
    sections.push(`**Verification**\n${lastVerification}`);
  }

  if (sections.length === 0) return "";
  return "## Durable session state\n\n" + sections.join("\n\n") + "\n";
}
