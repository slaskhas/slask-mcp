// jobs.ts — background agent jobs: a FIFO queue of one-shot CLI children with a
// slot limit (jobs-config.ts: 1 slot at level 2, `maxParallel` at level 3).
//
// Each job is its own detached child process (child.ts:runCliChild), so it has a
// fresh context, its own process group, and never shares the REPL's spinner,
// prompt or snapshot store. State lives in `<dir>/<id>/` (job.json, log.txt,
// result.txt) so a restarted session can see what happened.

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { killChildTree, runCliChild, SIGKILL_GRACE_MS } from "./child.js";
import type { ChildProcess } from "./child.js";
import { JOB_ROLE_ENV, JOB_WRITE_ENV } from "./job-policy.js";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "timeout" | "lost";

export interface JobRecord {
  id: string;
  prompt: string;
  /** Whether the job may change files. Enforced by the child's tool filter (step 3). */
  write: boolean;
  /** The `provider/id` selection the job runs on. */
  model: string;
  status: JobStatus;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  exitCode?: number;
  /** Child process id while running. */
  pid?: number;
  /** pid of the REPL process that started the job; used to detect orphans. */
  owner: number;
}

export interface JobRunRequest {
  id: string;
  /** Child argv, without the node binary and entry file. */
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
  onSpawn: (child: ChildProcess) => void;
  onOutput: (chunk: string) => void;
}

/** Resolves with the child's effective exit code (runCliChild semantics) and its output. */
export type JobRunner = (req: JobRunRequest) => Promise<{ code: number; output: string }>;

export interface JobManagerOptions {
  /** Directory with one sub-directory per job (created on demand). */
  dir: string;
  /** Concurrent job slots. 0 disables jobs (level 1). */
  limit: number;
  /** `provider/id` selection every job runs on, or a getter read at launch (so `/model` switches carry over). */
  model: string | (() => string);
  timeoutMs: number;
  /** Non-model argv forwarded to each child (e.g. --config, --no-default, --url). */
  forwardArgs?: string[];
  /** Waiting jobs allowed before `start` refuses. */
  maxQueue?: number;
  /** Injected for tests; defaults to a detached `runCliChild`. */
  run?: JobRunner;
}

export const JOB_RESULT_CHARS = 16_384;
const DEFAULT_MAX_QUEUE = 8;

const ACTIVE: ReadonlySet<JobStatus> = new Set(["queued", "running"]);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Atomic JSON write: temp file, then rename. */
function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

const defaultRun: JobRunner = (req) =>
  runCliChild(req.args, {
    timeoutMs: req.timeoutMs,
    env: req.env,
    capture: true,
    detached: true,
    onOutput: req.onOutput,
    onSpawn: req.onSpawn,
  });

export class JobManager {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly queue: string[] = [];
  private readonly running = new Map<
    string,
    { child?: ChildProcess; cancelled: boolean; settled: Promise<void> }
  >();
  private readonly listeners = new Set<(job: JobRecord) => void>();
  private readonly opts: Required<Omit<JobManagerOptions, "forwardArgs" | "run">> & {
    forwardArgs: string[];
    run: JobRunner;
  };
  private closed = false;

  constructor(options: JobManagerOptions) {
    this.opts = {
      dir: options.dir,
      limit: options.limit,
      model: options.model,
      timeoutMs: options.timeoutMs,
      maxQueue: options.maxQueue ?? DEFAULT_MAX_QUEUE,
      forwardArgs: options.forwardArgs ?? [],
      run: options.run ?? defaultRun,
    };
    mkdirSync(this.opts.dir, { recursive: true });
    this.recover();
  }

  /** Queue a job and return its record at once. Throws when jobs are off, the prompt is empty, or the queue is full. */
  start(prompt: string, options: { write?: boolean } = {}): JobRecord {
    if (this.closed) throw new Error("background jobs are shut down");
    if (this.opts.limit === 0) {
      throw new Error("background jobs are disabled (level 1); enable with --jobs 2 or --jobs 3");
    }
    const text = prompt.trim();
    if (text === "") throw new Error("job prompt is empty");
    if (this.queue.length >= this.opts.maxQueue) {
      throw new Error(`job queue is full (${this.opts.maxQueue} waiting); wait for a job or cancel one`);
    }
    const job: JobRecord = {
      id: randomUUID().slice(0, 8),
      prompt: text,
      write: options.write === true,
      model: this.currentModel(),
      status: "queued",
      createdAt: new Date().toISOString(),
      owner: process.pid,
    };
    this.jobs.set(job.id, job);
    try {
      this.persist(job);
    } catch (e) {
      this.jobs.delete(job.id); // never run a job that could not be recorded
      throw e;
    }
    this.queue.push(job.id);
    this.pump();
    return { ...job };
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].map((j) => ({ ...j }));
  }

  get(id: string): JobRecord | undefined {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  /** The job's final answer (done jobs only), capped at JOB_RESULT_CHARS. */
  result(id: string): string | null {
    const path = join(this.jobDir(id), "result.txt");
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8").slice(0, JOB_RESULT_CHARS);
  }

  /** The tail of the job's log (stdout + stderr of its child). */
  log(id: string, maxChars = 4000): string {
    const path = join(this.jobDir(id), "log.txt");
    if (!existsSync(path)) return "";
    const text = readFileSync(path, "utf8");
    return text.length > maxChars ? text.slice(-maxChars) : text;
  }

  /**
   * Cancel a queued job (removed at once) or a running one (SIGTERM to its
   * group, SIGKILL after a grace period). Returns false when the job is not active.
   */
  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.status === "queued") {
      this.queue.splice(this.queue.indexOf(id), 1);
      this.settle(job, "cancelled");
      return true;
    }
    const entry = this.running.get(id);
    if (!entry) return false;
    entry.cancelled = true;
    this.signalChild(entry.child, id);
    return true;
  }

  /** Called with a copy of each job once it reaches a final status. Returns an unsubscribe. */
  onFinish(cb: (job: JobRecord) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Cancel everything and wait until the children have exited. The manager accepts no new jobs afterwards. */
  async shutdown(): Promise<void> {
    this.closed = true;
    for (const id of [...this.queue]) this.cancel(id);
    const active = [...this.running.entries()];
    for (const [id] of active) this.cancel(id);
    await Promise.all(active.map(([, e]) => e.settled));
  }

  /**
   * Stop every running child right now, without waiting. For the process `exit`
   * hook, where nothing async can run; the group gets SIGTERM only.
   */
  signalAll(): void {
    for (const entry of this.running.values()) {
      if (entry.child) killChildTree(entry.child, "SIGTERM", true);
    }
  }

  // -- internals ------------------------------------------------------------

  private currentModel(): string {
    return typeof this.opts.model === "function" ? this.opts.model() : this.opts.model;
  }

  private jobDir(id: string): string {
    return join(this.opts.dir, id);
  }

  private persist(job: JobRecord): void {
    const dir = this.jobDir(job.id);
    mkdirSync(dir, { recursive: true });
    writeJsonAtomic(join(dir, "job.json"), job);
  }

  /** Start queued jobs while slots are free. */
  private pump(): void {
    while (this.running.size < this.opts.limit && this.queue.length > 0) {
      this.launch(this.queue.shift()!);
    }
  }

  private launch(id: string): void {
    const job = this.jobs.get(id)!;
    const entry: { child?: ChildProcess; cancelled: boolean; settled: Promise<void> } = {
      cancelled: false,
      settled: Promise.resolve(),
    };
    job.model = this.currentModel();
    job.status = "running";
    job.startedAt = new Date().toISOString();
    this.persist(job);
    this.running.set(id, entry);

    const args = [
      ...this.opts.forwardArgs,
      "--prompt",
      job.prompt,
      "--answer-only",
      "--model",
      job.model,
    ];
    const env = {
      [JOB_ROLE_ENV]: "1",
      SLASK_JOB_ID: id,
      [JOB_WRITE_ENV]: job.write ? "1" : "0",
      // Own undo record: a job must never overwrite the workspace's /undo snapshot.
      SLASK_SNAPSHOT_FILE: join(this.jobDir(id), "snapshot.json"),
    };
    entry.settled = new Promise<{ code: number; output: string }>((resolve) =>
      resolve(
        this.opts.run({
          id,
          args,
          env,
          timeoutMs: this.opts.timeoutMs,
          onSpawn: (child) => {
            entry.child = child;
            job.pid = child.pid;
            this.persist(job);
            // Cancelled before the child existed: stop it as soon as it starts.
            if (entry.cancelled) this.signalChild(child, id);
          },
          onOutput: (chunk) => {
            // Runs inside a child's stream handler: a write error here must not crash the REPL.
            try {
              appendFileSync(join(this.jobDir(id), "log.txt"), chunk);
            } catch {
              // log is best-effort
            }
          },
        }),
      ),
    ).then(
      ({ code, output }) => this.finish(id, code, output),
      () => this.finish(id, -2, ""),
    );
  }

  private finish(id: string, code: number, output: string): void {
    const entry = this.running.get(id);
    this.running.delete(id);
    const job = this.jobs.get(id)!;
    const status: JobStatus = entry?.cancelled
      ? "cancelled"
      : code === 0
        ? "done"
        : code === -1
          ? "timeout"
          : "failed";
    if (status === "done") {
      try {
        writeFileSync(join(this.jobDir(id), "result.txt"), output.slice(0, JOB_RESULT_CHARS), "utf8");
      } catch {
        // without result.txt, result() returns null; status still reflects the run
      }
    }
    job.pid = undefined;
    job.exitCode = code;
    this.settle(job, status);
    this.pump();
  }

  /** Move a job to a final status, persist it and notify listeners. */
  private settle(job: JobRecord, status: JobStatus): void {
    job.status = status;
    job.endedAt = new Date().toISOString();
    this.persistQuietly(job);
    const copy = { ...job };
    for (const cb of this.listeners) {
      try {
        cb(copy);
      } catch {
        // a listener must not break the queue
      }
    }
  }

  /** Persist without throwing: a full disk must not wedge the queue; in-memory state stays correct. */
  private persistQuietly(job: JobRecord): void {
    try {
      this.persist(job);
    } catch {
      // ignored on purpose; see comment above
    }
  }

  private signalChild(child: ChildProcess | undefined, id: string): void {
    if (!child) return;
    killChildTree(child, "SIGTERM", true);
    const timer = setTimeout(() => {
      if (this.running.has(id)) killChildTree(child, "SIGKILL", true);
    }, SIGKILL_GRACE_MS);
    timer.unref();
  }

  /**
   * Load jobs from disk. Active jobs whose owner REPL is gone are marked lost and
   * their orphaned child (if any) is stopped. Jobs of a live REPL in the same
   * directory are left alone.
   */
  private recover(): void {
    if (!existsSync(this.opts.dir)) return;
    for (const name of readdirSync(this.opts.dir)) {
      const path = join(this.opts.dir, name, "job.json");
      if (!existsSync(path)) continue;
      let job: JobRecord;
      try {
        job = JSON.parse(readFileSync(path, "utf8")) as JobRecord;
      } catch {
        continue; // unreadable record: leave it on disk, do not guess
      }
      if (!ACTIVE.has(job.status)) {
        this.jobs.set(job.id, job);
        continue;
      }
      if (job.owner !== process.pid && isAlive(job.owner)) {
        this.jobs.set(job.id, job);
        continue;
      }
      if (job.pid !== undefined && isAlive(job.pid)) {
        // Orphan of a dead REPL: its group is ours to stop. pid reuse is a small residual risk.
        killChildTree({ pid: job.pid } as ChildProcess, "SIGTERM", true);
      }
      job.status = "lost";
      job.pid = undefined;
      job.endedAt = new Date().toISOString();
      this.jobs.set(job.id, job);
      this.persistQuietly(job);
    }
  }
}
