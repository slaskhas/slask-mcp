// jobs-test.ts — JobManager (jobs.ts) with an injected fake runner. No child
// processes start and no signals reach real processes: the fake child only
// records the signals it receives, and each test completes jobs by hand.
//
// Covers: level 0 refuses; empty prompt refused; slot limit (1 vs 3); FIFO
// queue; queue-full refusal; exit-code -> status mapping; cancel (queued and
// running, a cancelled run reports "cancelled" not "timeout"); result cap;
// persistence (job.json, log.txt, result.txt); onFinish notifications;
// recovery of orphaned jobs (dead owner -> lost, live owner -> untouched);
// shutdown.

import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChildProcess } from "../child.js";
import { JobManager, JOB_RESULT_CHARS, type JobRecord, type JobRunRequest, type JobRunner } from "../jobs.js";

interface FakeCall {
  req: JobRunRequest;
  child: { pid: number | undefined; signals: string[]; kill(sig: string): boolean };
  finish(code: number, output?: string): void;
}

function fakeRunner(): { run: JobRunner; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const run: JobRunner = (req) =>
    new Promise((resolve) => {
      const child = {
        pid: undefined as number | undefined,
        signals: [] as string[],
        kill(sig: string) {
          this.signals.push(sig);
          return true;
        },
      };
      req.onSpawn(child as unknown as ChildProcess);
      calls.push({
        req,
        child,
        finish: (code, output = "") => resolve({ code, output }),
      });
    });
  return { run, calls };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

const dirs: string[] = [];
let counter = 0;
function freshDir(): string {
  const d = join(tmpdir(), `jobs-test-${process.pid}-${counter++}`);
  dirs.push(d);
  return d;
}

function manager(opts: Partial<ConstructorParameters<typeof JobManager>[0]> & { limit: number }, runner = fakeRunner()) {
  const m = new JobManager({
    dir: freshDir(),
    model: "ollama/small",
    timeoutMs: 60_000,
    run: runner.run,
    ...opts,
  });
  return { m, calls: runner.calls };
}

try {
  // ---- Test 1: level 1 (limit 0) refuses; empty prompt refused ------------
  {
    const { m, calls } = manager({ limit: 0 });
    assert.throws(() => m.start("hi"), /disabled \(level 1\)/);
    const { m: m2 } = manager({ limit: 1 });
    assert.throws(() => m2.start("   "), /prompt is empty/);
    assert(calls.length === 0, "no child spawned");
    console.log("PASS test1 — level 1 refuses jobs; empty prompt refused");
  }

  // ---- Test 2: limit 1 runs one job, queues the next; args and env --------
  {
    const { m, calls } = manager({ limit: 1, forwardArgs: ["--config", "x.json"] });
    const a = m.start("first");
    const b = m.start("second");
    assert(a.status === "running" && b.status === "queued", `statuses: ${a.status}/${b.status}`);
    assert(calls.length === 1, `one child at a time: ${calls.length}`);
    const args = calls[0]!.req.args;
    assert(
      JSON.stringify(args) ===
        JSON.stringify(["--config", "x.json", "--prompt", "first", "--answer-only", "--model", "ollama/small"]),
      `args: ${JSON.stringify(args)}`,
    );
    assert(calls[0]!.req.env.SLASK_JOB_ROLE === "1" && calls[0]!.req.env.SLASK_JOB_WRITE === "0", "job env");
    calls[0]!.finish(0, "ANSWER");
    await tick();
    assert.equal(calls.length, 2, "second launched after first finished");
    assert(m.get(a.id)?.status === "done", `first done: ${m.get(a.id)?.status}`);
    assert(m.result(a.id) === "ANSWER", `result: ${m.result(a.id)}`);
    calls[1]!.finish(3);
    await tick();
    assert(m.get(b.id)?.status === "failed" && m.get(b.id)?.exitCode === 3, "exit 3 -> failed");
    console.log("PASS test2 — limit 1 serializes jobs; args and env");
  }

  // ---- Test 3: limit 3 runs up to three in parallel -----------------------
  {
    const { m, calls } = manager({ limit: 3 });
    for (let i = 0; i < 4; i++) m.start(`p${i}`);
    assert(calls.length === 3, `parallel launches: ${calls.length}`);
    assert(m.list().filter((j) => j.status === "queued").length === 1, "fourth queued");
    calls[0]!.finish(0, "x");
    await tick();
    assert.equal(calls.length, 4, "fourth launched when a slot frees");
    console.log("PASS test3 — limit 3 runs jobs in parallel, queues the rest");
  }

  // ---- Test 4: queue-full refusal -----------------------------------------
  {
    const { m } = manager({ limit: 1, maxQueue: 2 });
    m.start("run");
    m.start("q1");
    m.start("q2");
    assert.throws(() => m.start("q3"), /queue is full \(2 waiting\)/);
    console.log("PASS test4 — queue full refuses");
  }

  // ---- Test 5: exit code -> status mapping --------------------------------
  {
    const cases: Array<[number, string]> = [
      [0, "done"],
      [-1, "timeout"],
      [2, "failed"],
      [-2, "failed"],
    ];
    for (const [code, status] of cases) {
      const { m, calls } = manager({ limit: 1 });
      const j = m.start("x");
      calls[0]!.finish(code);
      await tick();
      assert(m.get(j.id)?.status === status, `code ${code} -> ${m.get(j.id)?.status}, want ${status}`);
    }
    console.log("PASS test5 — exit codes map to done/timeout/failed");
  }

  // ---- Test 6: cancel queued job never launches ---------------------------
  {
    const { m, calls } = manager({ limit: 1 });
    m.start("run");
    const q = m.start("queued");
    const seen: JobRecord[] = [];
    m.onFinish((j) => seen.push(j));
    assert(m.cancel(q.id) === true, "cancel queued");
    assert(m.get(q.id)?.status === "cancelled", "queued -> cancelled");
    calls[0]!.finish(0);
    await tick();
    assert(calls.length === 1, "cancelled job never spawned");
    const sawCancel = seen.filter((j) => j.id === q.id);
    assert(sawCancel.length === 1 && sawCancel[0]!.status === "cancelled", "onFinish saw the queued cancel");
    assert(m.cancel("nope") === false, "unknown id -> false");
    console.log("PASS test6 — cancelling a queued job removes it");
  }

  // ---- Test 7: cancel running job -> SIGTERM, reports cancelled ----------
  {
    const { m, calls } = manager({ limit: 1 });
    const j = m.start("run");
    assert(m.cancel(j.id) === true, "cancel running");
    assert(calls[0]!.child.signals.includes("SIGTERM"), `signals: ${calls[0]!.child.signals}`);
    calls[0]!.finish(-1); // killed child exits with -1
    await tick();
    assert(m.get(j.id)?.status === "cancelled", `status: ${m.get(j.id)?.status}`);
    assert(m.cancel(j.id) === false, "cancel after finish -> false");
    console.log("PASS test7 — cancelled running job reports cancelled, not timeout");
  }

  // ---- Test 8: persistence, log and result cap ----------------------------
  {
    const dir = freshDir();
    const runner = fakeRunner();
    const m = new JobManager({ dir, limit: 1, model: "ollama/small", timeoutMs: 1000, run: runner.run });
    const j = m.start("persist me");
    runner.calls[0]!.req.onOutput("log line\n");
    runner.calls[0]!.finish(0, "x".repeat(JOB_RESULT_CHARS + 500));
    await tick();
    const onDisk = JSON.parse(await readFile(join(dir, j.id, "job.json"), "utf8")) as JobRecord;
    assert(onDisk.status === "done" && onDisk.prompt === "persist me", `job.json: ${JSON.stringify(onDisk)}`);
    assert((await readFile(join(dir, j.id, "log.txt"), "utf8")) === "log line\n", "log.txt");
    assert(m.result(j.id)?.length === JOB_RESULT_CHARS, `result capped: ${m.result(j.id)?.length}`);
    assert(m.log(j.id).includes("log line"), "log() tail");
    console.log("PASS test8 — job.json, log.txt, result.txt and result cap");
  }

  // ---- Test 9: recovery of orphaned jobs ----------------------------------
  {
    const dir = freshDir();
    await mkdir(join(dir, "deadjob"), { recursive: true });
    await mkdir(join(dir, "livejob"), { recursive: true });
    const base = { prompt: "p", write: false, model: "ollama/small", createdAt: "2026-01-01T00:00:00.000Z" };
    // owner 999999 is not a running process: its job is orphaned.
    await writeFile(
      join(dir, "deadjob", "job.json"),
      JSON.stringify({ ...base, id: "deadjob", status: "running", owner: 999999 }),
    );
    // owner = our parent shell is alive: that REPL still owns the job.
    await writeFile(
      join(dir, "livejob", "job.json"),
      JSON.stringify({ ...base, id: "livejob", status: "running", owner: process.ppid }),
    );
    const rec = new JobManager({ dir, limit: 1, model: "ollama/small", timeoutMs: 1000, run: fakeRunner().run });
    assert(rec.get("deadjob")?.status === "lost", `dead owner -> lost: ${rec.get("deadjob")?.status}`);
    assert(rec.get("livejob")?.status === "running", `live owner untouched: ${rec.get("livejob")?.status}`);
    const persisted = JSON.parse(await readFile(join(dir, "deadjob", "job.json"), "utf8")) as JobRecord;
    assert(persisted.status === "lost", "lost persisted");
    console.log("PASS test9 — orphaned jobs become lost; live owners' jobs are left alone");
  }

  // ---- Test 10: shutdown cancels everything and waits -------------------
  {
    const runner = fakeRunner();
    const { m } = manager({ limit: 1 }, runner);
    m.start("running");
    const q = m.start("queued");
    const done = m.shutdown();
    assert(m.get(q.id)?.status === "cancelled", "queued cancelled by shutdown");
    assert(runner.calls[0]!.child.signals.includes("SIGTERM"), "running child signalled");
    runner.calls[0]!.finish(-1);
    await done;
    assert.throws(() => m.start("after"), /shut down/);
    console.log("PASS test10 — shutdown cancels, waits, and refuses new jobs");
  }

  console.log("\nALL JOBS TESTS PASSED");
} finally {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}
