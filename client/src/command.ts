// command.ts — the opt-in, no-shell `run_command` tool for the chat agent.
//
// Extracted (and generalized) from Ralph's `run_command` machinery in
// ralph.ts. This is the single implementation both paths call:
//   - the Ralph *worker* iteration (allow-list from `SLASK_RALPH_ALLOW` /
//     `DEFAULT_ALLOW`, timeout from `SLASK_RUN_COMMAND_TIMEOUT_S`), and
//   - the normal *chat* role, which is **off by default** and enabled
//     per-workspace (see `commandEnabledInChat` / `commandOptions` below).
//
// ---------------------------------------------------------------------------
// Threat model — honest, not a hard security boundary
// ---------------------------------------------------------------------------
//
//   - **No shell.** Commands are argv-tokenized (single/double quotes, backslash
//     escapes); no `sh -c`, no pipes (`|`), no redirection (`<`, `>`, `>>`), no
//     `;`, no `&&`/`||`/`&`. One program per call, run directly.
//   - **Allow-listed programs only.** `argv[0]` must be in the allow-list (a
//     bare program name; absolute/relative paths will not match a bare-name
//     allow-list). The allow-list is a *convenience* boundary, NOT a sandbox:
//     allow-listed tools such as `npm`, `pnpm`, `npx`, `git`, `tsc` and `make`
//     invoke the project's OWN code — package.json scripts, postinstall/prestart
//     hooks, `.git` hooks, Makefiles — so they can read/write the filesystem
//     beyond what their arguments say. Treat the allow-list as a guardrail
//     against typos and against arbitrary executables, not as defense against
//     a compromised or malicious project.
//   - **Best-effort workspace confinement.** The child runs with `cwd = base`.
//     There is no escape via the executable itself (bare-name allow-list), but
//     a permitted tool can still touch files inside or outside `base` through
//     its own logic.
//   - **Time- and output-bounded.** The process is SIGKILL'd after `timeoutS`
//     and output is tail-capped, so a hung or spewing command cannot hang the
//     chat or blow up the transcript.
//   - **Off by default for chat.** Enabled only by an explicit workspace
//     opt-in (`.slask/command.enabled`, or `SLASK_COMMAND_ENABLED=true`). A
//     disabled call returns a model-actionable error that explicitly tells the
//     model NOT to claim verification passed.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, OpenAiFunctionTool } from "./types.js";

// ---------------------------------------------------------------------------
// Constants (moved verbatim from ralph.ts, plus chat-side defaults)
// ---------------------------------------------------------------------------

/** Default allow-list (bare program names only). Moved from ralph.ts. */
export const DEFAULT_ALLOW = [
    "git", "npm", "pnpm", "npx", "node", "tsc", "cargo", "python3", "make", "ls", "cat", "pwd",
];

/** Default per-command timeout for CHAT, in seconds (env/file can override). */
const DEFAULT_COMMAND_TIMEOUT_S = 300;

/** Token indicating a shell was intended; ANY of these in argv is rejected. */
export const SHELL_TOKENS = new Set(["&&", "||", "|", ";", ">", ">>", "<", "&"]);

// Unquoted single characters that are shell metacharacters. Multi-char tokens
// (&&, ||, >>) are formed by pairing one with a matching following character.
function isShellMeta(ch: string): boolean {
  return ch === ";" || ch === "&" || ch === "|" || ch === ">" || ch === "<";
}

/**
 * Split a command line into argv (single/double quotes, backslash escapes).
 * Moved from ralph.ts and extended: unquoted shell metacharacters (e.g. the
 * trailing ";" of "ls;") are flushed out of the current word and emitted as
 * their own argv token, so runCommandNoShell's shell check catches them even
 * when they are attached to the preceding token.
 */
export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else if (ch === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (isShellMeta(ch)) {
      // Unquoted shell metacharacter: flush the current word and emit the
      // metacharacter as its own argv token (two chars when it is the head
      // of &&, || or >>). This is what lets "ls;" be rejected as a shell
      // construct rather than as an unknown program "ls;".
      if (cur !== "") out.push(cur);
      cur = "";
      has = false;
      const two = line[i + 1];
      let token = ch;
      if (
        (ch === "&" && two === "&") ||
        (ch === "|" && two === "|") ||
        (ch === ">" && two === ">")
      ) {
        token = ch + two;
        i++;
      }
      out.push(token);
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new Error("unterminated quote in command");
  if (has || cur) out.push(cur);
  return out;
}

/** Local copy of ralph.ts's `tail` (ralph keeps its own; this is self-contained). */
function tail(s: string, n = 1500): string {
  const t = s.trim();
  return t.length > n ? "…" + t.slice(-n) : t;
}

// ---------------------------------------------------------------------------
// Role detection
// ---------------------------------------------------------------------------

type Role = "chat" | "worker" | "checker" | "splitter";

/**
 * Same logic as ralph.ts `ralphRole()`, inlined to keep command.ts a
 * self-contained module (no import back into ralph.ts, which imports this).
 */
function commandRole(): Role {
  if (!process.env.SLASK_RALPH_DIR) return "chat";
  const r = process.env.SLASK_RALPH_ROLE;
  return r === "checker" || r === "splitter" ? r : "worker";
}

// ---------------------------------------------------------------------------
// Chat opt-in + options
// ---------------------------------------------------------------------------

/** Path of the per-workspace opt-in file. */
export function commandEnabledFile(base: string): string {
  return join(base, ".slask", "command.enabled");
}

/**
 * Is command execution ON for the chat role in this workspace?
 * On if `SLASK_COMMAND_ENABLED === "true"` OR `<base>/.slask/command.enabled`
 * exists (fresh chats are OFF).
 */
export function commandEnabledInChat(base: string): boolean {
  return process.env.SLASK_COMMAND_ENABLED === "true" || existsSync(commandEnabledFile(base));
}

export interface CommandOptions {
  enabled: boolean;
  /** Bare program names the model may run as argv[0]. */
  allow: string[];
  /** Per-command timeout in seconds. */
  timeoutS: number;
}

/**
 * Chat-side options. The opt-in file may carry JSON `{"allow":[...],"timeout":n}`
 * to customize the allow-list/timeout; env `SLASK_COMMAND_ALLOW` /
 * `SLASK_COMMAND_TIMEOUT_S` override (strongest). Absent → defaults.
 */
export async function commandOptions(base: string): Promise<CommandOptions> {
  let allow = DEFAULT_ALLOW;
  let timeoutS = DEFAULT_COMMAND_TIMEOUT_S;

  const file = commandEnabledFile(base);
  if (existsSync(file)) {
    let raw = "";
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      raw = "";
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { allow?: unknown; timeout?: unknown };
        if (Array.isArray(parsed.allow) && parsed.allow.length > 0) {
          allow = parsed.allow.filter((a) => typeof a === "string" && a.length > 0);
        }
        const t = Number.parseInt(String(parsed.timeout ?? ""), 10);
        if (t > 0) timeoutS = t;
      } catch {
        /* malformed JSON in the opt-in file → fall back to defaults (stays enabled) */
      }
    }
  }

  const envAllow = process.env.SLASK_COMMAND_ALLOW;
  if (envAllow) allow = envAllow.split(",").filter(Boolean);
  const envTimeout = Number.parseInt(process.env.SLASK_COMMAND_TIMEOUT_S ?? "", 10);
  if (envTimeout > 0) timeoutS = envTimeout;

  return { enabled: commandEnabledInChat(base), allow, timeoutS };
}

// ---------------------------------------------------------------------------
// The hardened runner (shared by chat and worker)
// ---------------------------------------------------------------------------

/**
 * Single shared implementation of the no-shell runner. Returns EXACTLY the
 * same string format Ralph's `run_command` used (so existing tests and worker
 * behavior are byte-identical):
 *
 *   "exit <code>"   or   "timed out after <s>s"
 *   optionally followed by "\n<body>", where <body> is the tail-capped output.
 */
async function runCommandNoShell(
  base: string,
  commandLine: string,
  opts: { allow: string[]; timeoutS: number },
): Promise<string> {
  const argv = tokenize(commandLine);
  if (argv.length === 0) throw new Error("`command` is empty");
  const bad = argv.find((a) => SHELL_TOKENS.has(a));
  if (bad) {
    throw new Error(`there is no shell: "${bad}" is not supported — run one command per call`);
  }
  if (!opts.allow.includes(argv[0])) {
    throw new Error(`command "${argv[0]}" is not allowed (allowed: ${opts.allow.join(", ")})`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: base, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const sink = (b: Buffer) => {
      output += b.toString("utf8");
      if (output.length > 200_000) output = output.slice(-100_000);
    };
    child.stdout.on("data", sink);
    child.stderr.on("data", sink);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutS * 1000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`could not run ${argv[0]}: ${e.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const body = tail(output, 32_000);
      resolve(
        `${timedOut ? `timed out after ${opts.timeoutS}s` : `exit ${code}`}${body ? `\n${body}` : ""}`,
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Tool schema / tools / system block (chat only; workers keep ralphTools')
// ---------------------------------------------------------------------------

export const COMMAND_TOOL_NAMES = ["run_command"];

function commandProp(): { type: "object"; properties: { command: { type: string } }; required: string[] } {
  return {
    type: "object",
    properties: { command: { type: "string" } },
    required: ["command"],
  };
}

export function runCommandToolSchema(): OpenAiFunctionTool {
  return {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run ONE allow-listed command (no shell: argv only — no pipes, '&&', or redirection) " +
        "in the project directory; returns the exit code and the bounded output. " +
        "Chat only, and only when command execution is enabled for this workspace.",
      parameters: commandProp(),
    },
  };
}

/**
 * Tools offered to the CHAT role when command execution is enabled.
 * The Ralph worker gets `run_command` from `ralphTools()` (unaffected); this is
 * the chat-side gate.
 */
export function commandTools(base: string): OpenAiFunctionTool[] {
  if (commandRole() !== "chat" || !commandEnabledInChat(base)) return [];
  return [runCommandToolSchema()];
}

/** System-prompt paragraph (chat, enabled only; "" otherwise). */
export function commandSystemBlock(base: string): string {
  if (commandRole() !== "chat" || !commandEnabledInChat(base)) return "";
  const b = base;
  return (
    `\n\nCommand execution: the built-in \`run_command\` tool is enabled in this workspace and ` +
    "lets you run one allow-listed command (no shell — argv only; no pipes, `&&`, or redirection) " +
    "in the project directory to run build / typecheck / test checks. It is bounded by a timeout " +
    "and an output cap, and returns the exit code plus (tail-capped) output. The allow-list is a " +
    "convenience guardrail, not a sandbox (npm / npx / git can run project scripts). To run a " +
    "check, use it and report passed only when the exit code is 0. Configuration lives in " +
    `${b}/.slask/command.enabled` + " (JSON `{\"allow\":[...],\"timeout\":n}`) or the " +
    "env vars SLASK_COMMAND_ALLOW / SLASK_COMMAND_TIMEOUT_S."
  );
}

// ---------------------------------------------------------------------------
// Unified handler (called from the agent loop router and by tests)
// ---------------------------------------------------------------------------

const text = (t: string): CallToolResult => ({ isError: false, content: [{ type: "text", text: t }] });
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/**
 * Model-actionable error returned when chat command execution is off. Tells the
 * model exactly how to enable it and — critically — that it must NOT claim a check
 * passed until it actually runs.
 */
function disabledMessage(base: string): string {
  return (
    `run_command is OFF in this workspace, so I cannot execute code checks here.\n` +
    `To enable it: create \`${commandEnabledFile(base)}\` (run \`mkdir -p .slask\` first; the file ` +
    "may be empty, or hold JSON like {\"allow\":[\"git\",\"npm\"],\"timeout\":60}) and restart this chat, " +
    "or set SLASK_COMMAND_ENABLED=true.\n" +
    `Until then do NOT report a check as passed — say "Verification: not run" and ` +
    "run `npm run build && npm test` to confirm."
  );
}

/**
 * Unified `run_command` handler. Routed from the agent loop for both the opted-in
 * chat role and the Ralph worker role; also the public entry point used by tests.
 */
export async function callCommandTool(
  base: string,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  if (name !== "run_command") throw new Error(`unknown command tool ${name}`);
  const role = commandRole();
  const cmd = str(args.command);

  if (role === "chat") {
    const opts = await commandOptions(base);
    if (!opts.enabled) throw new Error(disabledMessage(base));
    return text(
      await runCommandNoShell(base, cmd, { allow: opts.allow, timeoutS: opts.timeoutS }),
    );
  }

  if (role === "worker") {
    // Mirror Ralph's original run_command env-driven config exactly.
    const allow = (process.env.SLASK_RALPH_ALLOW ?? DEFAULT_ALLOW.join(","))
      .split(",")
      .filter(Boolean);
    const timeoutS = Number.parseInt(process.env.SLASK_RUN_COMMAND_TIMEOUT_S ?? "", 10) || 300;
    return text(
      await runCommandNoShell(base, cmd, { allow, timeoutS }),
    );
  }

  throw new Error(
    "run_command is not available in this role (only the Ralph worker and an opted-in chat may run commands)",
  );
}
