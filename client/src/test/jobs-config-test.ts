// jobs-config-test.ts — background-job levels: models.json `jobs` validation and
// resolveJobsConfig precedence (CLI > env > file > default). Network-free: each
// case gets a fresh temp cwd and an injected env object (the shell env is never read).

import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadModelsFile } from "../models.js";
import { resolveJobsConfig } from "../jobs-config.js";

const providers = {
  ollama: {
    baseUrl: "http://127.0.0.1:11434",
    models: [{ id: "small", name: "small" }, { id: "big", name: "big" }],
  },
};

let counter = 0;
async function cwdWith(file: unknown | null): Promise<string> {
  const dir = join(tmpdir(), `jobs-config-test-${process.pid}-${counter++}`);
  await mkdir(dir, { recursive: true });
  if (file !== null) await writeFile(join(dir, "models.json"), JSON.stringify(file), "utf8");
  return dir;
}

async function expectThrow(p: Promise<unknown>, pattern: RegExp, label: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    assert(pattern.test(msg), `${label}: wrong message: ${msg}`);
    return;
  }
  assert.fail(`${label}: expected an error`);
}

const dirs: string[] = [];
const track = async (file: unknown | null) => {
  const d = await cwdWith(file);
  dirs.push(d);
  return d;
};

try {
  // ---- Test 1: no models.json or no jobs key = level 1 --------------------
  {
    const none = await track(null);
    const c1 = await resolveJobsConfig(none, {}, {});
    assert(c1.level === 1 && c1.limit === 0 && c1.model === null, `no file: ${JSON.stringify(c1)}`);
    const plain = await track({ models: { providers } });
    const c2 = await resolveJobsConfig(plain, {}, {});
    assert(c2.level === 1 && c2.limit === 0, `no jobs key: ${JSON.stringify(c2)}`);
    assert(c2.timeoutMs === 30 * 60_000, `default timeout: ${c2.timeoutMs}`);
    console.log("PASS test1 — absent jobs config = level 1");
  }

  // ---- Test 2: level 2 from the file, one slot on the job model -----------
  {
    const d = await track({ models: { providers }, jobs: { level: 2, model: "ollama/big", timeoutMinutes: 5 } });
    const c = await resolveJobsConfig(d, {}, {});
    assert(c.level === 2 && c.limit === 1, `level 2: ${JSON.stringify(c)}`);
    assert(c.model?.selection === "ollama/big", `job model: ${c.model?.selection}`);
    assert(c.timeoutMs === 5 * 60_000, `timeout: ${c.timeoutMs}`);
    console.log("PASS test2 — level 2 from models.json");
  }

  // ---- Test 3: level 3 uses maxParallel; model optional -------------------
  {
    const d = await track({ models: { providers }, jobs: { level: 3, maxParallel: 3 } });
    const c = await resolveJobsConfig(d, {}, {});
    assert(c.level === 3 && c.limit === 3 && c.model === null, `level 3 no model: ${JSON.stringify(c)}`);
    const dflt = await track({ models: { providers }, jobs: { level: 3 } });
    const c2 = await resolveJobsConfig(dflt, {}, {});
    assert(c2.limit === 4, `default maxParallel: ${c2.limit}`);
    console.log("PASS test3 — level 3 maxParallel and optional model");
  }

  // ---- Test 4: precedence CLI > env > file -------------------------------
  {
    const d = await track({ models: { providers }, jobs: { level: 1 } });
    const fromEnv = await resolveJobsConfig(d, {}, { SLASK_JOBS_LEVEL: "2", SLASK_JOB_MODEL: "ollama/small" });
    assert(fromEnv.level === 2 && fromEnv.model?.selection === "ollama/small", `env: ${JSON.stringify(fromEnv)}`);
    const fromCli = await resolveJobsConfig(
      d,
      { level: "3", model: "ollama/big" },
      { SLASK_JOBS_LEVEL: "2", SLASK_JOB_MODEL: "ollama/small" },
    );
    assert(fromCli.level === 3 && fromCli.model?.selection === "ollama/big", `cli: ${JSON.stringify(fromCli)}`);
    console.log("PASS test4 — CLI overrides env overrides file");
  }

  // ---- Test 5: a job child is always level 1 ------------------------------
  {
    const d = await track({ models: { providers }, jobs: { level: 3 } });
    const c = await resolveJobsConfig(d, { level: "3" }, { SLASK_JOB_ROLE: "1" });
    assert(c.level === 1 && c.limit === 0, `job role: ${JSON.stringify(c)}`);
    console.log("PASS test5 — SLASK_JOB_ROLE forces level 1");
  }

  // ---- Test 6: level 2 must have a model from somewhere -------------------
  {
    const d = await track({ models: { providers } });
    await expectThrow(
      resolveJobsConfig(d, { level: "2" }, {}),
      /need a model/,
      "level 2 without model",
    );
    console.log("PASS test6 — level 2 without a model is an error");
  }

  // ---- Test 7: bad level and unknown model fail clearly -------------------
  {
    const d = await track({ models: { providers } });
    await expectThrow(resolveJobsConfig(d, { level: "4" }, {}), /must be 1, 2 or 3/, "bad level");
    await expectThrow(
      resolveJobsConfig(d, { level: "2", model: "ollama/nope" }, {}),
      /nope/,
      "unknown model",
    );
    console.log("PASS test7 — bad level and unknown model rejected");
  }

  // ---- Test 8: models.json validation ------------------------------------
  {
    const base = { models: { providers } };
    const bad: Array<[string, unknown, RegExp]> = [
      ["jobs not an object", { jobs: "yes" }, /"jobs" must be an object/],
      ["level 5", { jobs: { level: 5 } }, /"jobs.level" must be 1, 2 or 3/],
      ["level 2 no model", { jobs: { level: 2 } }, /"jobs.model" is required at level 2/],
      ["maxParallel 0", { jobs: { level: 3, maxParallel: 0 } }, /maxParallel/],
      ["maxParallel 2.5", { jobs: { level: 3, maxParallel: 2.5 } }, /maxParallel/],
      ["timeout 0", { jobs: { timeoutMinutes: 0 } }, /timeoutMinutes/],
    ];
    for (const [label, extra, pattern] of bad) {
      const d = await track({ ...base, ...(extra as object) });
      await expectThrow(loadModelsFile(d), pattern, label);
    }
    const ok = await track({ ...base, jobs: { level: 2, model: "ollama/small" } });
    const loaded = await loadModelsFile(ok);
    assert(loaded?.jobs?.level === 2 && loaded.jobs.model === "ollama/small", "valid jobs loads");
    console.log("PASS test8 — models.json jobs validation");
  }

  console.log("\nALL JOBS-CONFIG TESTS PASSED");
} finally {
  // No process.exit here: a failing assertion must keep a non-zero exit code.
  for (const d of dirs) await rm(d, { recursive: true, force: true });
}
