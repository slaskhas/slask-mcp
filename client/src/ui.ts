// ui.ts — the line-based chat REPL for slask-mcp.
//
// Wraps one or more MCP servers (already connected by cli.ts via servers.ts)
// with the OpenAI agent loop (agent.ts): the user types natural language, the
// model decides which MCP tools to call, the client executes them, results feed
// back, and a final answer is printed. Non-streaming, with a small `thinking…`
// spinner and a dependency-free color/ANSI helper. Built on node:readline only
// (no TUI lib). `runOneShot` runs a single agent turn for a prompt and exits,
// used by the `--prompt` flag.
//
// REPL commands: /help /h  /tools /t  /skills /s  /reset /clear /c  /compact /summarize  /budget  /profile  /snapshot  /undo  /status /diff /verify  /schedule add|list|rm  /ralph  /jobs  /quit /exit /q

import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { relative } from "node:path";

import { OpenAI } from "openai";
import { printTools } from "./client.js";
import { closeAll, callToolBy, openAiTools } from "./servers.js";
import {
  DEFAULT_API_BASE,
  DEFAULT_MODEL,
  SYSTEM_PROMPT,
  AgentTurnError,
  createOpenAiClient,
  envInt,
  MAX_TOOL_ITERATIONS,
  mcpToolsToOpenai,
  runAgentTurn,
  stripReasoning,
} from "./agent.js";
import { planningSystemBlock, readPlanFile, resolveContextBudget, sessionStateBlock } from "./context.js";
import { listModelSelections, resolveModel } from "./models.js";
import { PASTE_OFF, PASTE_ON, PasteBuffer, installPasteGuard } from "./paste.js";
import {
  callHostShellTool,
  hostShellSystemBlock,
  hostShellTool,
  resolveFolders,
  type ConfirmFn,
} from "./hostshell.js";
import { saveState } from "./state.js";
import { PROFILE_NAMES, filterToolsByProfile, type ToolProfile } from "./profiles.js";
import { JOB_TOOL_NAMES, callJobTool, createJobsRuntime, jobSystemBlock, jobToolsFor, jobsCommandText, takeJobNotice, type JobsRuntime, type JobsRuntimeOptions } from "./job-tools.js";
import {
  checkpointSystemBlock,
  clearCheckpoint,
  restoreCheckpoint,
  saveCheckpoint,
} from "./checkpoint.js";
import { clearSnapshot, loadSnapshot, restoreSnapshot } from "./snapshot.js";
import type {
  CallToolResult,
  ConversationMessage,
  OpenAiFunctionTool,
  Registry,
  ToolCallRecord,
} from "./types.js";
import {
  discoverAllSkills,
  invokeSkill,
  runSkillScript,
  runScriptTool,
  skillSystemBlock,
  skillTool,
} from "./skills.js";
import type { Skill } from "./skills.js";
import {
  FILE_TOOL_NAMES,
  callFileTool,
  fileSystemBlock,
  fileTools,
  resetFileState,
} from "./files.js";
import {
  SANDBOX_TOOL_NAMES,
  callSandboxTool,
  sandboxSystemBlock,
  sandboxTool,
} from "./sandbox.js";
import {
  addJob,
  classifyScheduleArg,
  listJobs,
  removeJob,
  SCHEDULE_TOOL_NAMES,
  callScheduleTool,
  scheduleSystemBlock,
  scheduleTools,
} from "./schedule.js";
import {
  RALPH_TOOL_NAMES,
  callRalphTool,
  guardFileCall,
  requiredToolsForRole,
  restrictToolsForRole,
  roleMayCall,
  parseRalphCmd,
  ralphSystemBlock,
  ralphTools,
  runRalphRepl,
} from "./ralph.js";
import {
  COMMAND_TOOL_NAMES,
  callCommandTool,
  commandSystemBlock,
  commandTools,
} from "./command.js";
import {
  SUBAGENT_TOOL_NAME,
  runSubagent,
  subagentSystemBlock,
  subagentTool,
} from "./subagent.js";
import {
  GIT_TOOL_NAMES,
  callGitTool,
  gitSystemBlock,
  gitDiffText,
  gitStatusText,
  gitTools,
} from "./git.js";
import {
  checkCommands,
  computeVerificationState,
  isCodingTurn,
  verificationSystemBlock,
  type VerifyEvent,
  type VerificationState,
} from "./verify.js";
import { logSessionTurn } from "./session-log.js";

// ---------------------------------------------------------------------------
// colors (tiny dependency-free ANSI helper)
// ---------------------------------------------------------------------------
const PALETTE = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  blue: "\x1b[34m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
} as const satisfies Record<string, string>;

const COLOR_ENABLED = process.stdout.isTTY && !("NO_COLOR" in process.env);
const color = (name: keyof typeof PALETTE, s: string) =>
  COLOR_ENABLED ? `${PALETTE[name]}${s}${PALETTE.reset}` : s;
const PROMPT = color("cyan", "slask-agent > ");

// ---------------------------------------------------------------------------
// spinner (exported so tests can drive `runTurn` against a captured stream)
// ---------------------------------------------------------------------------
const FRAMES = [
  "▋",
  "▙",
  "▹",
  "▸",
  "▼",
  "▴",
  "◦",
  "◧",
  "◇",
  "●",
] as const;

export class Spinner {
  out: Writable;
  timer: ReturnType<typeof setInterval> | null;
  label: string;
  i: number;

  constructor(out: Writable = process.stdout) {
    this.out = out;
    this.timer = null;
    this.label = "";
    this.i = 0;
  }

  start(label: string = "thinking…") {
    // No animation when output is not a terminal (logs, pipes, scheduler and
    // Ralph children): the repainted frames would bloat and garble the log.
    if (!(this.out as { isTTY?: boolean }).isTTY) return;
    if (this.timer) return;
    this.label = label;
    this.i = 0;
    this.out.write(`\r${FRAMES[0]} ${label}`);
    this.timer = setInterval(() => {
      this.i = (this.i + 1) % FRAMES.length;
      this.out.write(`\r${FRAMES[this.i]} ${label}`);
    }, 80);
  }

  // clear the spinner line and leave the cursor at its start
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    } else if (!(this.out as { isTTY?: boolean }).isTTY) {
      return;
    }
    this.out.write(`\r${" ".repeat(this.padWidth() + 4)}\r`);
  }

  // clear the spinner line and move to a fresh line below it
  stopDown() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    } else if (!(this.out as { isTTY?: boolean }).isTTY) {
      return;
    }
    this.out.write(`\r${" ".repeat(this.padWidth() + 4)}\r\n`);
  }

  padWidth(): number {
    return this.label ? this.label.length : 0;
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
function die(msg: string): never {
  console.error(color("red", `\n✖ ${msg}`));
  process.exit(1);
}

const REPLY_HELP = [
  "REPL commands:",
  "  /help     show this help",
  "  /tools    list all tools (across every connected server)",
  "  /skills   list local skills (./skills/)",
  "  /reset    clear the conversation history",
  "  /compact  summarize the conversation so far, reclaiming context",
  "  /plan     view the in-chat plan file (.slask-state/plan.md, created for big/planning tasks)",
  "  /snapshot list the files the client has tracked in its undo snapshot",
  "  /undo     revert the client's tracked file changes (restores originals, deletes new files)",
  "  /status   show the workspace's git status (modified / untracked / deleted)",
  "  /diff     show the working-tree git diff (--stat summary + full diff)",
  "  /verify   the last coding turn's Verification (client) state",
  "  /model    switch the active model to a catalog model (/model <provider/id>; bare /model lists them)",
  "  /budget set the per-turn tool cap (/budget <N>; bare shows the current cap)",
  "  /verbose show or hide the tool-call trace (/verbose on|off; bare shows the state)",
  "  /profile pick the tool profile for small models (core|research|code|all; bare lists + current)",
  "  /sandbox  run_shell in Docker (on, default) or on this machine (off: asks before each command, in the given folders)",
  "  /schedule manage scheduled jobs (add/list/rm)",
  "  /ralph    plan/run autonomous Ralph loops (coding or research); /ralph alone for help",
  "  /jobs     background agent jobs: list them, /jobs <id> for one job's status and result, /jobs cancel <id>",
  "  /quit     (or /exit, /q) leave the REPL — or press Ctrl+C twice (a turn " +
  " in flight is aborted on the first press, then the REPL exits on the second)",
  "",
  "Tip: while typing a slash command, press Tab to auto-complete;",
  "press Tab again for the full list of available commands.",
  "",
  "Otherwise, just type a request. Examples:",
  "  what time is it?",
  "  echo the word hello",
  "  which tools can I use?",
].join("\n");

// ---------------------------------------------------------------------------
// /schedule — manage the scheduled-job file (add/list/rm) from the REPL.
// ---------------------------------------------------------------------------
const SCHEDULE_HELP = [
  "  /schedule add [at] <min hour dom month dow> <prompt...>   add a recurring job (5-field cron)",
  "  /schedule add [at] <ISO-date/time> <prompt...>            add a one-shot job " +
  "  (space-free ISO, e.g. 2026-10-20T09:30:00Z; optional leading `at` ignored)",
  "  /schedule list                                       list jobs (id, schedule, prompt, last run/status)",
  "  /schedule rm <id>                                    remove a job by id or unique prefix",
].join("\n");

type ScheduleParse =
  | { kind: "help" }
  | { kind: "add"; expr?: string; at?: string; prompt: string }
  | { kind: "list" }
  | { kind: "rm"; ref: string }
  | { kind: "error"; message: string };

// Parse a "/schedule" REPL line into a structured command, or null if the first
// (lower-cased) token is not exactly "/schedule". For a recurring job the cron
// expression is the first 5 whitespace-separated fields (matching the CLI's 5-field
// convention); everything after field 5 is the prompt (case preserved). For a
// one-shot job the first field after "add" must be a space-free ISO date/time
// (parsed via classifyScheduleArg); everything after it is the prompt. The REPL
// has no shell tokenization, so the line is parsed here.
export function parseScheduleCmd(line: string): ScheduleParse | null {
  const parts = line.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts[0].toLowerCase() !== "/schedule") return null;
  if (parts.length === 1) return { kind: "help" };
  const sub = parts[1].toLowerCase();
  if (sub === "add") {
    const rest = parts.slice(2);
    const usage =
      "usage: /schedule add [at] <min hour dom month dow> <prompt...> (5 cron " +
      "fields, then the prompt) — or add [at] <ISO-date/time> <prompt...> for a " +
      "one-shot job (space-free, e.g. 2026-10-20T09:30:00Z; optional leading " +
      "`at` is ignored)";
    if (rest.length === 0) {
      return { kind: "error", message: usage };
    }
    // An optional literal `at` is a readability keyword before a one-shot:
    // it is ignored and just shifts the schedule/prompt one slot right.
    const atKeyword = rest[0].toLowerCase() === "at";
    const scheduleIdx = atKeyword ? 1 : 0;
    const promptIdx = atKeyword ? 2 : 1;
    // One-shot: the schedule token is a single space-free ISO date/time —
    // classifyScheduleArg returns kind:"once" only for genuine hyphenated
    // ISO dates. Everything after it is the prompt (case preserved).
    if (rest[scheduleIdx] !== undefined) {
      const first = classifyScheduleArg(rest[scheduleIdx]);
      if (first.kind === "once" && rest.length >= promptIdx + 1) {
        return {
          kind: "add",
          at: first.at,
          prompt: rest.slice(promptIdx).join(" "),
        };
      }
    }
    // Recurring: the first 5 tokens must be a 5-field cron; the rest is the prompt.
    if (rest.length < 6) {
      return { kind: "error", message: usage };
    }
    const exprCls = classifyScheduleArg(rest.slice(0, 5).join(" "));
    if (exprCls.kind !== "cron") {
      return {
        kind: "error",
        message:
          `${exprCls.kind === "error" ? exprCls.error : "unrecognized schedule"} ` +
          "— use a 5-field cron expression (e.g. 0 9 * * *) or a space-free ISO " +
          "date/time for a one-shot job",
      };
    }
    return { kind: "add", expr: exprCls.expr, prompt: rest.slice(5).join(" ") };
  }
  if (sub === "list") return { kind: "list" };
  if (sub === "rm") {
    if (parts.length < 3) {
      return { kind: "error", message: "usage: /schedule rm <id> (full id or unique prefix)" };
    }
    return { kind: "rm", ref: parts[2] };
  }
  return { kind: "help" }; // unknown subcommand -> help
}

// ---------------------------------------------------------------------------
// slash-command hints — readline's `completer` option (Tab-driven).
//
// node:readline has no live on-keystroke hint display; its completer is the
// only supported mechanism (and the only one without a TUI dependency). It
// runs on each Tab: if all candidates share a prefix that extends the typed
// word, the rest is inserted; otherwise a second Tab prints the full list.
// The completer must always return a 2-element array. `/model` completes a
// catalog `provider/id` against the loaded selection list (the `modelChoices`
// param); that list is loaded once at REPL start so the per-Tab completer can
// remain synchronous. With `modelChoices` omitted `/model` gives no hint and
// falls to the no-match default.
// ---------------------------------------------------------------------------
const SLASH_COMMANDS = [
  "help", "tools", "skills", "reset", "clear",
  "compact", "summarize", "plan", "snapshot", "undo",
  "status", "diff", "verify",
  "model", "budget", "verbose", "profile", "sandbox", "schedule", "ralph", "jobs",
  "quit", "exit",
];
// Kept in sync with parseScheduleCmd (below) and the /schedule help text.
const SCHEDULE_SUBCOMMANDS = ["add", "list", "rm"];
// Kept in sync with parseRalphCmd in ralph.ts.
const RALPH_SUBCOMMANDS = [
  "add", "check", "init", "list", "plan", "reopen", "report", "spec", "split", "start", "status", "stop",
];

export function slashCompletions(
  line: string,
  modelChoices?: readonly string[],
): [string[], string] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("/")) return [[], ""];
  const parts = trimmed.split(/\s+/).filter(Boolean);
  const first = parts[0];
  const last = parts[parts.length - 1];
  const lowerFirst = first.toLowerCase();

  let candidates: string[];
  let completeOn: string;
  if (parts.length === 1) {
    candidates = SLASH_COMMANDS;
    // Strip the slash from completeOn so readline's replace branch never
    // rewrites the leading `/` of the line.
    completeOn = first.replace(/^\//, "");
  } else if (lowerFirst === "/schedule") {
    candidates = SCHEDULE_SUBCOMMANDS;
    completeOn = last;
  } else if (lowerFirst === "/model" && modelChoices !== undefined) {
    // `/model` completes a catalog `provider/id`. The loaded selection list is
    // passed in so this stays synchronous (readline's completer must run per
    // Tab, not await).
    candidates = [...modelChoices];
    completeOn = last;
  } else if (lowerFirst === "/ralph") {
    candidates = RALPH_SUBCOMMANDS;
    completeOn = last;
  } else if (lowerFirst === "/profile") {
    candidates = PROFILE_NAMES;
    completeOn = last;
  } else if (lowerFirst === "/sandbox") {
    candidates = ["on", "off"];
    completeOn = last;
  } else {
    return [[], ""];
  }

  const q = completeOn.toLowerCase();
  const hits = candidates.filter((c) => c.startsWith(q));
  // No hit → fall back to the full set so a second Tab still shows a hint.
  return [hits.length ? hits : candidates, completeOn];
}

// ---------------------------------------------------------------------------
// shared chat setup (used by the REPL and by one-shot runs)
// ---------------------------------------------------------------------------
export interface ChatState {
  openai: InstanceType<typeof OpenAI>;
  openaiTools: OpenAiFunctionTool[];
  skills: Skill[];
  registry: Registry;
  /** The `model:` value sent to the API (the catalog entry's `name`). */
  model: string;
  /** The `provider/id` selection that produced this model (shown in the banner). */
  selection?: string;
  base: string | null;
  /**
   * The model's declared output-capability ceiling (its `maxTokens`). Used by
   * `runAgentTurn`: with no `SLASK_MAX_TOKENS` env knob set it becomes the
   * completion cap; with the knob set it only acts as an upper bound on it.
   */
  maxTokens?: number;
  /**
   * The model's declared context window in tokens. `runTurn` derives a
   * conservative per-turn context/result budget from it (`resolveContextBudget`);
   * re-set on `/model` switch.
   */
  contextWindow?: number;
  /**
   * Per-turn tool round-trip cap for this session, set by `/budget <N>`.
   * When `undefined`, turns fall back to the `SLASK_MAX_TOOL_ITERATIONS` env knob
   * / default.
   */
  maxToolIterations?: number;
  /** Show the `▸ tool(args)` trace during a turn; `/verbose off` sets false. Default (undefined) = shown. */
  showTools?: boolean;
  baseDir: string;
  /**
   * The verification state computed for the most recent coding turn
   * (`computeVerificationState`); surfaced by `/verify`. `undefined` until a
   * turn has been coding-relevant.
   */
  lastVerification?: VerificationState;
  /**
   * The active tool profile (set by `/profile`); trims the local tool list sent
   * to the model so small models don't pay for irrelevant schemas. `undefined`
   * = no filtering (the current default).
   */
  toolProfile?: ToolProfile;
  /** Background-job runtime (interactive REPL at level 2 or 3 only). Undefined = no job tools. */
  jobs?: JobsRuntime;
  /**
   * Designated folders when the sandbox is off (`/sandbox off`); `undefined` =
   * sandbox on (Docker). Not persisted: each launch starts with the sandbox on.
   */
  sandboxOff?: string[];
}

// Open the OpenAI client, build the MCP tool list, and discover local skills
// (best-effort, like the mcp.json servers). Per-server connection warnings are
// printed once by the caller (cli.ts) before dispatch, so this layer does not
// re-emit them. An `openai` client can be injected (optional seam) so callers
// that don't need a real model (tests) can skip the real `OpenAI` constructor.
async function buildChatState(options: {
  registry: Registry;
  model: string;
  base?: string | null;
  apiKey?: string | null;
  maxTokens?: number;
  selection?: string;
  contextWindow?: number;
  openai?: InstanceType<typeof OpenAI>;
  toolProfile?: ToolProfile;
}): Promise<ChatState> {
  const { registry, model } = options;
  const base = options.base ?? null;
  const apiKey = options.apiKey ?? null;

  let openai: InstanceType<typeof OpenAI>;
  if (options.openai !== undefined) {
    openai = options.openai;
  } else {
    try {
      openai = createOpenAiClient({ base, apiKey });
    } catch (e) {
      die(e instanceof Error ? e.message : String(e));
    }
  }

  const openaiTools = mcpToolsToOpenai(openAiTools(registry));

  let skills: Skill[] = [];
  try {
    skills = await discoverAllSkills(process.cwd());
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(color("red", `  ⚠ could not discover local skills: ${msg}`));
  }

  return {
    openai,
    openaiTools,
    skills,
    registry,
    model,
    selection: options.selection,
    base,
    maxTokens: options.maxTokens,
    contextWindow: options.contextWindow,
    baseDir: process.cwd(),
    toolProfile: options.toolProfile,
  };
}

// Switch the live agent to another catalog model. Resolves the selection,
// recreates the OpenAI client against the resolved endpoint/key (a different
// provider changes base + key), and applies the new name, selection, and output
// capability ceiling to `state`. The MCP tool list and discovered skills are
// independent of the model, so they are left untouched.
//
// Throws on an unknown/ambiguous selection or an unresolvable client config —
// the caller (the REPL) catches it, reports, and leaves `state` untouched
// (the previous model stays active).
export async function switchModel(
  state: ChatState,
  selection: string,
): Promise<void> {
  const resolved = await resolveModel(process.cwd(), { selection });
  const openai = createOpenAiClient({
    base: resolved.baseUrl,
    apiKey: resolved.apiKey,
  });
  state.openai = openai;
  state.model = resolved.name;
  state.selection = resolved.selection;
  state.base = resolved.baseUrl;
  state.maxTokens = resolved.maxTokens;
  state.contextWindow = resolved.contextWindow;
}

// Print the startup banner. `interactive` controls the trailing "type a
// request" hint (shown only in the REPL).
export function printBanner(state: ChatState, interactive: boolean): void {
  const effectiveBase = state.base ?? process.env.API_BASE ?? DEFAULT_API_BASE;
  console.log(color("bold", "\nslask-mcp agent\n"));
  for (const v of state.registry.keyedViews) {
    console.log(`  server : ${color("cyan", v.name)} (${v.kind}) ${v.address}`);
  }
  if (state.registry.keyedViews.length === 0) {
    console.log(`  server : ${color("dim", "(none reached)")}`);
  }
  const modelLabel =
    state.selection !== undefined
      ? `${state.selection} (${state.model})`
      : state.model;
  console.log(`  model  : ${color("cyan", modelLabel)}`);
  if (state.jobs) {
    console.log(`  jobs   : level ${state.jobs.level}, background model ${color("cyan", state.jobs.modelLabel())}`);
  }
  console.log(`  api    : ${color("cyan", effectiveBase)}`);
  // MCP tools (namespaced per server), the built-in file tools, and local-skill
  // tools all show here so the user sees every callable name up front.
  const allToolNames = [
    ...state.openaiTools.map((t) => t.function.name),
    ...FILE_TOOL_NAMES,
    ...SANDBOX_TOOL_NAMES,
    ...SCHEDULE_TOOL_NAMES,
    ...GIT_TOOL_NAMES,
    ...ralphTools().map((t) => t.function.name),
    ...state.skills.map((s) => s.name),
  ];
  console.log(
    `  tools  : ${color(
      "cyan",
      allToolNames.length ? allToolNames.join(", ") : "(none)"
    )}`
  );
  if (state.skills.length > 0) {
    console.log(
      `  skills : ${color(
        "cyan",
        state.skills
          .map((s) =>
            s.scripts.length
              ? `${s.name} [${s.scripts.join(", ")}]`
              : s.name
          )
          .join(", ")
      )}`
    );
  }
  if (interactive) {
    console.log(
      color(
        "dim",
        "\nType a request (e.g. 'what time is it?') or /help for commands. " +
        "Press Tab while typing a slash command for hints.\n"
      )
    );
  }
}

// The checkpoint hooks the REPL passes into each turn. All methods are optional
// and best-effort; the REPL's checkpoint writes the full in-memory transcript
// (user/assistant/tool messages, system prompt excluded) to
// `.slask-state/checkpoint.json` so a process-level death mid-turn still recovers.
// The client — not the model — owns this file.
interface TurnCheckpoint {
  /** Snapshot at turn start (includes the new user prompt). */
  start?(transcript: ConversationMessage[]): Promise<void>;
  /** Snapshot after each in-flight tool round. */
  progress?(transcript: ConversationMessage[]): Promise<void>;
  /** ok=true → clear (turn completed successfully); ok=false → keep (halted). */
  finish?(ok: boolean): Promise<void>;
}

// Collapse the `▸ tool(args)` trace: file-write payloads (`write_file` `content`,
// `patch_files` entries) and long tool results would otherwise print entire
// files to the terminal. Display only — the model keeps the full (budget-capped)
// result, and `git`/read payloads stay small.
const ARGS_CAP = 250;
const RESULT_CAP = 1500;
function collapseArgs(args: Record<string, unknown>): string {
  const json = JSON.stringify(args);
  if (json.length <= ARGS_CAP) return json;
  return json.slice(0, 128) + "…" + json.slice(-64);
}
function collapseResult(text: string): string {
  if (text.length <= RESULT_CAP) return text;
  return (
    text.slice(0, RESULT_CAP / 2) +
    "\n…(" + (text.length - RESULT_CAP) + " chars elided)\n" +
    text.slice(-RESULT_CAP / 2)
  );
}

// Run a single user turn: push the prompt, drive the agent loop (with tool
// trace), and return the final answer. Returns null on failure (the error is
// already printed) so the caller can re-prompt or exit.
export async function runTurn(
  state: ChatState,
  prompt: string,
  history: ConversationMessage[],
  spinner: Spinner,
  opts: {
    answerOnly?: boolean;
    checkpoint?: TurnCheckpoint;
    /** Abort signal (Ctrl+C). When it fires, the turn stops and the completed
     * tool work is preserved in the history. */
    abort?: AbortSignal;
    /** Optional hook fired before each tool round is recorded — lets callers
     * observe every tool call (name + result) without touching the UI. */
    onToolCall?: (rec: ToolCallRecord) => void;
    /** Asks the user to approve a host shell command (sandbox off). Absent = refuse. */
    confirmShell?: ConfirmFn;
  } = {},
): Promise<string | null> {
  const { openai, openaiTools, skills, model, baseDir } = state;
  // This repo's actual checks (from its `package.json`), used to (a) name the
  // exact check command the model should run and (b) compute the authoritative
  // `Verification (client):` state appended after the turn.
  const checks = await checkCommands(baseDir);
  const systemPrompt =
    SYSTEM_PROMPT +
    planningSystemBlock() +
    skillSystemBlock(skills) +
    fileSystemBlock() +
    (state.sandboxOff ? hostShellSystemBlock(state.sandboxOff) : sandboxSystemBlock()) +
    scheduleSystemBlock() +
    ralphSystemBlock() +
    commandSystemBlock(baseDir) +
    verificationSystemBlock(checks) +
    subagentSystemBlock() +
    jobSystemBlock(state.jobs) +
    gitSystemBlock() +
    checkpointSystemBlock();
  const allTools = restrictToolsForRole([
    ...openaiTools,
    ...fileTools(),
    state.sandboxOff ? hostShellTool(state.sandboxOff) : sandboxTool(),
    ...scheduleTools(),
    ...ralphTools(),
    ...commandTools(baseDir),
    ...gitTools(),
    ...(skills.length > 0 ? [skillTool(skills), runScriptTool(skills)] : []),
    subagentTool(),
    ...jobToolsFor(state.jobs),
  ]);
  // Profile filter: trim the local tool list to the session profile so small
  // models don't pay for irrelevant schemas. MCP tools always pass through.
  // `state.toolProfile` undefined/unknown → `filterToolsByProfile` returns the
  // full list (the current behavior, no change).
  const tools = filterToolsByProfile(
    allTools,
    state.toolProfile,
    new Set(openaiTools.map((t) => t.function.name)),
  );
  const callTool: (name: string, args: Record<string, unknown>) => Promise<CallToolResult> =
    (name, args) => {
    // Synthetic local tools (file, schedule, skill); every other name routes to
    // the originating MCP server.
    if (!roleMayCall(name)) {
      return Promise.reject(new Error(`${name} is not available in this context`));
    }
    if (FILE_TOOL_NAMES.includes(name)) {
      return callFileTool(baseDir, name, guardFileCall(baseDir, name, args));
    }
    if (SANDBOX_TOOL_NAMES.includes(name)) {
      return state.sandboxOff
        ? callHostShellTool(state.sandboxOff, baseDir, args, opts.confirmShell)
        : callSandboxTool(baseDir, name, args);
    }
    if (SCHEDULE_TOOL_NAMES.includes(name)) {
      return callScheduleTool(name, args);
    }
    if (COMMAND_TOOL_NAMES.includes(name)) {
      return callCommandTool(baseDir, name, args);
    }
    if (RALPH_TOOL_NAMES.includes(name)) {
      return callRalphTool(baseDir, name, args, state.contextWindow);
    }
    if (GIT_TOOL_NAMES.includes(name)) {
      // `commitAllowed` = the current turn's prompt explicitly asked for a commit.
      return callGitTool(baseDir, name, args, prompt);
    }
    if (name === "invoke_skill") {
      return invokeSkill(skills, String(args.name), args.file).then(
        (text) => ({ isError: false, content: [{ type: "text", text }] }),
      );
    }
    if (name === "run_skill_script") {
      return runSkillScript(skills, args);
    }
    if (name === SUBAGENT_TOOL_NAME) {
      return runSubagent(
        {
          openai,
          model,
          maxTokens: state.maxTokens,
          tools,
          callTool,
          mcpToolNames: new Set(openaiTools.map((t) => t.function.name)),
          onToolCall: opts.answerOnly || state.showTools === false ? undefined : onSubagentToolCall,
        },
        args,
      );
    }
    if (JOB_TOOL_NAMES.includes(name)) {
      if (!state.jobs) return Promise.reject(new Error(`${name} is not available in this context`));
      return Promise.resolve().then(() => callJobTool(state.jobs!, name, args));
    }
    return callToolBy(name, state.registry, args);
  };

  // Collect the turn's tool events (name + result) so we can compute the
  // authoritative `Verification (client):` state, while still printing the
  // `▸ tool(args)` trace when the user has it enabled. The wider shape
  // (with `args`) is assignable to `VerifyEvent[]` and lets the session log
  // attribute changed files.
  const toolEvents: Array<{ name: string; args: Record<string, unknown>; resultText: string }> =
    [];
  const showToolsEnabled = !opts.answerOnly && state.showTools !== false;
  const onToolCall = (rec: ToolCallRecord) => {
    opts.onToolCall?.(rec);
    toolEvents.push({ name: rec.name, args: rec.args, resultText: rec.resultText });
    if (showToolsEnabled) {
      spinner.stopDown();
      console.log(color("yellow", `  ▸ ${rec.name}(${collapseArgs(rec.args)})`));
      console.log(
        color("dim", `      ${collapseResult(rec.resultText).replace(/\n/g, "\n      ")}`)
      );
      spinner.start("thinking…");
    }
  };

  const onSubagentToolCall = (rec: ToolCallRecord) => {
    spinner.stopDown();
    console.log(color("yellow", `    ▹ ${rec.name}(${JSON.stringify(rec.args)})`));
    console.log(color("dim", `        ${rec.resultText.replace(/\n/g, "\n        ")}`));
    spinner.start("sub-agent working…");
  };

  // Jobs that finished while the REPL was idle are told to the model here, once.
  const jobNote = takeJobNotice(state.jobs);
  if (jobNote && !opts.answerOnly) console.log(color("dim", jobNote.replace(/\n/g, "\n  ")));
  const userMsg: ConversationMessage = { role: "user", content: jobNote ? `${jobNote}\n\n${prompt}` : prompt };
  spinner.start("thinking…");
  history.push(userMsg);
  // Turn-start snapshot: includes the new prompt so a death before any tool
  // call still leaves something recoverable.
  await opts.checkpoint?.start?.([...history]);
  const historyLen = history.length;
  // Budget this turn by the model's declared window (pruning + result capping are
  // ON by default; positive env knobs override). Computed per turn so a `/model`
  // switch takes effect immediately.
  const { contextChars, maxResultChars } = resolveContextBudget({
    contextWindow: state.contextWindow,
  });
  // Per-turn tool cap (same precedence as `runAgentTurn`): the REPL's runtime
  // value wins, then the `SLASK_MAX_TOOL_ITERATIONS` env knob, then the default.
  const roundsCap =
    state.maxToolIterations !== undefined &&
    Number.isInteger(state.maxToolIterations) &&
    state.maxToolIterations > 0
      ? state.maxToolIterations
      : envInt("SLASK_MAX_TOOL_ITERATIONS", MAX_TOOL_ITERATIONS);
  // This turn's authoritative verification (null until the success path computes
  // it from the tool events), used by the per-turn status line and log.
  let turnVerification: VerificationState | null = null;
  try {
    const answer = await runAgentTurn(
      {
        openai,
        model,
        systemPrompt,
        tools,
        callTool,
        requireTool: requiredToolsForRole(),
        maxTokens: state.maxTokens,
        maxIterations: state.maxToolIterations,
        contextChars,
        maxResultChars,
        abort: opts.abort,
      },
      history,
      onToolCall,
      (transcript) => opts.checkpoint?.progress?.(transcript)
    );
    spinner.stopDown();
    // Append the client-computed, authoritative verification state when this
    // turn was coding-relevant (mutated a file or ran a check). It is a *fact*
    // derived from the actual `run_command` / sandbox `run_shell` results and
    // the order of edits vs checks — so a model can never report `passed`
    // without a real zero-exit check after its last edit.
    let finalAnswer = answer;
    if (isCodingTurn(toolEvents)) {
      turnVerification = computeVerificationState(toolEvents);
      state.lastVerification = turnVerification;
      finalAnswer =
        `${answer}\nVerification (client): ${turnVerification}`;
    }
    if (!opts.answerOnly) {
      console.log(
        color(
          "dim",
          `  status · rounds ${toolEvents.length}/${roundsCap} · checks ${
            turnVerification ?? "not run"
          }`
        )
      );
    }
    // Optional audit log (opt-in via SLASK_SESSION_LOG, off by default).
    await logSessionTurn({
      prompt,
      toolEvents,
      verification: turnVerification,
      aborted: false,
    });
    history.push({ role: "assistant", content: finalAnswer });
    // Turn completed: clear the checkpoint — nothing left to recover.
    await opts.checkpoint?.finish?.(true);
    return finalAnswer;
  } catch (err) {
    spinner.stop();
    const reason = err instanceof Error ? err.message : String(err);
    const aborted = opts.abort?.aborted ?? false;
    const partial = err instanceof AgentTurnError ? err.transcript : null;
    if (partial && partial.length > historyLen) {
      // Keep the work this turn completed (prompt, tool calls, tool results)
      // and mark it interrupted, so a follow-up "continue" resumes it instead
      // of answering whatever came before.
      history.push(...partial.slice(historyLen));
      history.push({
        role: "assistant",
        content:
          `[turn interrupted: ${reason}] The tool calls and results above were ` +
          "completed and are kept. The task is not finished; continue it when asked.",
      });
      await opts.checkpoint?.progress?.([...history]);
    } else if (history[history.length - 1] === userMsg) {
      // Nothing was done: drop the unprocessed request so it doesn't pollute history.
      history.pop();
    }
    // Halt mid-turn: keep the checkpoint so a restart resumes in-flight work.
    await opts.checkpoint?.finish?.(false);
    if (!opts.answerOnly) {
      console.log(
        color(
          "dim",
          `  status · rounds ${toolEvents.length}/${roundsCap} · checks ${
            turnVerification ?? "not run"
          }`
        )
      );
    }
    // Optional audit log (opt-in via SLASK_SESSION_LOG, off by default).
    await logSessionTurn({
      prompt,
      toolEvents,
      verification: turnVerification,
      aborted,
    });
    const msg = color(aborted ? "yellow" : "red", `${reason}\n`);
    if (opts.answerOnly) console.error(msg);
    else console.log(msg);
    return null;
  }
}

// ---------------------------------------------------------------------------
// /compact — roll the conversation up into a short summary that replaces the
// history, reclaiming context. `summarizeHistory` is pure (returns the summary
// or null); `replaceHistoryWithSummary` does the in-place swap the REPL applies.
// Failure-safe: empty history, an empty model answer, or a model error all yield
// null, and the caller leaves `history` untouched in that case.
// ---------------------------------------------------------------------------
const SUMMARY_SYSTEM = [
  "You are turning a past user–agent conversation into a concise summary that",
  "will be re-injected as the new conversation context. Be factual and brief.",
  "Cover, in this order, only the parts that are non-empty:",
  "  1. Goals — what the user is trying to accomplish.",
  "  2. Decisions & actions — tools called, results, things set up/changed.",
  "  3. Open items — unresolved questions or work still pending.",
  "  4. Key context — facts, values, file paths, or constraints the agent must",
  "     remember to continue coherently.",
  "Return ONLY the summary text (no preamble; keep any section heading only if",
  "that section is non-empty). If the conversation is trivial, say so in one line.",
].join("\n");

export async function summarizeHistory(
  state: ChatState,
  history: ConversationMessage[],
): Promise<string | null> {
  // Nothing meaningful to compact: a summary needs at least an exchange
  // (a user message and its answer).
  if (history.length < 2) {
    return null;
  }

  // A plain transcript: "user: …" / "assistant: …" lines. In REPL history each
  // message carries a non-null string content; null content is skipped
  // defensively.
  const transcript = history
    .flatMap((m) => (m.content == null ? [] : [`${m.role}: ${m.content}`]))
    .join("\n");
  if (transcript.trim() === "") {
    return null;
  }

  try {
    const res = await state.openai.chat.completions.create({
      model: state.model,
      temperature: 0.5,
      max_tokens: 1024,
      messages: [
        { role: "system", content: SUMMARY_SYSTEM },
        {
          role: "user",
          content:
            "Summarize the conversation below into concise plain text that can " +
            "replace it as prior context. Keep only goals, decisions/actions, " +
            "open items, and key facts.\n\n" +
            transcript,
        },
      ],
    });
    const content = res?.choices?.[0]?.message?.content;
    const text = content ? stripReasoning(content) : "";
    return text || null;
  } catch {
    // Network / auth / token-limit / malformed response: never mutate the
    // caller's history on failure.
    return null;
  }
}

// In-place /compact swap: drop the old history and seed a single user-role
// message holding the summary (plus the re-derived durable session state, when
// non-empty). Returns how many messages were replaced, so the REPL can print a
// "compacted N messages" confirmation. `stateBlock` is appended verbatim after
// the model summary so goals, plan, changed files and verification survive
// compaction byte-for-byte. Empty/omitted → byte-identical to the prior behavior.
export function replaceHistoryWithSummary(
  history: ConversationMessage[],
  summary: string,
  stateBlock?: string,
): number {
  const removed = history.length;
  history.length = 0;
  const block = stateBlock ? "\n\n" + stateBlock : "";
  history.push({
    role: "user",
    content: "## Summary of this conversation (generated via /compact)\n\n" + summary + block,
  });
  return removed;
}

// ---------------------------------------------------------------------------
// the REPL
// ---------------------------------------------------------------------------
// The caller (cli.ts) has already connected the servers (best-effort) and
// handed us a registry: { views, warnings, keyedViews, byKey }.
export async function startChat({
  registry,
  model,
  base,
  apiKey,
  maxTokens,
  contextWindow,
  selection,
  openai,
  showTools,
  toolProfile,
  jobs,
}: {
  registry: Registry;
  model: string;
  base?: string | null;
  apiKey?: string | null;
  maxTokens?: number;
  contextWindow?: number;
  selection?: string;
  openai?: InstanceType<typeof OpenAI>;
  /** Initial `/verbose` setting (restored from saved state by the caller). */
  showTools?: boolean;
  /** Initial tool profile (restored from saved state by the caller). */
  toolProfile?: ToolProfile;
  /** Background jobs (level 2 or 3, resolved by the caller). The chat's current model is the level-3 default. */
  jobs?: Omit<JobsRuntimeOptions, "foregroundModel">;
}): Promise<void> {
  const state = await buildChatState({ registry, model, base, apiKey, maxTokens, contextWindow, selection, openai, toolProfile });
  state.showTools = showTools;
  if (jobs) {
    state.jobs = createJobsRuntime({ ...jobs, foregroundModel: () => state.selection ?? state.model }, process.cwd());
  }
  // Load the catalog's `provider/id` selection list once, before the REPL
  // starts, so the readline completer (which must be synchronous — it runs
  // on each Tab, not awaited) can complete `/model` against it.
  let modelChoices: string[];
  try {
    modelChoices = await listModelSelections(process.cwd());
  } catch {
    modelChoices = [];
  }
  const completer = (line: string): [string[], string] =>
    slashCompletions(line, modelChoices);
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    // Tab hints for slash commands: top-level, /schedule + /ralph subcommands,
    // and /model (model selection); see slashCompletions for the contract.
    completer: completer,
  });
  // Pasted blocks go in as one unit instead of submitting line by line.
  const pastes = new PasteBuffer();
  if (rl.terminal) {
    process.stdout.write(PASTE_ON);
    installPasteGuard(process.stdin, rl, pastes);
  }
  const spinner = new Spinner();
  // y/N prompt for host shell commands (sandbox off); pauses the spinner while asking.
  const confirmShell: ConfirmFn = (question) => {
    spinner.stopDown();
    return new Promise((resolve) =>
      rl.question(question, (answer) => {
        spinner.start("thinking…");
        resolve(/^y(es)?$/i.test(answer.trim()));
      }),
    );
  };
  const history: ConversationMessage[] = [];
  let exited = false;
  const cwd = state.baseDir;
  // Abort the *active* turn on Ctrl+C instead of exiting the REPL. When a turn
  // is in flight, `activeAbort` holds its controller and `turnInFlight` is true,
  // so Ctrl+C aborts the turn (returning to the prompt); a second Ctrl+C at the
  // prompt (no turn in flight) exits via `shutdown()`.
  let turnInFlight = false;
  let activeAbort: AbortController | null = null;

  // If the process died mid-turn earlier, restore the in-flight transcript.
  // The client owns the checkpoint file; the model just gets a note to resume.
  const restore = await restoreCheckpoint(cwd, history);
  if (restore.restored) {
    console.log(color("green", `  ✓ ${restore.line}`));
    history.push({
      role: "user",
      content:
        "You are resuming after an interruption. Your full conversation history " +
        "above has been restored, including any tool results so far. If " +
        ".slask-state/notes.md exists, read it first. Continue where you left off.",
    });
  }

  // Per-turn checkpoint hooks: write the in-memory transcript to disk on turn
  // start and after each tool round, clear on success, keep on halt. The
  // closure reads state.model at call time, so /model switches are reflected
  // automatically.
  const ck: TurnCheckpoint = {
    start: (t) => saveCheckpoint(cwd, t, { model: state.model }),
    progress: (t) => saveCheckpoint(cwd, t, { model: state.model }),
    finish: async (ok) => {
      if (ok) await clearCheckpoint(cwd);
    },
  };

  printBanner(state, true);

  const shutdown = () => {
    if (exited) return;
    exited = true;
    spinner.stop();
    try {
      console.log(color("dim", "\nbye.\n"));
    } catch {
      /* terminal may be closed; ignore */
    }
    (async () => {
      try {
        // Stop background jobs first so their children do not outlive the REPL.
        await state.jobs?.manager.shutdown();
      } catch {
        /* a job that will not stop is handled by the exit hook */
      }
      try {
        await closeAll(state.registry);
      } catch {
        /* servers may already be gone */
      }
      if (rl.terminal) process.stdout.write(PASTE_OFF);
      rl.close();
      process.exit(0);
    })();
  };

  // Re-prompt after a turn completes.
  const loop = async () => {
    if (exited) return;
    rl.question(PROMPT, async (typed: string) => {
      if (exited) return;
      const input = pastes.expand(typed).trim();
      if (input === "") return loop();

      const parts = input.split(/\s+/).filter(Boolean);
      const cmd = input.toLowerCase();
      if (cmd === "/help" || cmd === "/h") {
        process.stdout.write("\n");
        console.log(color("green", "REPL help:\n"));
        console.log(REPLY_HELP);
        return loop();
      }
      if (cmd === "/tools" || cmd === "/t") {
        process.stdout.write("\n");
        printTools(state.registry.keyedViews);
        return loop();
      }
      if (cmd === "/skills" || cmd === "/s") {
        process.stdout.write("\n");
        console.log(color("green", "skills:"));
        if (state.skills.length > 0) {
          for (const s of state.skills) {
            console.log(`  ${s.name} — ${s.description}`);
          }
        } else {
          console.log(color("dim", "  (none found in ./skills/)"));
        }
        return loop();
      }
      if (cmd === "/reset" || cmd === "/clear" || cmd === "/c") {
        process.stdout.write("\n");
        history.length = 0;
        // /reset discards the pending recovery snapshot, the undo snapshot, and
        // the read-tracking baseline (a new conversation starts fresh).
        await clearCheckpoint(cwd);
        await clearSnapshot(cwd);
        resetFileState();
        console.log(color("dim", "  history cleared.\n"));
        return loop();
      }
      // /undo — revert the files the client tracked since the last reset: write
      // back originals for files that existed before, delete brand-new files,
      // then discard the snapshot.
      if (cmd === "/undo") {
        process.stdout.write("\n");
        const snap = await loadSnapshot(cwd);
        const tracked = Object.keys(snap.entries);
        if (tracked.length === 0) {
          console.log(color("dim", "  nothing to undo (no files tracked).\n"));
          return loop();
        }
        const res = await restoreSnapshot(cwd);
        await clearSnapshot(cwd);
        console.log(color("green", `  undone ${res.restored.length} file(s):`));
        for (const f of res.restored) {
          console.log("    " + relative(cwd, f));
        }
        if (res.failed.length > 0) {
          console.log(color("red", `  ${res.failed.length} file(s) failed:`));
          for (const f of res.failed) console.log(color("red", "    " + relative(cwd, f)));
        }
        return loop();
      }
      // /snapshot — list the files in the running undo snapshot.
      if (cmd === "/snapshot") {
        process.stdout.write("\n");
        const snap = await loadSnapshot(cwd);
        const tracked = Object.keys(snap.entries);
        if (tracked.length === 0) {
          console.log(color("dim", "  no files tracked in the running snapshot.\n"));
          return loop();
        }
        console.log(color("green", "running snapshot — " + tracked.length + " file(s):"));
        for (const f of tracked) {
          const e = snap.entries[f];
          console.log("  " + (e.existedBefore ? "keep   " : "new    ") + relative(cwd, f));
        }
        return loop();
      }
      // /status — the workspace's git status (which files changed).
      if (cmd === "/status") {
        process.stdout.write("\n");
        const status = await gitStatusText(state.baseDir);
        console.log(color("green", "  git status:\n"));
        console.log(status.replace(/\n/g, "  \n").trim());
        return loop();
      }
      // /diff — the working-tree git diff.
      if (cmd === "/diff") {
        process.stdout.write("\n");
        const diff = await gitDiffText(state.baseDir);
        console.log(color("green", "  git diff:\n"));
        console.log(diff.replace(/\n/g, "  \n").trim());
        return loop();
      }
      // /verify — the last coding turn's Verification (client) state + the
      // files the client tracked this session (its undo scope = changed set).
      if (cmd === "/verify") {
        process.stdout.write("\n");
        if (state.lastVerification === undefined) {
          console.log(
            color("dim", "  no coding turn yet (run /verify after an edit/check turn).\n")
          );
          return loop();
        }
        console.log(
          color("green", "  Verification (client): " + state.lastVerification + "\n")
        );
        const snap = await loadSnapshot(state.baseDir);
        const tracked = Object.keys(snap.entries)
          .map((p) => relative(state.baseDir, p))
          .sort();
        if (tracked.length > 0) {
          console.log("  tracked files:");
          for (const f of tracked) console.log("    " + f);
        }
        return loop();
      }
      if (cmd === "/compact" || cmd === "/summarize") {
        // Nothing to compact yet: no model call, so no spinner needed.
        if (history.length < 2) {
          console.log(color("dim", "  nothing to compact.\n"));
          return loop();
        }
        spinner.start("summarizing…");
        const summary = await summarizeHistory(state, history);
        if (!summary) {
          spinner.stop();
          console.log(
            color("dim", "  could not summarize; history unchanged.\n")
          );
          return loop();
        }
        spinner.stopDown();
        // Re-derive durable state (goal, plan, changed files, verification) from
        // the *full pre-compact* history + disk so it survives byte-for-byte.
        const stateBlock = await sessionStateBlock(state.baseDir, history, state.lastVerification);
        const removed = replaceHistoryWithSummary(history, summary, stateBlock);
        console.log(
          color(
            "dim",
            `  compacted ${removed} message(s) -> summary (${summary.length} chars).\n`
          )
        );
        // Re-save the (now-reduced) checkpoint so post-compact recovery is
        // consistent with the new history.
        await saveCheckpoint(cwd, history, { model: state.model });
        return loop();
      }
      // /plan — view the in-chat plan file (created/updated by the planning
      // contract in `planningSystemBlock()` for big or planning tasks).
      if (cmd === "/plan" || cmd === "/p") {
        process.stdout.write("\n");
        const plan = await readPlanFile(state.baseDir);
        if (plan === null) {
          console.log(
            color(
              "dim",
              "  no plan file yet (.slask-state/plan.md); created for big/planning tasks.\n"
            )
          );
        } else {
          console.log(color("green", "  --- plan ---\n"));
          console.log(plan);
        }
        return loop();
      }
      // /schedule — manage the scheduled-job file (add/list/rm). For a recurring
      // job the cron expression is the first 5 whitespace fields; everything after
      // field 5 is the prompt (case preserved). For a one-shot job the first field
      // is a space-free ISO date/time and everything after it is the prompt.
      // parseScheduleCmd returns null for any line that isn't a "/schedule"
      // command, so plain prompts fall through to runTurn below.
      {
        const scheduleParsed = parseScheduleCmd(input);
        if (scheduleParsed !== null) {
          process.stdout.write("\n");
          if (scheduleParsed.kind === "add") {
            try {
              const job = await addJob({
                prompt: scheduleParsed.prompt,
                expr: scheduleParsed.expr,
                at: scheduleParsed.at,
              });
              const when = job.expr ? `cron "${job.expr}"` : `once @ ${job.at}`;
              console.log(
                color(
                  "green",
                  `  added job ${job.id.slice(0, 6)} — ${when}: ${job.prompt}\n`
                )
              );
            } catch (e) {
              console.log(
                color("red", `  ✖ ${e instanceof Error ? e.message : String(e)}\n`)
              );
            }
          } else if (scheduleParsed.kind === "list") {
            const jobs = await listJobs();
            if (jobs.length === 0) {
              console.log(
                color(
                  "dim",
                  "  no scheduled jobs yet — add one with: /schedule add <expr> <prompt>\n"
                )
              );
            } else {
              console.log(`  ${jobs.length} job(s):\n`);
              for (const j of jobs) {
                const last = j.lastRun
                  ? `last: ${j.lastRun.slice(0, 16)} (${j.lastStatus})`
                  : "last: none yet";
                const when =
                  j.expr
                    ? j.expr.padEnd(20)
                    : j.at
                    ? j.at.padEnd(20)
                    : "no schedule".padEnd(20);
                console.log(`  ${j.id.slice(0, 6)}  ${when}  ${j.prompt}`);
                console.log(`${" ".repeat(32)}${last}`);
              }
            }
          } else if (scheduleParsed.kind === "rm") {
            const jobs = await listJobs();
            const matches = jobs.filter(
              (j) => j.id === scheduleParsed.ref || j.id.startsWith(scheduleParsed.ref)
            );
            if (matches.length === 0) {
              console.log(color("dim", `  no such job: ${scheduleParsed.ref}\n`));
            } else if (matches.length > 1) {
              console.log(
                color(
                  "yellow",
                  `  ${matches.length} jobs match prefix "${scheduleParsed.ref}" (ambiguous) — use a longer prefix or the full id\n`
                )
              );
            } else {
              try {
                await removeJob(matches[0].id);
                const when =
                  matches[0].expr
                    ? `cron "${matches[0].expr}"`
                    : `once @ ${matches[0].at}`;
                console.log(
                  color(
                    "green",
                    `  removed job ${matches[0].id.slice(0, 6)} — ${when}\n`
                  )
                );
              } catch (e) {
                console.log(
                  color("red", `  ✖ ${e instanceof Error ? e.message : String(e)}\n`)
                );
              }
            }
          } else if (scheduleParsed.kind === "help") {
            console.log(color("green", "scheduled jobs:\n"));
            console.log(SCHEDULE_HELP);
            console.log();
          } else {
            // kind === "error"
            console.log(color("yellow", `  ${scheduleParsed.message}\n`));
          }
          return loop();
        }
      }
      // /model — switch the live agent to another catalog model.
      //   /model <provider/id>        switch to that catalog model (Tab-hints)
      //   /model                     print the available models
      // Resolution + client re-creation are in switchModel; on failure the
      // previous model stays active.
      if (parts.length > 0 && parts[0].toLowerCase() === "/model") {
        process.stdout.write("\n");
        const selectionArg = parts[1] ?? "";
        if (selectionArg === "") {
          console.log(
            color("green", "  switch the active model:  /model <provider/id>\n")
          );
          if (modelChoices.length === 0) {
            console.log(color("dim", "  (no models in models.json — add one first)\n"));
          } else {
            for (const m of modelChoices) {
              console.log(`  ${m}`);
            }
          }
          return loop();
        }
        try {
          await switchModel(state, selectionArg);
        } catch (e) {
          console.log(
            color("red", `  ✖ ${e instanceof Error ? e.message : String(e)}`)
          );
          return loop();
        }
        await saveState({ model: state.selection });
        // Refresh the pending checkpoint's model meta so a restarted run
        // resumes with the new model.
        await saveCheckpoint(cwd, history, { model: state.model });
        console.log(color("green", "  model switched.\n"));
        printBanner(state, true);
        return loop();
      }
      // /verbose — show or hide the `▸ tool(args)` trace (answers only when off).
      if (parts.length > 0 && parts[0].toLowerCase() === "/verbose") {
        process.stdout.write("\n");
        const arg = (parts[1] ?? "").toLowerCase();
        if (arg === "on" || arg === "off") {
          state.showTools = arg === "on";
          await saveState({ showTools: state.showTools });
        } else if (arg !== "") {
          console.log(color("yellow", `  usage: /verbose on|off (now ${state.showTools === false ? "off" : "on"})`));
          return loop();
        }
        console.log(color("green", `  tool trace is ${state.showTools === false ? "off — only answers are shown" : "on"}.`));
        return loop();
      }
      // /sandbox — run_shell in Docker (on, default) or on the host (off): each
      // command is confirmed first and runs only in the designated folders.
      //   /sandbox             show the current mode
      //   /sandbox on          Docker sandbox
      //   /sandbox off [dir…]  host shell in dir(s) (default: the launch directory)
      if (parts.length > 0 && parts[0].toLowerCase() === "/sandbox") {
        process.stdout.write("\n");
        const arg = (parts[1] ?? "").toLowerCase();
        if (arg === "on") {
          state.sandboxOff = undefined;
        } else if (arg === "off") {
          try {
            state.sandboxOff = await resolveFolders(state.baseDir, parts.slice(2));
          } catch (e) {
            console.log(color("yellow", `  ${e instanceof Error ? e.message : String(e)}`));
            return loop();
          }
        } else if (arg !== "") {
          console.log(color("yellow", "  usage: /sandbox on | off [dir...]"));
          return loop();
        }
        console.log(
          state.sandboxOff
            ? color("yellow", `  sandbox is OFF — run_shell runs on this machine, asks before each command, in: ${state.sandboxOff.join(", ")}`)
            : color("green", "  sandbox is on — run_shell runs in the Docker sandbox."),
        );
        return loop();
      }
      // /profile — pick the tool profile for this session. It trims the *local*
      // tool list handed to the model so small models don't pay for irrelevant
      // schemas (MCP tools always pass through). `undefined` (default) / `all`
      // = the full tool list, i.e. the prior behavior.
      //   /profile          list profiles + current
      //   /profile <name>   set the profile (core|research|code|all)
      if (parts.length > 0 && parts[0].toLowerCase() === "/profile") {
        process.stdout.write("\n");
        const arg = (parts[1] ?? "").toLowerCase();
        if (arg === "") {
          const current = state.toolProfile ?? "all (no filtering)";
          console.log(`  tool profiles (trim the local tool list for this session):\n    now: ${current}`);
          for (const name of PROFILE_NAMES) {
            const cur = state.toolProfile === name ? " (current)" : "";
            console.log(`    ${name}${cur}`);
          }
          return loop();
        }
        if (!PROFILE_NAMES.includes(arg as ToolProfile)) {
          console.log(
            color(
              "yellow",
              `  usage: /profile ${PROFILE_NAMES.join("|")} (now: ${state.toolProfile ?? "all (no filtering)"})`
            )
          );
          return loop();
        }
        state.toolProfile = arg as ToolProfile;
        await saveState({ toolProfile: state.toolProfile });
        console.log(color("green", `  tool profile is now ${state.toolProfile}.`));
        return loop();
      }
      // /jobs — background agent jobs: list, one job's status/result, or cancel.
      if (parts.length > 0 && parts[0].toLowerCase() === "/jobs") {
        process.stdout.write("\n");
        console.log(jobsCommandText(state.jobs, parts.slice(1)));
        return loop();
      }
      // /budget — set (or view) the per-turn tool-call cap for this session.
      //   /budget <N>    set the cap to N (positive integer)
      //   /budget        show the current effective cap
      if (parts.length > 0 && parts[0].toLowerCase() === "/budget") {
        process.stdout.write("\n");
        const budgetArg = parts[1] ?? "";
        const effectiveCap =
          state.maxToolIterations ??
          envInt("SLASK_MAX_TOOL_ITERATIONS", MAX_TOOL_ITERATIONS);
        if (budgetArg === "") {
          console.log(
            color("green", `  current per-turn tool cap: ${effectiveCap}`)
          );
          return loop();
        }
        const n = Number.parseInt(budgetArg, 10);
        if (!Number.isInteger(n) || n < 1) {
          console.log(
            color(
              "yellow",
              `  budget must be a positive integer, got "${budgetArg}" — cap unchanged (${effectiveCap}).`
            )
          );
          return loop();
        }
        state.maxToolIterations = n;
        console.log(color("green", `  per-turn tool cap set to ${n}.`));
        return loop();
      }
      // /ralph — manage Ralph runs. `plan` hands a drafting prompt to the model.
      let turnInput = input;
      {
        const ralphParsed = parseRalphCmd(input);
        if (ralphParsed !== null) {
          process.stdout.write("\n");
          if (ralphParsed.kind === "split") {
            console.log(color("dim", `  splitting ${ralphParsed.id} (runs a model pass; this can take a minute)…`));
          }
          const res = await runRalphRepl(ralphParsed, state.baseDir, undefined, state.contextWindow);
          if (res.prompt === undefined) {
            if (res.text !== undefined) {
              const failed = res.text.startsWith("✗");
              console.log(color(failed ? "red" : "green", `  ${res.text.replace(/\n/g, "\n  ")}\n`));
            }
            return loop();
          }
          turnInput = res.prompt;
        }
      }
      if (cmd === "/quit" || cmd === "/exit" || cmd === "/q") {
        return shutdown();
      }

      // A chat turn: the model picks tools (MCP or local skills) and the agent
      // loop drives the round to completion. A fresh abort controller marks this
      // turn as in flight so a Ctrl+C aborts it rather than exiting.
      const abortCtrl = new AbortController();
      turnInFlight = true;
      activeAbort = abortCtrl;
      try {
        const answer = await runTurn(state, turnInput, history, spinner, {
          checkpoint: ck,
          abort: abortCtrl.signal,
          confirmShell,
        });
        if (answer === null) return loop(); // error already printed; re-prompt

        console.log(color("blue", `  ${answer ? answer : "(no response)"}`));
        console.log(); // blank line between turns
        loop();
      } finally {
        turnInFlight = false;
        activeAbort = null;
      }
    });
  };

  rl.on("SIGINT", () => {
    if (turnInFlight) {
      // A turn is in flight: abort it (return to the prompt) instead of exiting.
      activeAbort?.abort();
      return;
    }
    // At the prompt (no turn in flight): exit, as before.
    shutdown();
  });
  rl.on("close", shutdown);
  process.stdin.on("end", shutdown);

  // Job control: on `fg` after Ctrl-Z, readline's own SIGCONT handler restores
  // raw mode but pauses the input stream and emits `SIGCONT` on the interface,
  // expecting the app to resume it. Without this, stdin stays paused: the REPL
  // looks frozen and typed input only surfaces in the shell after a kill. (Must
  // be `rl.on`, not `process.on`: a process-level listener runs *before*
  // readline's and gets undone by its pause.)
  rl.on("SIGCONT", () => {
    if (exited) return;
    rl.resume();
  });

  loop();
}

// Run a single agent turn for a prompt. The scripted, non-REPL mode selected
// by `slask-client --prompt <text>`. Returns the process exit code: 0 on a
// successful answer, 1 when the turn fails (the error is already printed).
// The caller (cli.js) performs the actual exit so the function is testable
// in-process.
export async function runOneShot({
  registry,
  model,
  base,
  apiKey,
  maxTokens,
  contextWindow,
  selection,
  prompt,
  openai,
  quiet,
  answerOnly,
  toolProfile,
  jobs,
}: {
  registry: Registry;
  model: string;
  base?: string | null;
  apiKey?: string | null;
  maxTokens?: number;
  contextWindow?: number;
  selection?: string;
  prompt: string;
  openai?: InstanceType<typeof OpenAI>;
  // Omit the startup banner (server/model/tools listing). Used by the
  // scheduler daemon's one-shot children so their logs show just prompt +
  // answer.
  quiet?: boolean;
  // Print only the final answer on stdout (no banner, prompt echo, tool trace
  // or spinner); errors go to stderr. For scripts: `slask-client -p … -a`.
  answerOnly?: boolean;
  // Optional tool profile for this one-shot turn. `undefined` (the default)
  // leaves the full tool list (stable output for scheduled/scripted runs).
  toolProfile?: ToolProfile;
  // Background jobs (level 2 or 3, resolved by the caller). The one-shot's
  // current model is the level-3 default job model; on exit the jobs are shut
  // down so their children do not outlive the process (same as the REPL).
  jobs?: Omit<JobsRuntimeOptions, "foregroundModel">;
}): Promise<number> {
  const state = await buildChatState({ registry, model, base, apiKey, maxTokens, contextWindow, selection, openai, toolProfile });
  // Headless Ralph worker role (worker/verifier/report children): route run_shell
  // to the host rather than Docker. Those clients always run inside their own
  // container, so a host shell is no wider than the sandbox; with no TTY the
  // commands are auto-approved (the designated folder is the remaining limit).
  if (process.env.SLASK_RALPH_ROLE === "worker") {
    state.sandboxOff = await resolveFolders(process.cwd(), []);
  }
  if (jobs) {
    state.jobs = createJobsRuntime({
      ...jobs,
      foregroundModel: () => state.selection ?? state.model,
    }, process.cwd());
  }
  if (!quiet && !answerOnly) {
    printBanner(state, false);
  }
  if (!answerOnly) {
    console.log(color("dim", "\nprompt: "));
    console.log(color("dim", `  ${prompt}\n`));
  }
  // A Writable that is not a TTY keeps the spinner silent.
  const spinner = answerOnly ? new Spinner(new Writable({ write: (_c, _e, cb) => cb() })) : new Spinner();
  const history: ConversationMessage[] = [];
  const answer = await runTurn(state, prompt, history, spinner, {
    answerOnly,
    confirmShell: state.sandboxOff ? async () => true : undefined,
  });
  if (state.jobs) {
    try {
      await state.jobs.manager.shutdown();
    } catch {
      /* a job that will not stop is handled by the process exit hook */
    }
  }
  await closeAll(state.registry);
  if (answer === null) {
    return 1;
  }
  if (answerOnly) console.log(answer);
  else console.log(color("blue", `  ${answer ? answer : "(no response)"}`));
  return 0;
}
