// Multi-line paste for the REPL. node:readline submits on every newline, so a
// pasted block arrives as one prompt per line. We enable bracketed paste mode,
// buffer everything between the paste markers, and insert it as one unit:
// single-line text goes in as-is, multi-line text as a short placeholder whose
// full text is restored when the line is submitted.

import type { EventEmitter } from "node:events";
import type { Interface } from "node:readline";

export const PASTE_ON = "\x1b[?2004h";
export const PASTE_OFF = "\x1b[?2004l";

const PLACEHOLDER_RE = /\[Pasted text #(\d+) \+\d+ lines\]/g;

type Key = { name?: string } | undefined;
type KeyListener = (s: string | undefined, k: Key) => void;

export class PasteBuffer {
  private readonly pastes = new Map<number, string>();
  private next = 1;

  /** Text to insert into the prompt line for a completed paste. */
  store(text: string): string {
    const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    const lines = normalized.split("\n").length;
    if (lines === 1) return normalized;
    const id = this.next++;
    this.pastes.set(id, normalized);
    return `[Pasted text #${id} +${lines} lines]`;
  }

  /** Replace placeholders in a submitted line with their full pasted text. */
  expand(line: string): string {
    return line.replace(PLACEHOLDER_RE, (m, id: string) => this.pastes.get(Number(id)) ?? m);
  }
}

/**
 * Take over the keypress stream from readline: keys between bracketed-paste
 * markers are collected and inserted in one `rl.write`, so the embedded
 * newlines never reach readline's line handler.
 */
export function installPasteGuard(
  input: EventEmitter,
  rl: Pick<Interface, "write">,
  buffer: PasteBuffer,
): void {
  // readline registers its keypress handler on the input; we re-dispatch to it
  // ourselves so we can hold back keys while a paste is in progress.
  const readlineListeners = input.listeners("keypress") as KeyListener[];
  input.removeAllListeners("keypress");
  let pending: string[] | null = null;
  input.on("keypress", (s: string | undefined, k: Key) => {
    if (k?.name === "paste-start") {
      pending = [];
      return;
    }
    if (k?.name === "paste-end") {
      const text = (pending ?? []).join("");
      pending = null;
      rl.write(buffer.store(text));
      return;
    }
    if (pending) {
      pending.push(s ?? "");
      return;
    }
    for (const listener of readlineListeners) listener.call(input, s, k);
  });
}
