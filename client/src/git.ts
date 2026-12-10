// git.ts — git-aware review and commit UX (subtask 6).
//
// `git_status` / `git_diff` are read-only (safe for any role) and surface the
// working-tree state to the coding agent. `git_commit` stages exactly the files
// the client changed this session (running snapshot ∩ dirty porcelain paths) and
// only when the current turn's user prompt explicitly asked for a commit — the
// model cannot self-serve a commit.
//
// The client's git surface has no push / reset / force-push / rewrite tools,
// so history is untouched through them: a user asking for one of those is told
// it isn't available from the client's git tools (no tool to act on it).
//
// Reuses ralph.ts's git primitives (defaultExec, porcelainPaths, shq, tail,
// commitScoped).

import { relative } from "node:path";
import type { CallToolResult, OpenAiFunctionTool } from "./types.js";
import { loadSnapshot } from "./snapshot.js";
import { commitScoped, defaultExec, porcelainPaths, tail } from "./ralph.js";

// The agent-invocable git tool names (mirrors `FILE_TOOL_NAMES`).
export const GIT_TOOL_NAMES = ["git_status", "git_diff", "git_commit"];

// Model-facing gate: commits only when the user's turn explicitly asked for one.
// "commit", "commits", "committed" — word-boundary, case-insensitive (does not
// match "commitment"/"committee").
const COMMIT_REQUEST_RE = /\bcommit(?:s|ed)?\b/i;
const GIT_TIMEOUT_MS = 30_000;
const GIT_DIFF_CAP = 40_000;

// The example skill's attribution footer for AI-assisted commits. git_commit
// appends it if the model's message omits it, so the convention holds.
const ATTRIBUTION = "Co-Authored-By: Claude Code <noreply@anthropic.com>";

/** Text `git_status` returns for the REPL and the tool. */
export async function gitStatusText(base: string): Promise<string> {
  const s = await defaultExec("git status --porcelain", base, GIT_TIMEOUT_MS);
  if (s.code !== 0) return "not a git repo: " + tail(s.output, 200);
  const lines = s.output.split("\n").filter((l) => l !== "");
  if (lines.length === 0) return "working tree clean";
  return lines.join("\n");
}

/** Text `git_diff` returns: a `--stat` summary followed by the full diff. */
export async function gitDiffText(base: string): Promise<string> {
  const stat = await defaultExec("git diff --stat", base, GIT_TIMEOUT_MS);
  const diff = await defaultExec("git diff", base, GIT_TIMEOUT_MS);
  if (diff.code !== 0) return "git diff failed: " + tail(diff.output, 200);
  let out = "";
  if (stat.code === 0 && stat.output.trim() !== "") out += stat.output + "\n";
  out += diff.output;
  if (out.length > GIT_DIFF_CAP) {
    const keep = GIT_DIFF_CAP / 2;
    out =
      out.slice(0, keep) +
      "\n\n[… " + (out.length - GIT_DIFF_CAP) + " chars elided …]\n\n" +
      out.slice(out.length - keep);
  }
  return out.trim();
}

/** The client-changed files this session, relative to `base`; `[]` if not a repo. */
async function clientChangedPaths(base: string): Promise<string[]> {
  const snap = await loadSnapshot(base);
  const current = await porcelainPaths(defaultExec, base);
  if (current === null) return [];
  const rel = new Set(Object.keys(snap.entries).map((p) => relative(base, p)));
  return current.filter((p) => rel.has(p)).sort();
}

/**
 * Model-facing git system text: commits are gated on an explicit user request
 * and follow the example skill's message conventions; the client never pushes,
 * resets, force-pushes, or rewrites history.
 */
export function gitSystemBlock(): string {
  return (
    "## Git (chat)\n" +
    "- `git_status` and `git_diff` are read-only; use them to inspect the working " +
    "tree before editing and before committing.\n" +
    "- `git_commit` commits **only the files this session changed** with the file " +
    "tools (pre-existing dirty/untracked files are left alone). Call it only when " +
    "the user **explicitly asks you to commit** (e.g. 'commit the changes'); otherwise " +
    "finish the work and ask.\n" +
    "- Commit-message conventions (see the `example` skill): imperative subject under " +
    "50 chars with a `<area>:` scope prefix (client / server / docs); optional body " +
    "explaining *why*, imperative, ~72-col wrapped. The client appends the attribution " +
    "footer automatically if you omit it.\n" +
    "- Never push, reset, force-push, or rewrite history — the client's git tools " +
    "have none of those. If the user asks for one, tell them it isn't available here."
  );
}

/**
 * Router for the git tools. Throws model-actionable errors (fed back to the
 * model by `runAgentTurn` as `ERROR calling <name>: <message>`); otherwise
 * returns the MCP `CallToolResult` shape.
 *
 * @param prompt the current turn's user text; used to gate `git_commit` on an
 *   explicit commit request (see `COMMIT_REQUEST_RE`).
 */
export async function callGitTool(
  base: string,
  name: string,
  args: Record<string, unknown>,
  prompt: string,
): Promise<CallToolResult> {
  const ok = (t: string): CallToolResult =>
    ({ isError: false, content: [{ type: "text", text: t }] });
  switch (name) {
    case "git_status":
      return ok(await gitStatusText(base));
    case "git_diff":
      return ok(await gitDiffText(base));
    case "git_commit": {
      const message = String(args.message ?? "").trim();
      if (message === "") throw new Error("`message` is required for git_commit");
      if (!COMMIT_REQUEST_RE.test(prompt)) {
        throw new Error(
          "git_commit is only available when the user explicitly asks for a commit " +
          "on this turn (e.g. 'commit the changes'); otherwise finish the work and " +
          "ask the user to confirm.",
        );
      }
      const files = await clientChangedPaths(base);
      if (files.length === 0) {
        return ok(
          "nothing to commit: no files this session changed are dirty in git " +
            "(see git_status).",
        );
      }
      const full =
        message.endsWith(ATTRIBUTION) ? message : message + "\n\n" + ATTRIBUTION;
      const res = await commitScoped(defaultExec, base, files, full);
      return ok(res);
    }
    default:
      throw new Error("unknown git tool " + JSON.stringify(name));
  }
}

/** The OpenAI function-call schemas for the client's git tools. */
export function gitTools(): OpenAiFunctionTool[] {
  const repo =
    "Works on the git repo that the launch directory is in. If the launch " +
    "directory is not a git repo the tool reports that plainly instead of " +
    "erroring.";
  return [
    {
      type: "function",
      function: {
        name: "git_status",
        description:
          "Return the repo's current git status (modified / new / deleted / " +
          "staged) in human-readable porcelain form. Read-only; safe to call at " +
          "any time. Use it to see what is changed in the working tree before " +
          "editing and before committing. " + repo,
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "git_diff",
        description:
          "Return the working-tree diff: a `--stat` summary of the changed " +
          "files plus the full unified diff. Read-only. Use it to review exactly " +
          "what will be committed before calling `git_commit`. Very long diffs are " +
          "truncated (head + tail shown) so the transcript stays bounded. " + repo,
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "git_commit",
        description:
          "Commit the files changed by *this session* to git. Stages exactly the " +
          "files the client's file tools modified/created/deleted in this session " +
          "and leaves pre-existing dirty or untracked files alone. Only call it " +
          "when the user explicitly asks you to commit (e.g. 'commit the changes'); " +
          "otherwise finish the work and ask the user. The `message` argument is " +
          "the commit message (imperative subject under 50 chars with a `<area>:` " +
          "scope, optional body). If you omit the attribution footer the client " +
          "appends 'Co-Authored-By: Claude Code <noreply@anthropic.com>' automatically. " +
          repo,
        parameters: {
          type: "object",
          properties: {
            message: {
              type: "string",
              description:
                "the commit message: imperative subject under 50 chars (e.g. " +
                "'client: add git-aware commit'), optionally followed by an " +
                "explaining body. The client appends the attribution footer if you " +
                "omit it.",
            },
          },
          required: ["message"],
        },
      },
    },
  ];
}
