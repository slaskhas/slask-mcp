// job-tools-test.ts — the model-facing job tools (job-tools.ts) and their path
// through runTurn. No model endpoint and no child processes: the job runner is a
// fake that finishes after a short timer, and the model is a scripted client.
//
// Covers:
//   * level gating: no runtime at level 1 -> no tools, no system text; a runtime
//     at level 2/3 -> the four tools and the system block.
//   * the level-3 default job model follows the chat's current model (getter).
//   * handlers: job_start (id, queued/running), job_status (list + one), job_result
//     (running -> wait message; done -> answer; failed -> status + log tail),
//     job_cancel (not active -> error), errors for missing prompt/id/unknown id.
//   * profiles: core trims job tools; all keeps them.
//   * runTurn: the model's job_start call reaches the manager and returns the id.
//   * runOneShot: the scripted path offers the same tools and dispatches job_start.

import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import {
  callJobTool,
  createJobsRuntime,
  jobSystemBlock,
  jobTools,
  jobToolsFor,
  jobsCommandText,
  takeJobNotice,
  type JobsRuntime,
} from "../job-tools.js";
import type { JobRunner } from "../jobs.js";
import { filterToolsByProfile } from "../profiles.js";
import { Spinner, printBanner, runOneShot, runTurn } from "../ui.js";

import type { OpenAI } from "openai";
import type { ConversationMessage, Registry } from "../types.js";

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** Runner that finishes after a timer with the given code and output. */
function timedRunner(code: number, output: string, ms = 5): JobRunner {
  return ({ onSpawn, onOutput }) =>
    new Promise((resolve) => {
      onSpawn({ pid: undefined, kill: () => true } as never);
      onOutput(output); // the child's stream lands in log.txt
      setTimeout(() => resolve({ code, output }), ms);
    });
}

/** Runner that never finishes on its own (for status checks). */
const hangingRunner: JobRunner = ({ onSpawn }) =>
  new Promise(() => {
    onSpawn({ pid: undefined, kill: () => true } as never);
  });

const dirs: string[] = [];
let counter = 0;
function freshDir(): string {
  const d = join(tmpdir(), `job-tools-${process.pid}-${counter++}-${Math.random().toString(36).slice(2)}`);
  dirs.push(d);
  return d;
}

function runtime(
  run: JobRunner,
  opts: { level?: 2 | 3; limit?: number; model?: string | null; foreground?: () => string } = {},
): JobsRuntime {
  const level = opts.level ?? 2;
  const rt = createJobsRuntime(
    {
      jobs: {
        level,
        limit: opts.limit ?? 1,
        model: opts.model === null ? null : { selection: opts.model ?? "ollama/small" } as never,
        timeoutMs: 60_000,
      },
      foregroundModel: opts.foreground ?? (() => "ollama/chat"),
      forwardArgs: [],
      dir: freshDir(),
      run,
    },
    tmpdir(),
  );
  assert(rt, "runtime exists at level 2/3");
  return rt!;
}

const text = (r: { content: unknown }) =>
  ((r.content as Array<{ text: string }>)[0]?.text) ?? "";

try {
  // ---- Test 1: level gating -----------------------------------------------
  {
    const none = createJobsRuntime(
      { jobs: { level: 1, limit: 0, model: null, timeoutMs: 1000 }, foregroundModel: () => "x", forwardArgs: [], dir: freshDir() },
      tmpdir(),
    );
    assert(none === undefined, "no runtime at level 1");
    assert(jobToolsFor(undefined).length === 0, "no tools without runtime");
    assert(jobSystemBlock(undefined) === "", "no system text without runtime");
    const rt = runtime(hangingRunner);
    assert(jobToolsFor(rt).map((t) => t.function.name).join(",") === "job_start,job_status,job_result,job_cancel", "four tools");
    assert(jobSystemBlock(rt).includes("one at a time"), "level 2 wording");
    assert(jobSystemBlock(runtime(hangingRunner, { level: 3, limit: 3, model: null })).includes("up to 3"), "level 3 wording");
    console.log("PASS test1 — tools and system text only with a runtime");
  }

  // ---- Test 2: level-3 default model follows the chat model --------------
  {
    let current = "ollama/chat-a";
    const seen: string[] = [];
    const rt = runtime(
      ({ onSpawn, args }) => {
        seen.push(args[args.indexOf("--model") + 1]!);
        return new Promise((resolve) => {
          onSpawn({ pid: undefined, kill: () => true } as never);
          setTimeout(() => resolve({ code: 0, output: "" }), 5);
        });
      },
      { level: 3, limit: 2, model: null, foreground: () => current },
    );
    callJobTool(rt, "job_start", { prompt: "one" });
    current = "ollama/chat-b";
    callJobTool(rt, "job_start", { prompt: "two" });
    await tick(30);
    assert(seen.join(",") === "ollama/chat-a,ollama/chat-b", `models at launch: ${seen}`);
    await rt.manager.shutdown();
    console.log("PASS test2 — level-3 default model follows /model at launch");
  }

  // ---- Test 3: handlers ---------------------------------------------------
  {
    const rt = runtime(timedRunner(0, "THE ANSWER"), { limit: 1 });
    const started = text(callJobTool(rt, "job_start", { prompt: "research X" }));
    const id = /started job (\S+)/.exec(started)?.[1];
    assert(id, `start text has id: ${started}`);
    assert(text(callJobTool(rt, "job_result", { id })).includes("is "), "running/queued job says wait");
    assert(text(callJobTool(rt, "job_status", {})).includes(id!), "status lists the job");
    assert(text(callJobTool(rt, "job_status", { id })).includes("model: ollama/small"), "status shows model");
    await tick(30);
    assert(text(callJobTool(rt, "job_result", { id })) === "THE ANSWER", "done job returns its answer");
    assert.throws(() => callJobTool(rt, "job_cancel", { id }), /not active/);
    assert.throws(() => callJobTool(rt, "job_start", { prompt: "  " }), /prompt/);
    assert.throws(() => callJobTool(rt, "job_status", { id: "nope" }), /no job nope/);
    assert.throws(() => callJobTool(rt, "job_result", {}), /`id` is required/);

    const failRt = runtime(timedRunner(3, "log says why"), { limit: 1 });
    const fid = /started job (\S+)/.exec(text(callJobTool(failRt, "job_start", { prompt: "fail" })))![1]!;
    await tick(30);
    const failed = text(callJobTool(failRt, "job_result", { id: fid }));
    assert(failed.includes("ended as failed (exit 3)"), `failed result: ${failed}`);
    assert(failed.includes("log says why") || failed.includes("--- log tail ---"), "failed result carries log tail");
    await rt.manager.shutdown();
    await failRt.manager.shutdown();
    console.log("PASS test3 — start, status, result (wait/done/failed), cancel and error paths");
  }

  // ---- Test 4: profiles ---------------------------------------------------
  {
    const tools = jobTools();
    const core = filterToolsByProfile(tools, "core", new Set());
    const all = filterToolsByProfile(tools, "all", new Set());
    assert(core.length === 0, "core trims job tools");
    assert(all.length === 4, "all keeps job tools");
    console.log("PASS test4 — profiles: core trims, all keeps");
  }

  // ---- Test 5: runTurn dispatches job_start to the manager ----------------
  {
    const rt = runtime(timedRunner(0, "ok"), { limit: 1 });
    const seenTools: string[][] = [];
    let systemText = "";
    let n = 0;
    const openai = {
      chat: {
        completions: {
          async create(req: { tools?: Array<{ function: { name: string } }>; messages: ConversationMessage[] }) {
            n++;
            if (n === 1) {
              seenTools.push((req.tools ?? []).map((t) => t.function.name));
              systemText = String(req.messages[0]?.content ?? "");
              return {
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        { id: "c1", type: "function", function: { name: "job_start", arguments: JSON.stringify({ prompt: "look into it" }) } },
                      ],
                    },
                  },
                ],
              };
            }
            if (n === 2) {
              return { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "started it" } }] };
            }
            throw new Error(`unexpected round ${n}`);
          },
        },
      },
    } as unknown as OpenAI;
    const registry = { views: [], warnings: [], keyedViews: [], byKey: new Map() } as unknown as Registry;
    const state = {
      openai,
      openaiTools: [],
      skills: [],
      registry,
      model: "test-model",
      base: null,
      baseDir: tmpdir(),
      jobs: rt,
    } as never;
    const silent = new Spinner(new Writable({ write: (_c, _e, cb) => cb() }));
    const answer = await runTurn(state, "start a job", [], silent, { answerOnly: true });
    assert(answer === "started it", `answer: ${answer}`);
    assert(seenTools[0]!.includes("job_start"), `job_start offered: ${seenTools[0]}`);
    assert(systemText.includes("Background jobs:"), "job system block in prompt");
    const jobs = rt.manager.list();
    assert(jobs.length === 1 && jobs[0]!.prompt === "look into it", `manager got the job: ${JSON.stringify(jobs)}`);
    await rt.manager.shutdown();
    console.log("PASS test5 — runTurn offers job tools and dispatches job_start");
  }

  // ---- Test 6: finished jobs are noticed once, at the next turn ----------
  {
    const rt = runtime(timedRunner(0, "a"), { limit: 2 });
    assert(takeJobNotice(rt) === null, "no notice before anything finishes");
    const a = callJobTool(rt, "job_start", { prompt: "first" });
    const b = callJobTool(rt, "job_start", { prompt: "second" });
    await tick(30);
    const note = takeJobNotice(rt);
    assert(note !== null && note.includes(/started job (\S+)/.exec(text(a))![1]!) && note.includes(/started job (\S+)/.exec(text(b))![1]!), `notice names both: ${note}`);
    assert(note!.includes("done"), "notice says done");
    assert(takeJobNotice(rt) === null, "notice delivered once");
    await rt.manager.shutdown();
    console.log("PASS test6 — finished jobs produce one notice");
  }

  // ---- Test 7: /jobs text ------------------------------------------------
  {
    assert(jobsCommandText(undefined, []).includes("level 1"), "off message");
    const rt = runtime(timedRunner(0, "the result"), { limit: 1 });
    const id = /started job (\S+)/.exec(text(callJobTool(rt, "job_start", { prompt: "p" })))![1]!;
    await tick(30);
    assert(jobsCommandText(rt, []).includes(id), "list shows the job");
    const one = jobsCommandText(rt, [id]);
    assert(one.includes("done") && one.includes("the result"), `one job: ${one}`);
    assert(jobsCommandText(rt, ["cancel"]) === "usage: /jobs cancel <id>", "cancel usage");
    assert(jobsCommandText(rt, ["cancel", id]).includes("not active"), "cancel finished job reports not active");
    assert(jobsCommandText(rt, ["ghost"]).includes("no job ghost"), "unknown id");
    await rt.manager.shutdown();
    console.log("PASS test7 — /jobs list, one job, cancel and errors");
  }

  // ---- Test 7b: banner names the background model -------------------------
  {
    const explicit = runtime(hangingRunner, { level: 2, model: "llama-cpp/bonsai" });
    assert(explicit.modelLabel() === "llama-cpp/bonsai", `explicit label: ${explicit.modelLabel()}`);
    const chat = runtime(hangingRunner, { level: 3, limit: 2, model: null, foreground: () => "local/chat" });
    assert(chat.modelLabel() === "local/chat (chat model)", `default label: ${chat.modelLabel()}`);
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    try {
      printBanner({ registry: { keyedViews: [] }, openaiTools: [], skills: [], model: "m", base: null, jobs: explicit } as never, false);
    } finally {
      console.log = origLog;
    }
    assert(lines.some((l) => l.includes("background model") && l.includes("llama-cpp/bonsai")), `banner line: ${lines.join("|")}`);
    console.log("PASS test7b — banner shows the background model");
  }

  // ---- Test 8: runTurn carries the notice into the user message ----------
  {
    const rt = runtime(timedRunner(0, "ok"), { limit: 1 });
    callJobTool(rt, "job_start", { prompt: "bg" });
    await tick(30);
    const registry = { views: [], warnings: [], keyedViews: [], byKey: new Map() } as unknown as Registry;
    const openai = {
      chat: {
        completions: {
          async create() {
            return { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "noted" } }] };
          },
        },
      },
    } as unknown as OpenAI;
    const state = { openai, openaiTools: [], skills: [], registry, model: "test-model", base: null, baseDir: tmpdir(), jobs: rt } as never;
    const history: ConversationMessage[] = [];
    const silent = new Spinner(new Writable({ write: (_c, _e, cb) => cb() }));
    await runTurn(state, "what now?", history, silent, { answerOnly: true });
    const userContent = String(history[0]?.content ?? "");
    assert(userContent.startsWith("[Background jobs finished") && userContent.endsWith("what now?"), `user message: ${userContent}`);
    await rt.manager.shutdown();
    console.log("PASS test8 — finished-job notice reaches the next turn");
  }

  // ---- Test 9: runOneShot offers job tools and dispatches job_start -------
  {
    const launchArgs: string[][] = [];
    const runner: JobRunner = ({ onSpawn, args }) => {
      launchArgs.push([...args]);
      onSpawn({ pid: undefined, kill: () => true } as never);
      return new Promise((resolve) => setTimeout(() => resolve({ code: 0, output: "bg done" }), 5));
    };
    const seenTools: string[][] = [];
    let systemText = "";
    let n = 0;
    const openai = {
      chat: {
        completions: {
          async create(req: { tools?: Array<{ function: { name: string } }>; messages: ConversationMessage[] }) {
            n++;
            if (n === 1) {
              seenTools.push((req.tools ?? []).map((t) => t.function.name));
              systemText = String(req.messages[0]?.content ?? "");
              return {
                choices: [
                  {
                    finish_reason: "tool_calls",
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        { id: "c1", type: "function", function: { name: "job_start", arguments: JSON.stringify({ prompt: "background work" }) } },
                      ],
                    },
                  },
                ],
              };
            }
            return { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "delegated it" } }] };
          },
        },
      },
    } as unknown as OpenAI;
    const registry = { views: [], warnings: [], keyedViews: [], byKey: new Map() } as unknown as Registry;
    const code = await runOneShot({
      registry,
      model: "test-model",
      prompt: "delegate some work",
      quiet: true,
      answerOnly: true,
      openai,
      jobs: {
        jobs: { level: 2, limit: 1, model: { selection: "ollama/small" } as never, timeoutMs: 60_000 },
        forwardArgs: ["--jobs", "2"],
        dir: freshDir(),
        run: runner,
      },
    });
    assert(code === 0, `one-shot exit: ${code}`);
    assert(seenTools[0]!.includes("job_start"), `job_start offered to one-shot: ${JSON.stringify(seenTools[0])}`);
    assert(systemText.includes("Background jobs:"), "job system block in one-shot prompt");
    assert(launchArgs.length === 1, `runner launched ${launchArgs.length}x`);
    const a = launchArgs[0]!;
    const pi = a.indexOf("--prompt");
    assert(pi !== -1 && a[pi + 1] === "background work", `launch prompt: ${JSON.stringify(a)}`);
    const mi = a.indexOf("--model");
    assert(mi !== -1 && a[mi + 1] === "ollama/small", `launch model: ${JSON.stringify(a)}`);
    console.log("PASS test9 — runOneShot offers job tools and dispatches job_start");
  }

  console.log("\nALL JOB-TOOLS TESTS PASSED");
} finally {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}
