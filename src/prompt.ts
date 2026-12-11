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
import { createInterface } from "node:readline";

export type Answer = { kind: "answer"; text: string } | { kind: "unreadable" };

let broken = false;

/** Called by any reader that saw the terminal fail. */
export function markStdinBroken(): void {
  broken = true;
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

export function ask(question: string): Promise<Answer> {
  if (stdinUnreadable()) {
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
    const fail = () => {
      markStdinBroken();
      process.stderr.write("\n");
      finish({ kind: "unreadable" });
    };
    process.stdin.once("error", fail);
    rl.once("error", fail); // Bun reports the read error on the interface (TASK-4058)
    rl.on("SIGINT", interrupted);
    // Bun can deliver Ctrl+C as a process signal instead of the interface's event; the default then killed the program
    // with no line break and the shell prompt landed on the question (Mac QA 0.1.7).
    process.on("SIGINT", interrupted);
    // End of input with no answer (Ctrl+D, a closed pipe): nothing more will ever be read.
    rl.once("close", () => {
      if (!done) fail();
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
