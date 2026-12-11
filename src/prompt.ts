/**
 * Reading one answer from the person at the terminal (TASK-4060).
 *
 * Three outcomes, and each one is decided here once, not at every call site:
 *  - an answer (Enter alone is the empty answer, which the caller reads as its default);
 *  - Ctrl+C, which ends the program with 130 like any other command, instead of counting as "no";
 *  - an unreadable terminal. Bun on macOS cannot read /dev/tty (EINVAL kqueue, TASK-4058) and leaves stdin dead after
 *    the first failure. A second readline on that dead stream emits nothing, the event loop empties and the process
 *    exits 0 in the middle of `init` (QA 10.12: «init < /dev/tty shows the first [y/N] and quits with 0»). So the
 *    first failure is remembered, and every later question returns "unreadable" at once.
 */
import { readSync } from "node:fs";
import { createInterface } from "node:readline";
import { isatty } from "node:tty";

export type Answer = { kind: "answer"; text: string } | { kind: "unreadable" };

let broken = false;
/** The terminal failed with a READ ERROR (not end of input): read() may still get the answer. */
let readError = false;

/** Called by any reader that saw the terminal fail with an error. */
export function markStdinBroken(): void {
  broken = true;
  readError = true;
}

export function stdinUnreadable(): boolean {
  const s = process.stdin as NodeJS.ReadStream & { errored?: unknown; readableEnded?: boolean };
  return broken || s.destroyed || Boolean(s.errored) || s.readableEnded === true;
}

/** Ctrl+C at a question: the same exit as Ctrl+C anywhere else. */
export function interrupted(): never {
  process.stderr.write("\n");
  process.exit(130);
}

/**
 * One line read with blocking read(2), for a terminal the event loop cannot watch. Bun on macOS polls stdin with
 * kqueue, which refuses /dev/tty (EINVAL), so `init < /dev/tty` printed "Could not read the keyboard" 170 ms after the
 * question (Mac QA 0.1.8, F11). A plain read() on the same descriptor works. Ctrl+C keeps its default meaning while
 * it blocks: our handlers are lifted, so the signal ends the process (130) instead of waiting for a handler that the
 * blocked loop could not run. Null: end of input or a descriptor that cannot be read at all.
 */
export type SyncReader = () => string | null;
let syncReader: SyncReader = readLineSync;
/** Tests replace the blocking reader. */
export function setSyncReader(r: SyncReader | undefined): void {
  syncReader = r ?? readLineSync;
}

function readLineSync(): string | null {
  if (!isatty(0)) return null;
  const saved = process.listeners("SIGINT");
  process.removeAllListeners("SIGINT");
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  const nap = new Int32Array(new SharedArrayBuffer(4));
  try {
    for (;;) {
      let n: number;
      try {
        n = readSync(0, one, 0, 1, null);
      } catch (e) {
        // The runtime may have left the descriptor non-blocking: wait a little and read again.
        if ((e as NodeJS.ErrnoException).code === "EAGAIN") {
          Atomics.wait(nap, 0, 0, 30);
          continue;
        }
        return null;
      }
      if (n === 0) return bytes.length ? Buffer.from(bytes).toString("utf8") : null;
      if (one[0] === 0x0a) return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
      bytes.push(one[0]!);
    }
  } finally {
    for (const l of saved) process.on("SIGINT", l as () => void);
  }
}

/** The blocking fallback: the answer, or "unreadable" when even read() gets nothing. */
function askSync(question: string, printed: boolean): Answer {
  if (!printed) process.stderr.write(question);
  const text = syncReader();
  if (text === null) {
    process.stderr.write("\n");
    return { kind: "unreadable" };
  }
  return { kind: "answer", text };
}

export function ask(question: string): Promise<Answer> {
  if (stdinUnreadable()) {
    if (readError) return Promise.resolve(askSync(question, false));
    process.stderr.write(`${question}\n`);
    return Promise.resolve({ kind: "unreadable" });
  }
  return new Promise<Answer>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let done = false;
    const finish = (a: Answer) => {
      if (done) return;
      done = true;
      process.stdin.off("error", fail);
      process.off("SIGINT", interrupted);
      resolve(a);
      rl.close();
    };
    // The event loop cannot read this terminal: the question is on screen, read the answer with read() instead.
    const fail = () => {
      markStdinBroken();
      if (done) return;
      done = true;
      process.stdin.off("error", fail);
      process.off("SIGINT", interrupted);
      rl.close();
      resolve(askSync(question, true));
    };
    process.stdin.once("error", fail);
    rl.once("error", fail); // Bun reports the read error on the interface (TASK-4058)
    rl.on("SIGINT", interrupted);
    // Bun can deliver Ctrl+C as a process signal instead of the interface's event; the default then killed the program
    // with no line break and the shell prompt landed on the question (Mac QA 0.1.7).
    process.on("SIGINT", interrupted);
    // End of input with no answer (Ctrl+D, a closed pipe): nothing more will ever be read.
    rl.once("close", () => {
      if (done) return;
      broken = true;
      process.stderr.write("\n");
      finish({ kind: "unreadable" });
    });
    rl.question(question, (text) => finish({ kind: "answer", text }));
  });
}

const YES = /^(y|yes|ja|si|sí|oui|д|да)$/i;
const NO = /^(n|no|nein|non|н|нет)$/i;

/**
 * A yes/no question with a stated default. Enter takes the default; an answer that is neither yes nor no is asked
 * again (at most twice), not silently read as "no". An unreadable terminal takes the default and says so.
 */
/** `onUnreadable` may give its own answer: a question that writes files must not take "yes" from a keyboard it cannot read. */
export async function askYesNo(question: string, defaultYes: boolean, onUnreadable?: () => boolean | void): Promise<boolean> {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  for (let i = 0; i < 3; i++) {
    const a = await ask(`${question} ${hint} `);
    if (a.kind === "unreadable") {
      const own = onUnreadable?.();
      return typeof own === "boolean" ? own : defaultYes;
    }
    const t = a.text.trim();
    if (!t) return defaultYes;
    if (YES.test(t)) return true;
    if (NO.test(t)) return false;
    process.stderr.write(`  Please answer y or n.\n`);
  }
  return defaultYes;
}
