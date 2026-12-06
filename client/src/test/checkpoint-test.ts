// checkpoint-test.ts — saveCheckpoint()/loadCheckpoint()/clearCheckpoint()/
// restoreCheckpoint(), no server, no model.
//
// Drives the recovery checkpoint file against throwaway temp dirs, mirroring
// the conventions of state-test.ts.
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearCheckpoint,
  loadCheckpoint,
  restoreCheckpoint,
  saveCheckpoint,
} from "../checkpoint.js";
import type { ConversationMessage } from "../types.js";

const ckPath = (cwd: string) => join(cwd, ".slask-state", "checkpoint.json");

const mkCwd = async (): Promise<string> => {
  const d = join(tmpdir(), `slask-checkpoint-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(d, { recursive: true });
  // Seed the .slask-state dir so raw writeFile(ckPath(d), …) seeding in tests
  // 3 & 4 lands in a real directory (saveCheckpoint would create it itself,
  // but those tests write the checkpoint file directly).
  await mkdir(join(d, ".slask-state"), { recursive: true });
  return d;
};

const userMsg: ConversationMessage = {
  role: "user",
  content: "do a big job",
};
const toolMsg: ConversationMessage = {
  role: "tool",
  tool_call_id: "c1",
  content: "tool output",
};
const assistantToolMsg: ConversationMessage = {
  role: "assistant",
  content: null,
  tool_calls: [
    {
      id: "c1",
      type: "function",
      function: { name: "echo", arguments: '{"x":1}' },
    },
  ],
} as ConversationMessage;

// 1. missing checkpoint → treated as absent (never throws)
{
  const cwd = await mkCwd();
  assert(await loadCheckpoint(cwd) === null);
  const before: ConversationMessage[] = [];
  const r = await restoreCheckpoint(cwd, before);
  assert(r.restored === false);
  assert(r.line === null);
  assert(before.length === 0, "history must be unchanged when nothing to restore");
  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test1 — missing checkpoint reads as absent");
}

// 2. save + load round trip preserves transcript/cwd/model; updatedAt is set
{
  const cwd = await mkCwd();
  const transcript: ConversationMessage[] = [userMsg, assistantToolMsg, toolMsg];
  await saveCheckpoint(cwd, transcript, { model: "ollama/qwen2.5:14b" });
  const ck = await loadCheckpoint(cwd);
  assert(ck !== null, "round-trip load returned null");
  assert(ck.cwd === cwd, `cwd: ${ck?.cwd}`);
  assert(ck.model === "ollama/qwen2.5:14b", `model: ${ck?.model}`);
  assert(
    new Date(ck.updatedAt).getMilliseconds() >= 0 &&
      ck.updatedAt.includes("T"),
    `updatedAt not ISO: ${ck.updatedAt}`
  );
  assert.deepEqual(
    ck.transcript,
    [
      { role: "user", content: "do a big job" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"x":1}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "tool output" },
    ],
    `transcript round trip: ${JSON.stringify(ck.transcript)}`
  );
  assert.deepEqual((await loadCheckpoint(cwd))!.transcript, transcript);
  // restore: pushes into the given history and returns a line mentioning the count
  const history: ConversationMessage[] = [];
  const r = await restoreCheckpoint(cwd, history);
  assert(r.restored === true);
  assert(r.line!.includes("3 message(s)"));
  assert(r.line!.includes("[model: ollama/qwen2.5:14b]"));
  assert.deepEqual(history, transcript);
  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test2 — save/load round trip; restore pushes transcript + line");
}

// 3. cwd mismatch → load returns null (never restores from another project dir)
{
  const a = await mkCwd();
  const b = await mkCwd();
  await saveCheckpoint(a, [userMsg], { model: "m" });
  assert(await loadCheckpoint(b) === null, "cross-dir checkpoint must not load");
  assert(await loadCheckpoint(join(a, "nope")) === null);
  // A file that *looks* right but was written for a different cwd string:
  await writeFile(
    ckPath(b),
    JSON.stringify({ cwd: a, model: "m", updatedAt: "2026-01-01T00:00:00.000Z", transcript: [userMsg] }) + "\n",
    "utf8"
  );
  assert(await loadCheckpoint(b) === null, `mismatched embedded cwd: ${JSON.stringify(await loadCheckpoint(b))}`);
  await rm(a, { recursive: true, force: true });
  await rm(b, { recursive: true, force: true });
  console.log("PASS test3 — cwd mismatch (dir or embedded) → null");
}

// 4. corrupt / wrongly-typed file is tolerated → null (never throws)
{
  const cwd = await mkCwd();
  await writeFile(ckPath(cwd), "{not json", "utf8");
  assert(await loadCheckpoint(cwd) === null);
  await writeFile(
    ckPath(cwd),
    JSON.stringify({ cwd, transcript: [{ role: "tool" }] }) + "\n",
    "utf8"
  ); // tool message without tool_call_id
  assert(await loadCheckpoint(cwd) === null);
  await writeFile(
    ckPath(cwd),
    JSON.stringify({ cwd, transcript: [{ role: "user", content: 5 }] }) + "\n",
    "utf8"
  ); // user content not a string
  assert(await loadCheckpoint(cwd) === null);
  await writeFile(
    ckPath(cwd),
    JSON.stringify({ cwd, transcript: [{ role: "assistant", tool_calls: [{ type: "function" }] }] }) + "\n",
    "utf8"
  ); // assistant tool_calls entry not a FunctionToolCall
  assert(await loadCheckpoint(cwd) === null);
  await saveCheckpoint(cwd, [userMsg]); // overwrites corrupt content
  assert(await loadCheckpoint(cwd) !== null);
  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test4 — corrupt or mistyped checkpoint tolerated");
}

// 5. clearCheckpoint removes the file (missing is a no-op); an empty-transcript
//    checkpoint is valid schema but restore treats it as "nothing to restore"
{
  const cwd = await mkCwd();
  await saveCheckpoint(cwd, [userMsg]);
  assert(await loadCheckpoint(cwd) !== null);
  await clearCheckpoint(cwd);
  assert(await loadCheckpoint(cwd) === null);
  await clearCheckpoint(cwd); // no-op when already gone, never throws
  assert(await loadCheckpoint(cwd) === null); // still absent

  // An empty-transcript checkpoint is valid schema but restore returns
  // restored:false — no stray (empty) history gets injected on startup.
  await saveCheckpoint(cwd, []);
  const emptyCk = await loadCheckpoint(cwd);
  assert(emptyCk !== null && emptyCk.transcript.length === 0);
  assert((await restoreCheckpoint(cwd, [])).restored === false);

  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test5 — clearCheckpoint removes the file (no-op when absent); empty transcript → not restored");
}

// 6. atomic write leaves no .tmp behind
{
  const cwd = await mkCwd();
  await saveCheckpoint(cwd, [userMsg], { model: "m" });
  await saveCheckpoint(cwd, [userMsg, toolMsg], { model: "m" });
  const files = await readdir(join(cwd, ".slask-state"));
  assert(
    files.every((f) => !f.endsWith(".tmp")),
    `stray temp files: ${files.join(", ")}`
  );
  assert(files.includes("checkpoint.json"));
  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test6 — atomic write leaves no temp files");
}

// 7. a write failure is swallowed — warns, does not throw.
// (saveCheckpoint mkdir's its target dir, so a missing dir can't fail the
//  write; point the cwd at a *file* to make the internal mkdir ENOTDIR and
//  force the catch/warning path.)
{
  const base = await mkCwd();
  const fileAsDir = join(base, "file-as-dir");
  await writeFile(fileAsDir, "x");

  const warn = console.error;
  let warned = "";
  console.error = (m: string) => { warned += m; };
  await saveCheckpoint(fileAsDir, [userMsg]);  // fails internally, swallowed
  console.error = warn;
  assert.match(warned, /could not save checkpoint/, `no warning; got: "${warned}"`);
  // (the warning path did not throw)
  await rm(base, { recursive: true, force: true });
  console.log("PASS test7 — write failure warns, does not throw");
}

// 8. tool output is capped; user/assistant text is untouched
{
  const cwd = await mkCwd();
  const long = "x".repeat(2_000_000);
  const userText = "user prompt, never truncated";
  const transcript: ConversationMessage[] = [
    { role: "user", content: userText },
    { role: "assistant", content: "assistant reply, also never truncated" },
    { role: "tool", tool_call_id: "c1", content: long },
  ];
  await saveCheckpoint(cwd, transcript, { model: "m" });
  const raw = await readFile(ckPath(cwd), "utf8");
  const ck = JSON.parse(raw) as {
    transcript: ConversationMessage[];
  };
  const toolCk = ck.transcript.find((m) => m.role === "tool") as {
    role: "tool";
    tool_call_id: string;
    content: string;
  };
  assert(
    toolCk.content.includes("[... truncated"),
    "tool content not truncated in checkpoint"
  );
  assert(toolCk.content.includes("ask for a narrower slice"), "capText notice missing");
  assert(toolCk.content.length < long.length, "capped content still too long");
  // user + assistant content preserved in full (no notice in them)
  const userCk = ck.transcript.find((m) => m.role === "user") as ConversationMessage;
  const asstCk = ck.transcript.find((m) => m.role === "assistant") as ConversationMessage;
  assert(userCk.content === userText, "user content truncated");
  assert(asstCk.content === "assistant reply, also never truncated", "assistant content truncated");
  assert(!ck.transcript.some((m) => m.role === "system"), "system message should not be saved");
  // a short tool message stays untouched
  await rm(cwd, { recursive: true, force: true });
  console.log("PASS test8 — tool content capped with notice; user/assistant untouched");
}

console.log("\nALL CHECKPOINT TESTS PASSED");
process.exit(0);
