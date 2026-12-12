// paste-test.ts — multi-line paste handling for the REPL. No TTY needed: the
// guard is driven with a fake keypress emitter and a fake readline interface.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { PasteBuffer, installPasteGuard } from "../paste.js";

const buf = new PasteBuffer();

// store: single line is inserted as-is, trailing newlines dropped.
assert.equal(buf.store("hello"), "hello");
assert.equal(buf.store("hello\n"), "hello");

// store: multi-line becomes a placeholder; CRLF normalised.
const ph = buf.store("line one\r\nline two\nline three\n");
assert.equal(ph, "[Pasted text #1 +3 lines]");

// expand: placeholder restored to full text, surrounding text kept.
assert.equal(buf.expand(`please read ${ph} thanks`), "please read line one\nline two\nline three thanks");
// unknown placeholder left untouched.
assert.equal(buf.expand("[Pasted text #99 +2 lines]"), "[Pasted text #99 +2 lines]");

// guard: keys between paste markers are held back and inserted once; keys
// outside are forwarded to readline's own listener.
{
  const input = new EventEmitter();
  const forwarded: string[] = [];
  input.on("keypress", (s: string | undefined) => forwarded.push(s ?? ""));
  const written: string[] = [];
  const rl = { write: (d: string) => written.push(d) };
  installPasteGuard(input, rl, new PasteBuffer());

  const press = (s: string | undefined, name?: string) => input.emit("keypress", s, { name: name ?? s });
  press("x");
  press(undefined, "paste-start");
  press("a"); press("\n", "enter"); press("b"); press("\r", "enter"); press("c");
  assert.deepEqual(written, [], "nothing inserted before paste-end");
  press(undefined, "paste-end");
  assert.deepEqual(written, ["[Pasted text #1 +3 lines]"]);
  press("y");
  assert.deepEqual(forwarded, ["x", "y"], "only non-paste keys reach readline");
}

console.log("paste-test: all assertions passed");
