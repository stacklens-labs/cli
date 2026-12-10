import { createInterface } from "node:readline";
import { resolveAuth, type ResolvedAuth } from "./config.js";
import { CliError, EXIT } from "./errors.js";
import type { FetchLike } from "./mcp.js";
import { detectTerm, type Term } from "./term.js";

export interface Globals {
  output?: string;
  select?: string[];
  out?: string;
  noColor: boolean;
  quiet: boolean;
  profile?: string;
  apiUrl?: string;
  yes: boolean;
  maxCredits?: number;
  dryRun: boolean;
  debug: boolean;
  help: boolean;
  version: boolean;
  all: boolean;
  maxRows: number;
  limit?: number;
  /** Machine mode: JSON on stdout, JSON errors, never a prompt. Implied when stdout is not a TTY. */
  json: boolean;
  /** Tool arguments as JSON (inline, @file or - for stdin). */
  input?: string;
  /** Never prompt, even on a terminal. */
  noInput: boolean;
}

export interface Ctx {
  term: Term;
  env: NodeJS.ProcessEnv;
  g: Globals;
  out: (s: string) => void;
  err: (s: string) => void;
  fetchImpl: FetchLike;
  /** Ask a yes/no question on the terminal. Only called when term.canPrompt. */
  confirm: (question: string) => Promise<boolean>;
  /** Read one line (Enter to continue). */
  waitEnter: (question: string) => Promise<void>;
  auth: () => ResolvedAuth;
  debug: (line: string) => void;
  /** All of stdin as text (secrets: `--with-key`, `--complete -`). */
  readStdin: () => Promise<string>;
  /**
   * Machine mode (owner 09.12: the CLI is for agents first). True with --json, -o json, or when
   * stdout is not a terminal. Data and errors go to stdout as JSON; nothing ever prompts.
   */
  machine: boolean;
  /** A prompt is allowed: a terminal on both ends, not machine mode, no --no-input. */
  interactive: boolean;
}

export function globalsFrom(flags: Record<string, boolean | string | string[]>): Globals {
  const num = (name: string): number | undefined => {
    const v = flags[name];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new CliError(`--${name} needs a non-negative number.`, EXIT.usage);
    return n;
  };
  const str = (name: string) => (typeof flags[name] === "string" ? (flags[name] as string) : undefined);
  return {
    output: str("output"),
    select: str("select")?.split(",").map((s) => s.trim()).filter(Boolean),
    out: str("out"),
    noColor: flags["no-color"] === true,
    quiet: flags.quiet === true,
    profile: str("profile"),
    apiUrl: str("api-url"),
    yes: flags.yes === true,
    maxCredits: num("max-credits"),
    dryRun: flags["dry-run"] === true,
    debug: flags.debug === true,
    help: flags.help === true,
    version: flags.version === true,
    all: flags.all === true,
    maxRows: num("max-rows") ?? 1000,
    limit: num("limit"),
    json: flags.json === true,
    input: str("input"),
    noInput: flags["no-input"] === true,
  };
}

export function makeCtx(g: Globals, over: Partial<Ctx> = {}): Ctx {
  const env = over.env ?? process.env;
  const term = over.term ?? detectTerm({ noColor: g.noColor, quiet: g.quiet, env });
  const ask = (q: string) =>
    new Promise<string>((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      // A terminal that cannot be read (stdin closed, or a read error) answers "" — the default — instead of
      // hanging or crashing the process with an unhandled 'error' (TASK-4058).
      const fail = () => {
        process.stderr.write("\n");
        rl.close();
      };
      process.stdin.once("error", fail);
      rl.once("error", fail); // Bun reports the read error here (TASK-4058)
      rl.once("close", () => {
        process.stdin.off("error", fail);
        resolve("");
      });
      rl.question(q, (a) => {
        resolve(a);
        rl.close();
      });
    });
  const machine = over.machine ?? (g.json || g.output === "json" || !term.isTTY);
  const interactive = over.interactive ?? (term.canPrompt && !machine && !g.noInput);
  const ctx: Ctx = {
    machine,
    interactive,
    term,
    env,
    g,
    out: (s) => process.stdout.write(s.endsWith("\n") ? s : s + "\n"),
    err: (s) => process.stderr.write(s.endsWith("\n") ? s : s + "\n"),
    fetchImpl: fetch,
    confirm: async (q) => /^y(es)?$/i.test((await ask(`${q} [y/N] `)).trim()),
    waitEnter: async (q) => {
      await ask(q);
    },
    auth: () => {
      const a = resolveAuth(g.profile, env);
      return g.apiUrl ? { ...a, apiUrl: g.apiUrl.replace(/\/+$/, "") } : a;
    },
    debug: (line) => {
      if (g.debug) process.stderr.write(`[debug] ${line}\n`);
    },
    readStdin: async () => {
      const chunks: Buffer[] = [];
      for await (const ch of process.stdin) chunks.push(ch as Buffer);
      return Buffer.concat(chunks).toString("utf8");
    },
    ...over,
  };
  return ctx;
}
