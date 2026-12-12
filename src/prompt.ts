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
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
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

/**
 * Throw away keys typed before the question was asked. With the event loop unable to read the terminal, the Enter
 * pressed at "Press Enter to open the browser…" stayed in the terminal's buffer and answered the NEXT question, init's
 * "Connect Stacklens to them? [Y/n]", with its default: every agent was connected and ~/.zshrc written without
 * consent (Mac QA 0.1.9). `stty` switches the terminal to "return what is there, even nothing" for the drain.
 */
export type Drainer = () => string | void;
let drainer: Drainer = readTypeahead;
/** Tests replace the drain. */
export function setDrainer(d: Drainer | undefined): void {
  drainer = d ?? readTypeahead;
}

/** What the terminal holds before the question: read without waiting, returned (not thrown away: see `collectTypedAhead`). */
function readTypeahead(): string {
  if (!isatty(0)) return "";
  const saved = spawnSync("stty", ["-g"], { stdio: [0, "pipe", "ignore"] });
  const mode = saved.status === 0 ? String(saved.stdout).trim() : "";
  if (!mode) return "";
  if (spawnSync("stty", ["-icanon", "min", "0", "time", "0"], { stdio: [0, "ignore", "ignore"] }).status !== 0) return "";
  const got: Buffer[] = [];
  try {
    const buf = Buffer.alloc(256);
    for (let i = 0; i < 64; i++) {
      let n = 0;
      try {
        n = readSync(0, buf, 0, buf.length, null);
      } catch {
        break; // EAGAIN: nothing waiting
      }
      if (n <= 0) break;
      got.push(Buffer.from(buf.subarray(0, n)));
    }
  } finally {
    spawnSync("stty", [mode], { stdio: [0, "ignore", "ignore"] });
  }
  return Buffer.concat(got).toString("utf8");
}

/**
 * Lines the person typed before the question that reads them (Mac QA 0.1.12, F2). A readline takes a whole chunk from
 * the terminal and answers its question with the first line; the rest of the chunk went nowhere. "x⏎n⏎" pasted at
 * "[Y/n]" got "Please answer y or n." and then waited forever, its "n" lost; "⏎" at "Press Enter" with "n⏎" right
 * behind it lost the "n" inside the sign-in's reader. Every reader now hands such lines over here, and the next question
 * takes them in order before it waits for the keyboard.
 */
const typedAhead: string[] = [];
export function keepTypedAhead(line: string): void {
  typedAhead.push(line);
}
/** Tests start each case from an empty queue. */
export function forgetTypedAhead(): void {
  typedAhead.length = 0;
}

/** Complete lines of `text`; an unfinished last line is dropped (it has no Enter, so it was never an answer). */
function linesOf(text: string): string[] {
  const parts = text.split(/\r\n|\r|\n/);
  parts.pop();
  return parts;
}

/**
 * Before a FIRST question: gather what was typed ahead, then drop the bare Enters. A bare Enter typed before the
 * question was meant for something else (the "Press Enter" line, a wait), and as an answer it would take the
 * question's default, "yes" for init's "Connect Stacklens to them?" (Mac QA 0.1.9, 4g.2). A typed "n" or "y" is an
 * answer the person meant, so it stays (Mac QA 0.1.12, F2).
 */
function collectTypedAhead(): void {
  let text = drainer() ?? "";
  // Only a terminal: answers piped in on stdin were typed ahead on purpose, bare Enters included.
  if (!isatty(0)) {
    typedAhead.push(...linesOf(text));
    return;
  }
  const s = process.stdin as NodeJS.ReadStream & { readableFlowing?: boolean | null; readableLength?: number };
  if (s.readableFlowing !== true) {
    for (let chunk: unknown; (s.readableLength ?? 0) > 0 && (chunk = s.read()) !== null; ) text += String(chunk);
  }
  typedAhead.push(...linesOf(text));
  let bare = false;
  for (let i = typedAhead.length - 1; i >= 0; i--) {
    if (!typedAhead[i]!.trim()) {
      typedAhead.splice(i, 1);
      bare = true;
    }
  }
  // The stale Enter after an early sign-in arrived before the question and is gone: a later bare Enter is an answer.
  if (bare) staleEnter = false;
}

/** The next typed-ahead line, shown after the question as if typed there. */
function takeTypedAhead(question: string): Answer | null {
  const text = typedAhead.shift();
  if (text === undefined) return null;
  process.stderr.write(`${question}${text}\n`);
  return { kind: "answer", text };
}

/** A reader closes one tick after its answer, so the lines that came in the same chunk reach `typedAhead` first. */
let closing: Promise<void> = Promise.resolve();

/** The blocking fallback: the answer, or "unreadable" when even read() gets nothing. */
function askSync(question: string, printed: boolean, drain = true): Answer {
  // Only keys typed before the question is on screen are gathered; the bare Enters among them are thrown away.
  if (!printed) {
    if (drain) collectTypedAhead();
    const queued = takeTypedAhead(question);
    if (queued) return queued;
  }
  if (!printed) process.stderr.write(question);
  const text = syncReader();
  if (text === null) {
    process.stderr.write("\n");
    return { kind: "unreadable" };
  }
  return { kind: "answer", text };
}

/** `drain: false` for a question asked again: keys typed after "Please answer y or n." are the answer (CI of 0.1.12 on
 * macOS: the "n" typed right after the stale Enter was thrown away and the question waited forever). */
export async function ask(question: string, o: { drain?: boolean } = {}): Promise<Answer> {
  await closing;
  if (stdinUnreadable()) {
    if (readError) return askSync(question, false, o.drain !== false);
    const queued = takeTypedAhead(question);
    if (queued) return queued;
    process.stderr.write(`${question}\n`);
    return { kind: "unreadable" };
  }
  if (o.drain !== false) collectTypedAhead();
  const queued = takeTypedAhead(question);
  if (queued) return queued;
  let closed!: () => void;
  closing = new Promise<void>((r) => (closed = r));
  return new Promise<Answer>((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    // Lines after the answer, in the same chunk (a paste, fast typing): the next question's answers.
    rl.on("line", keepTypedAhead);
    let done = false;
    const offCtrlC = exitOnCtrlC();
    const finish = (a: Answer) => {
      if (done) return;
      done = true;
      offCtrlC();
      process.stdin.off("error", fail);
      process.off("SIGINT", interrupted);
      resolve(a);
      setImmediate(() => {
        rl.close();
        closed();
      });
    };
    // The event loop cannot read this terminal: the question is on screen, read the answer with read() instead.
    const fail = () => {
      markStdinBroken();
      if (done) return;
      done = true;
      offCtrlC();
      process.stdin.off("error", fail);
      process.off("SIGINT", interrupted);
      rl.close();
      closed();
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
      closed();
    });
    rl.question(question, (text) => finish({ kind: "answer", text }));
  });
}

/**
 * Ctrl+C read as a byte. While a readline holds the terminal in raw mode, Ctrl+C is the byte 0x03 and readline turns it
 * into its 'SIGINT' event. Mac QA 0.1.9 saw the first Ctrl+C typed the moment the sign-in code appeared do nothing
 * (4 of 4 under expect; the second one exited 130). This listener sees the same bytes and ends the program on 0x03
 * whatever readline made of it. Returns the remover.
 */
export function exitOnCtrlC(input: NodeJS.ReadableStream = process.stdin): () => void {
  const onData = (d: Buffer | string) => {
    if (typeof d === "string" ? d.includes("\x03") : d.includes(0x03)) interrupted();
  };
  input.on("data", onData);
  return () => input.off("data", onData);
}

/**
 * Bun on macOS cannot watch the `/dev/tty` alias (EINVAL kqueue, TASK-4058), so `stacklens init < /dev/tty` could not
 * take a key at "Press Enter" (Mac QA 0.1.9). The terminal's own device (/dev/ttys003) works: that is what the
 * installer already passes. When stdin is the alias, the program runs itself again with stdin on the real device and
 * returns its exit code; null means "carry on here". Only the Bun build on macOS needs it; `force` is for tests.
 */
export function rerunOnOwnTerminal(o: { force?: boolean } = {}): number | null {
  const env = process.env;
  if (env.STACKLENS_TTY_REOPENED) return null;
  if (!o.force && !(process.platform === "darwin" && process.versions.bun)) return null;
  if (!isatty(0)) return null;
  let fd: number | undefined;
  try {
    if (fstatSync(0).rdev !== statSync("/dev/tty").rdev) return null;
    const name = String(spawnSync("ps", ["-o", "tty=", "-p", String(process.pid)], { stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "").trim();
    if (!name || /^[?-]+$/.test(name)) return null;
    const dev = name.startsWith("/") ? name : `/dev/${name}`;
    if (statSync(dev).rdev === statSync("/dev/tty").rdev) return null;
    fd = openSync(dev, "r");
    // The compiled binary's argv[1] is its embedded script ("/$bunfs/root/…"), not an argument to pass on.
    const args = /^(?:\/\$bunfs\/|B:[\\/]~BUN)/.test(process.argv[1] ?? "") ? process.argv.slice(2) : process.argv.slice(1);
    // Ctrl+C reaches both processes; this one waits for the child's answer instead of dying first.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    const r = spawnSync(process.execPath, [...process.execArgv, ...args], { stdio: [fd, "inherit", "inherit"], env: { ...env, STACKLENS_TTY_REOPENED: "1" } });
    process.off("SIGINT", ignore);
    if (r.error) return null;
    if (r.signal) return r.signal === "SIGINT" ? 130 : 128 + 15;
    return r.status ?? 1;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Sign-in was approved (on a phone, in another window) while "Press Enter to open the browser…" still waited. The
 * Enter the person was about to press for THAT line then lands on the next question, init's "Connect Stacklens to
 * them? [Y/n]", already on screen, and took its default: agents connected, ~/.zshrc written, no consent (Mac QA 0.1.11,
 * 4g.2, 3 of 3 at 300 and 1500 ms). Draining cannot tell it from an answer, since it arrives after the question. So the
 * first bare Enter after such a sign-in is not an answer: the question is asked again.
 */
let staleEnter = false;
export function expectStaleEnter(on = true): void {
  staleEnter = on;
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
    const a = await ask(`${question} ${hint} `, { drain: i === 0 });
    if (a.kind === "unreadable") {
      const own = onUnreadable?.();
      return typeof own === "boolean" ? own : defaultYes;
    }
    const t = a.text.trim();
    if (!t && staleEnter) {
      staleEnter = false;
      process.stderr.write(`  Please answer y or n.\n`);
      continue;
    }
    staleEnter = false;
    if (!t) return defaultYes;
    if (YES.test(t)) return true;
    if (NO.test(t)) return false;
    process.stderr.write(`  Please answer y or n.\n`);
  }
  return defaultYes;
}
