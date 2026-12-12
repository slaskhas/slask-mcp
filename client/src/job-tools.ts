// job-tools.ts — the model-facing background-job tools (job_start, job_status,
// job_result, job_cancel), their system-prompt block, and the runtime that ties
// a JobManager to the chat session.
//
// Only the interactive REPL at level 2 or 3 gets a runtime; at level 1 there is
// no runtime, so the tools are not offered and the model never sees them.

import { join } from "node:path";

import { JobManager } from "./jobs.js";
import type { JobRecord, JobManagerOptions } from "./jobs.js";
import type { JobsConfig } from "./jobs-config.js";
import type { CallToolResult, OpenAiFunctionTool } from "./types.js";

export const JOB_TOOL_NAMES: string[] = ["job_start", "job_status", "job_result", "job_cancel"];

export interface JobsRuntime {
  manager: JobManager;
  level: 2 | 3;
  /** Slots the manager runs at once (1 at level 2, maxParallel at level 3). */
  limit: number;
  /** Jobs that finished since the last turn; delivered by takeJobNotice. */
  pending: JobRecord[];
  /** What background jobs run on, for the startup banner. */
  modelLabel: () => string;
}

export interface JobsRuntimeOptions {
  /** Result of resolveJobsConfig; a runtime exists only for level 2 or 3. */
  jobs: JobsConfig;
  /** The `provider/id` the chat uses now; read at each launch (level 3 default). */
  foregroundModel: () => string;
  /** Non-model argv for job children (config, url, token, base-url). */
  forwardArgs: string[];
  /** Override of the directory holding job state (tests). */
  dir?: string;
  /** Injected job runner (tests). */
  run?: JobManagerOptions["run"];
}

/** Build the runtime for an interactive session, or undefined when jobs are off. */
export function createJobsRuntime(options: JobsRuntimeOptions, cwd: string): JobsRuntime | undefined {
  const { jobs } = options;
  if (jobs.level === 1) return undefined;
  const manager = new JobManager({
    dir: options.dir ?? join(cwd, ".slask-state", "jobs"),
    limit: jobs.limit,
    model: jobs.model ? jobs.model.selection : options.foregroundModel,
    timeoutMs: jobs.timeoutMs,
    forwardArgs: options.forwardArgs,
    run: options.run,
  });
  // Children are killed on exit too, even when the REPL dies without its shutdown path.
  process.once("exit", () => manager.signalAll());
  const runtime: JobsRuntime = {
    manager,
    level: jobs.level,
    limit: jobs.limit,
    pending: [],
    modelLabel: () => (jobs.model ? jobs.model.selection : `${options.foregroundModel()} (chat model)`),
  };
  manager.onFinish((job) => runtime.pending.push(job));
  return runtime;
}

/**
 * Notice for jobs that finished since the last turn, or null. Delivered at the
 * next turn boundary only: pushing it while the prompt is idle would fight the
 * readline redraw. `/jobs` shows the state at any time.
 */
export function takeJobNotice(runtime: JobsRuntime | undefined): string | null {
  if (!runtime || runtime.pending.length === 0) return null;
  const lines = runtime.pending
    .splice(0)
    .map((j) => `- job ${j.id} ${j.status}${j.status === "done" ? " (read it with job_result)" : " (job_result shows the log)"}`);
  return `[Background jobs finished since your last message:\n${lines.join("\n")}]`;
}

function fn(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): OpenAiFunctionTool {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

const ID_PROP = { id: { type: "string", description: "job id (from job_start or job_status)" } };

/** The tool definitions. Only offered when a runtime exists. */
export function jobTools(): OpenAiFunctionTool[] {
  return [
    fn(
      "job_start",
      "Start a background job: a separate agent run with a fresh context that works on `prompt` while you carry on. " +
        "It cannot see this conversation, so the prompt must be complete and self-contained, and should ask for the " +
        "findings in its final answer. Jobs are read-only unless `write` is true. Returns an id; collect the answer " +
        "later with job_result.",
      {
        prompt: { type: "string", description: "the complete, self-contained task for the job" },
        write: { type: "boolean", description: "allow the job to change files (default false)" },
      },
      ["prompt"],
    ),
    fn("job_status", "List background jobs, or show one job when `id` is given.", { ...ID_PROP }),
    fn("job_result", "Get a finished job's answer. For a failed job, returns its status and log tail.", { ...ID_PROP }, ["id"]),
    fn("job_cancel", "Cancel a queued or running background job.", { ...ID_PROP }, ["id"]),
  ];
}

/** The tools to offer this turn: none without a runtime. */
export function jobToolsFor(runtime: JobsRuntime | undefined): OpenAiFunctionTool[] {
  return runtime ? jobTools() : [];
}

/** System-prompt text describing the active level. Empty without a runtime. */
export function jobSystemBlock(runtime: JobsRuntime | undefined): string {
  if (!runtime) return "";
  const capacity =
    runtime.level === 2
      ? "Background jobs run one at a time on a separate job model; extra jobs wait in a queue."
      : `Background jobs run in parallel (up to ${runtime.limit} at a time); extra jobs wait in a queue.`;
  return (
    "\n\nBackground jobs: " +
    capacity +
    " Use job_start for independent work you can carry on without, then check on it with job_status and " +
    "collect the answer with job_result. Give each job a complete, self-contained prompt. Jobs are read-only " +
    "unless write is true, and two write jobs may touch the same files."
  );
}

const text = (t: string): CallToolResult => ({ isError: false, content: [{ type: "text", text: t }] });
const textOf = (r: CallToolResult): string => ((r.content as Array<{ text: string }>)[0]?.text) ?? "";
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function line(job: JobRecord): string {
  const prompt = job.prompt.length > 60 ? job.prompt.slice(0, 57) + "..." : job.prompt;
  return `${job.id}  ${job.status.padEnd(9)} ${job.write ? "write" : "read "}  ${prompt}`;
}

/** Run one job tool. Errors throw; the agent loop reports them to the model. */
export function callJobTool(runtime: JobsRuntime, name: string, args: Record<string, unknown>): CallToolResult {
  const m = runtime.manager;
  const id = str(args.id);
  switch (name) {
    case "job_start": {
      const prompt = str(args.prompt);
      if (prompt === "") throw new Error("`prompt` is required");
      const job = m.start(prompt, { write: args.write === true });
      return text(
        `started job ${job.id} (${job.status}, ${job.write ? "write" : "read-only"}). ` +
          `Collect its answer with job_result {"id":"${job.id}"}.`,
      );
    }
    case "job_status": {
      if (id !== "") {
        const job = m.get(id);
        if (!job) throw new Error(`no job ${id}`);
        const extra = job.exitCode !== undefined ? ` exit=${job.exitCode}` : "";
        return text(`${line(job)}\nmodel: ${job.model}${extra}`);
      }
      const jobs = m.list();
      return text(jobs.length === 0 ? "no background jobs yet" : jobs.map(line).join("\n"));
    }
    case "job_result": {
      if (id === "") throw new Error("`id` is required");
      const job = m.get(id);
      if (!job) throw new Error(`no job ${id}`);
      if (job.status === "done") return text(m.result(id) ?? "(the job produced no answer)");
      if (job.status === "queued" || job.status === "running") {
        return text(`job ${id} is ${job.status}; check again later with job_status`);
      }
      const tail = m.log(id, 1500);
      return text(`job ${id} ended as ${job.status}${job.exitCode !== undefined ? ` (exit ${job.exitCode})` : ""}` +
        (tail ? `\n--- log tail ---\n${tail}` : ""));
    }
    case "job_cancel": {
      if (id === "") throw new Error("`id` is required");
      if (!m.cancel(id)) throw new Error(`job ${id} is not active`);
      return text(`cancelling job ${id}`);
    }
    default:
      throw new Error(`unknown job tool ${name}`);
  }
}

/**
 * `/jobs` in the REPL: no args = list; `/jobs <id>` = status and result (or wait
 * message / log tail); `/jobs cancel <id>`. Errors come back as text, not thrown.
 */
export function jobsCommandText(runtime: JobsRuntime | undefined, args: string[]): string {
  if (!runtime) return "background jobs are off (level 1). Enable them with --jobs 2 or --jobs 3.";
  try {
    const [sub, id] = args;
    if (sub === undefined) return textOf(callJobTool(runtime, "job_status", {}));
    if (sub === "cancel") {
      if (!id) return "usage: /jobs cancel <id>";
      return textOf(callJobTool(runtime, "job_cancel", { id }));
    }
    return `${textOf(callJobTool(runtime, "job_status", { id: sub }))}\n${textOf(callJobTool(runtime, "job_result", { id: sub }))}`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
