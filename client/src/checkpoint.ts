// checkpoint.ts — client-side recovery checkpoint for the interactive REPL.
//
// The REPL holds the whole conversation in an in-memory `history` array, so a
// process-level death (Ctrl+C, OOM, crash) loses it. This module is the
// recovery backbone: the **client process** — not the model — atomically
// snapshots the real in-memory transcript to `.slask-state/checkpoint.json`
// on turn start and after every tool call, clears it when a response completes,
// and restores it on startup. The model keeps a shared plan file at
// `.slask-state/plan.md` (see `checkpointSystemBlock`), but the client-written
// transcript remains the authoritative source of truth.
//
// Mirrors the conventions of `state.ts::saveState`/`loadState`: atomic
// temp-file + rename, tolerant loads, never throws, failed writes only warn.

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { capText } from "./agent.js";
import type { ConversationMessage, FunctionToolCall } from "./types.js";

// ---------------------------------------------------------------------------
// paths + schema
// ---------------------------------------------------------------------------

const CHECKPOINT_DIR = ".slask-state";
const CHECKPOINT_FILE = "checkpoint.json";

/**
 * Generous per-message cap so a long turn can't balloon the file on disk.
 * User/assistant text is kept in full; only `tool` message content is bounded.
 */
const MAX_TOOL_CONTENT = 1_000_000;

const checkpointPath = (cwd: string) => join(cwd, CHECKPOINT_DIR, CHECKPOINT_FILE);

/** The schema written to `checkpoint.json`. */
export interface Checkpoint {
  /** cwd the checkpoint was written for — restored only when it matches. */
  cwd: string;
  /** Model active when the transcript was captured (informational). */
  model?: string;
  /** ISO-8601 timestamp of the last snapshot. */
  updatedAt: string;
  /** Non-system messages only (user/assistant/tool); feeds `history` directly. */
  transcript: ConversationMessage[];
}

// ---------------------------------------------------------------------------
// message validation (used by the tolerant load)
// ---------------------------------------------------------------------------

function isFunctionToolCall(t: unknown): t is FunctionToolCall {
  if (typeof t !== "object" || t === null) return false;
  const o = t as Record<string, unknown>;
  if (o.type !== "function" || typeof o.id !== "string") return false;
  const fn = o.function;
  return (
    typeof fn === "object" &&
    fn !== null &&
    typeof (fn as Record<string, unknown>).name === "string" &&
    typeof (fn as Record<string, unknown>).arguments === "string"
  );
}

function isConversationMessage(m: unknown): m is ConversationMessage {
  if (typeof m !== "object" || m === null) return false;
  const o = m as Record<string, unknown>;
  switch (o.role) {
    case "system":
    case "user":
      return typeof o.content === "string";
    case "assistant": {
      if (typeof o.content !== "string" && o.content !== null) return false;
      if (o.tool_calls === undefined) return true;
      return Array.isArray(o.tool_calls) && (o.tool_calls as unknown[]).every(
        isFunctionToolCall,
      );
    }
    case "tool":
      return typeof o.content === "string" && typeof o.tool_call_id === "string";
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// save / load / clear / restore
// ---------------------------------------------------------------------------

/**
 * Atomically write `transcript` to `<cwd>/.slask-state/checkpoint.json`.
 * Non-system messages are kept verbatim (user/assistant text in full); each
 * `tool` message's content is bounded with `capText` so a long turn can't
 * balloon the file. Never throws: a failed write only warns.
 */
export async function saveCheckpoint(
  cwd: string,
  transcript: ConversationMessage[],
  opts: { model?: string } = {},
): Promise<void> {
  try {
    const bounded: ConversationMessage[] = transcript
      .filter((m) => m.role !== "system")
      .map((m) =>
        m.role === "tool"
          ? { ...m, content: capText(m.content, MAX_TOOL_CONTENT) }
          : m,
      );
    const next: Checkpoint = {
      cwd,
      model: opts.model,
      updatedAt: new Date().toISOString(),
      transcript: bounded,
    };
    const path = checkpointPath(cwd);
    await mkdir(join(cwd, CHECKPOINT_DIR), { recursive: true });
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", "utf8");
    await rename(tmp, path);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`  ⚠ could not save checkpoint: ${msg}`);
  }
}

/**
 * Tolerantly load the checkpoint for `cwd`. Returns `null` unless the parsed
 * object matches the schema **and** `ckpt.cwd === cwd` (a checkpoint from a
 * different project dir is never restored). Missing/corrupt reads → `null`.
 * Never throws.
 */
export async function loadCheckpoint(cwd: string): Promise<Checkpoint | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(checkpointPath(cwd), "utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const p = parsed as Record<string, unknown>;
  if (typeof p.cwd !== "string" || p.cwd !== cwd) return null;
  if (!Array.isArray(p.transcript)) return null;
  if (!(p.transcript as unknown[]).every(isConversationMessage)) return null;
  const model = typeof p.model === "string" && p.model !== "" ? p.model : undefined;
  return {
    cwd,
    model,
    updatedAt:
      typeof p.updatedAt === "string" ? p.updatedAt : new Date().toISOString(),
    transcript: p.transcript as ConversationMessage[],
  };
}

/** Remove the checkpoint for `cwd`. A missing checkpoint is the same state as a
 * cleared one, so absence is never an error. */
export async function clearCheckpoint(cwd: string): Promise<void> {
  try {
    await rm(checkpointPath(cwd));
  } catch {
    /* absent or unreadable — treat as cleared */
  }
}

/**
 * If a (cwd-guarded) checkpoint exists, push its transcript into `history` and
 * return a human "resumed" line. Returns `{restored:false, line:null}` when
 * there is nothing to restore. Never throws.
 */
export async function restoreCheckpoint(
  cwd: string,
  history: ConversationMessage[],
): Promise<{ restored: boolean; line: string | null }> {
  const ck = await loadCheckpoint(cwd);
  if (ck === null || ck.transcript.length === 0) {
    return { restored: false, line: null };
  }
  for (const m of ck.transcript) history.push(m);
  const line =
    `resumed from checkpoint (${ck.transcript.length} message(s))` +
    (ck.model ? ` [model: ${ck.model}]` : "");
  return { restored: true, line };
}

// ---------------------------------------------------------------------------
// system prompt
// ---------------------------------------------------------------------------

/**
 * Short block telling the model about the client-maintained checkpoint and the
 * shared plan file at `.slask-state/plan.md`. Concatenated in `runTurn`'s
 * `systemPrompt` alongside `fileSystemBlock` / `scheduleSystemBlock` / etc.
 *
 * The checkpoint file is written by the *client*, not the model — the model is
 * told it does not manage it, so there's no schema duplication or
 * model-vs-client contention over who owns the recovery file. The plan file
 * (Goal / Subtasks / Next steps) is the model's own durable work-log and
 * re-orientation anchor across resume.
 */
export function checkpointSystemBlock(): string {
  return (
    "Checkpoint & plan file\n" +
    "A checkpoint of this conversation is maintained automatically by the client " +
    "at .slask-state/checkpoint.json; you do not manage it. If you were resumed " +
    "after an interruption, your full history has been restored (including tool " +
    "results so far) — just continue where you left off. Keep the running " +
    "plan at .slask-state/plan.md (create it via write_file, update it via " +
    "edit_file) with the current goal, subtasks with their criteria, and next " +
    "steps; when resumed, read it first to reorient and keep it current as you " +
    "go. Keep it concise.\n"
  );
}
