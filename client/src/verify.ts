// verify.ts — the edit → verify → repair loop, made *trustworthy*.
//
// The agent loop already runs multiple tool rounds per turn, so "fix and
// re-run" is the model's own doing. This module supplies the two things that
// were missing:
//   1. **Discovery** — which checks exist for *this* repo (`checkCommands`),
//      so the model is told the exact command to run rather than guessing.
//   2. **An authoritative verification state** — a client-computed
//      `passed` / `failed` / `not run`, appended to every coding answer as
//      `Verification (client): <state>`. Because it is derived from the *actual*
//      `run_command` tool results (exit codes) and the *order* of file edits
//      vs checks, a model **cannot claim "passed" unless a real check exited 0
//      after its last edit**. The model's own `Verification:` line is its
//      *claim*; the client footer is the *fact*.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Checks this repo may run, plus the canonical full check. */
export interface CheckCommands {
  /** `npm run build && npm run test`-style, or `undefined` when nothing is discoverable. */
  canonical?: string;
  typecheck?: string;
  build?: string;
  test?: string;
  lint?: string;
  /** true when at least one command came from this repo's `package.json`. */
  fromPackageJson: boolean;
}

// Script names we recognise as checks.
const CHECK_NAMES = ["typecheck", "build", "test", "lint"] as const;

/** Read `package.json` scripts under `baseDir` as `npm run X` commands (or `{}`). */
async function readCheckScripts(baseDir: string): Promise<Record<string, string>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(baseDir, "package.json"), "utf8"));
  } catch {
    return {};
  }
  const s =
    parsed && typeof parsed === "object" && typeof (parsed as { scripts?: unknown }).scripts === "object"
      ? (parsed as { scripts: unknown }).scripts
      : null;
  const out: Record<string, string> = {};
  if (s && typeof s === "object") {
    for (const k of CHECK_NAMES) {
      const v = (s as Record<string, unknown>)[k];
      if (typeof v === "string" && v.trim() !== "") out[k] = `npm run ${k}`;
    }
  }
  return out;
}

export async function checkCommands(baseDir: string): Promise<CheckCommands> {
  const scripts = await readCheckScripts(baseDir);
  const { typecheck, build, test, lint } = scripts;
  const canonical = build && test ? `${build} && ${test}` : test ?? build ?? undefined;
  return {
    canonical,
    typecheck,
    build,
    test,
    lint,
    fromPackageJson: Object.keys(scripts).length > 0,
  };
}

// ---------------------------------------------------------------------------
// System-prompt block (chat). Injected into runTurn's system prompt.
// ---------------------------------------------------------------------------

/** System-prompt paragraph for the verification contract. */
export function verificationSystemBlock(checks: CheckCommands): string {
  let cmds: string;
  if (checks.fromPackageJson) {
    const listed = [
      checks.typecheck && `typecheck: \`${checks.typecheck}\``,
      checks.build && `build: \`${checks.build}\``,
      checks.test && `test: \`${checks.test}\``,
      checks.lint && `lint: \`${checks.lint}\``,
    ].filter(Boolean).join("; ");
    cmds =
      listed +
      (checks.canonical
        ? `\n  • canonical (run this for a full check): \`${checks.canonical}\``
        : "  • no build/test script found — pick the appropriate command yourself.");
  } else {
    cmds =
      "No `package.json` scripts were found, so I can't name your checks. " +
      "Identify the build/typecheck/test for your language, run it, and proceed.";
  }
  return (
    "\n\n**Verification (mandatory after any code change).**\n" +
    `  • This repo's checks:\n${cmds}\n` +
    "  • After editing code, run the relevant check (at minimum the canonical one) " +
    "and **end your final answer with exactly one line**:\n" +
    "        `Verification: passed`\n" +
    "        `Verification: failed`\n" +
    "        `Verification: not run`\n" +
    "  • `passed` **only** if the check you ran *after your last edit* exited 0. " +
    "`failed` when it exited non-zero — quote the key diagnostic lines and the " +
    "exit code, then fix it and re-run within this same turn. `not run` when you " +
    "did **not** run a check after your last edit (e.g. command execution is off, " +
    "or you ran out of tool budget). Never end a coding answer with a bare " +
    "'done'/'complete'/'looks good' — the `Verification:` line above is required.\n" +
    "  • (The client appends a final `Verification (client): …` line that reports " +
    "the *actual* result of your last check. Treat that line as authoritative over " +
    "your own claim.)"
  );
}

// ---------------------------------------------------------------------------
// Authoritative state computation + claim parsing
// ---------------------------------------------------------------------------

export type VerificationState = "passed" | "failed" | "not run";

/** Tool events enough to compute verification (name + result). */
export interface VerifyEvent {
  name: string;
  resultText: string;
}

/** Tool names that *mutate* code — a check must run after the last of these to count. */
export const CODE_MUTATIONS = new Set(["write_file", "edit_file"]);

/** Tool names that *verify* code — a check is a `run_command` or sandbox
 * `run_shell` result carrying a parseable exit code. The footer counts a
 * check only when the model actually invoked one of these tools. */
export const CHECK_TOOL_NAMES = new Set(["run_command", "run_shell"]);

/**
 * Parse a check result (`run_command` or `run_shell`) into its exit code, or
 * null (error / no exit code).
 *
 * `run_command` reports `exit <code>`; the sandbox `run_shell` reports
 * `exit code: <code>` (followed by `--- stdout ---` / `--- stderr ---` blocks).
 * Both are anchored at the start of the text, so later diagnostic output can
 * never fake an exit code. */
export function checkExitCode(resultText: string): number | null {
  const m =
    resultText.match(/^exit code:\s*(-?\d+)/) ??
    resultText.match(/^exit (-?\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * Compute the *authoritative* verification state for a turn from its tool events.
 *
 * A check "verifies" the turn only if it is a real `run_command` or sandbox
 * `run_shell` exit-code result **and** it ran *after* the last file mutation.
 *   - `passed`  : the last such check exited 0.
 *   - `failed`  : the last such check exited non-zero.
 *   - `not run` : no check ran after the last edit (no check at all, edits-after-a-
 *     check, or no check tool was available / executable).
 */
export function computeVerificationState(events: VerifyEvent[]): VerificationState {
  let lastMutationIdx = -1;
  let lastCheckCode: number | null = null;
  let lastCheckIdx = -1;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (CODE_MUTATIONS.has(e.name)) lastMutationIdx = i;
    if (CHECK_TOOL_NAMES.has(e.name)) {
      const code = checkExitCode(e.resultText);
      if (code !== null) {
        lastCheckCode = code;
        lastCheckIdx = i;
      }
    }
  }
  // A check is "final" only if it ran after the last edit (or there is no edit).
  const isFinal = lastCheckIdx >= 0 && lastCheckIdx > lastMutationIdx;
  if (lastCheckCode === null || !isFinal) return "not run";
  return lastCheckCode === 0 ? "passed" : "failed";
}

/** Whether a turn is coding-relevant (a mutation or a real check ran) — i.e. worth a footer. */
export function isCodingTurn(events: VerifyEvent[]): boolean {
  return events.some(
    (e) => CODE_MUTATIONS.has(e.name) || (CHECK_TOOL_NAMES.has(e.name) && checkExitCode(e.resultText) !== null),
  );
}

/**
 * Extract the **model's claim** from a final answer: the last `Verification:
 * <state>` line. The client's own `Verification (client):` footer uses a
 * different label and is deliberately *not* matched here.
 */
export function parseVerificationState(text: string): VerificationState | null {
  // Find the model's *last* `Verification: …` claim. The client's own footer
  // uses the label `Verification (client): …` (no bare `Verification:`), so it
  // is never matched here — the model can never masquerade as the authoritative
  // client state.
  const matches = [...text.matchAll(/Verification: (passed|failed|not run)/g)];
  const last = matches[matches.length - 1];
  return last ? (last[1] as VerificationState) : null;
}
