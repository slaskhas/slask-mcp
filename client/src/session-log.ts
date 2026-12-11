// Optional per-run session log (opt-in via `SLASK_SESSION_LOG`).
//
// Records one JSON line per turn: the prompt (redacted + capped), every tool
// call (name, changed files, and — for checks — the command exit code), and the
// turn's verification outcome. Only *facts* are logged, never tool inputs or
// file contents, so a user pasting a secret into a prompt is the main leakage
// risk — which the redaction covers. Off by default: unset or empty `SLASK_
// SESSION_LOG` means no logging at all (nothing is written).
//
// Size-capped: when the file would exceed `MAX_LOG_BYTES` it is truncated before
// the append, so a long session cannot balloon the log. Append-only JSON-Lines.

import { appendFile, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { capText } from "./agent.js";
import { CHECK_TOOL_NAMES, checkExitCode } from "./verify.js";

export const SESSION_LOG_ENV = "SLASK_SESSION_LOG";

// Hard cap on the total log file size (MiB) — truncated before an append.
const MAX_LOG_BYTES = 5 * 1024 * 1024;
// Prompt is free text that may contain secrets; keep a bounded redacted copy.
const PROMPT_CAP = 2000;

// Redact known secret *shapes* before they land in the log. Anchors are chosen
// so the redacted token is replaced, leaving surrounding context readable.
const SECRET_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /\b(?:sk|sk_live|sk_test|sk_pro|sk_oxide|sk-|gh[opsu]|ghp_|gho_|ghu_|ghr_|xox[a-z])[-_ ]?[A-Za-z0-9_/-]{8,}\b/gi,
    label: "<REDACTED:api-key>",
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    label: "<REDACTED:aws-key>",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    label: "<REDACTED:google-key>",
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)?/g,
    label: "<REDACTED:jwt>",
  },
  {
    pattern: /\b(?:api[_-]?key|secret(?:s)?|token(?:s)?|password|passwd|authorization|auth(?:entication)?|access[_-]?token|private[_-]?key|credential(?:s)?|client[_-]?secret)\s*[:=]\s*[^\s,;{}"'\[\]]+/gi,
    label: "<REDACTED:key-value>",
  },
  {
    pattern: /\b[A-Za-z0-9_/-]{64,}\b/g,
    label: "<REDACTED:long-token>",
  },
];

function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { pattern, label } of SECRET_PATTERNS) {
    out = out.replace(pattern, label);
  }
  return out;
}

// Files a tool mutates, derived from its args (never from the result, which can
// be opaque). Only the tools that name their target explicitly are recognized;
// `run_command`/`run_shell`/`git_*` could also write files but we don't parse
// their output (see the "facts only" contract above).
function changedFiles(name: string, args: Record<string, unknown>): string[] {
  if (name === "patch_files") {
    const files = args.files;
    if (Array.isArray(files)) {
      return files
        .map((e) =>
          e && typeof e === "object" ? (e as { path?: unknown }).path : undefined,
        )
        .filter((p) => typeof p === "string" && p.length > 0)
        .map(String);
    }
    return [];
  }
  const p = args.path;
  return typeof p === "string" && p.length > 0 ? [p] : [];
}

function resolveLogPath(): string | null {
  const raw = process.env[SESSION_LOG_ENV];
  if (raw === undefined || raw.trim() === "") return null;
  const v = raw.trim();
  // A bare `1`/`true` means "enable with the default path"; anything else is
  // treated as a literal path.
  if (v === "1" || v === "true") {
    return join(process.cwd(), ".slask-state", "session.log");
  }
  return v;
}

function buildEntry(opts: {
  prompt: string;
  toolEvents: Array<{ name: string; args: Record<string, unknown>; resultText: string }>;
  verification: string | null;
  aborted: boolean;
}): Record<string, unknown> {
  const tools = opts.toolEvents.map((e) => {
    const entry: Record<string, unknown> = { name: e.name };
    const cf = changedFiles(e.name, e.args);
    if (cf.length > 0) entry.changedFiles = cf;
    if (CHECK_TOOL_NAMES.has(e.name)) {
      entry.exitCode = checkExitCode(e.resultText) ?? null;
    }
    return entry;
  });
  return {
    ts: new Date().toISOString(),
    prompt: redact(capText(opts.prompt, PROMPT_CAP)),
    tools,
    verification: opts.verification ?? "not run",
    aborted: opts.aborted,
  };
}

// Append one turn to the session log. No-op when `SLASK_SESSION_LOG` is unset/
// empty. Never throws: logging must never break a turn, so all fs errors are
// swallowed.
export async function logSessionTurn(opts: {
  prompt: string;
  toolEvents: Array<{
    name: string;
    args: Record<string, unknown>;
    resultText: string;
  }>;
  verification: string | null;
  aborted: boolean;
}): Promise<void> {
  const logPath = resolveLogPath();
  if (logPath === null) return;
  try {
    const line = JSON.stringify(buildEntry(opts));
    await mkdir(dirname(logPath), { recursive: true });
    // Enforce the size cap by truncating to zero when we'd exceed it; then
    // append. This keeps the file bounded regardless of how long a session runs.
    let size = 0;
    try {
      size = (await stat(logPath)).size;
    } catch {
      // Missing file: nothing to check.
    }
    if (size >= MAX_LOG_BYTES) {
      try {
        await rm(logPath, { force: true });
      } catch {
        // Truncation best-effort; append below may fail, which is swallowed.
      }
    }
    await appendFile(logPath, line + "\n");
  } catch {
    // Deliberately ignored: a logging failure must not surface to the user or
    // interrupt a turn.
  }
}
