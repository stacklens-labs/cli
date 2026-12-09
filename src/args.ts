/**
 * Argument parsing, no dependencies. Two passes:
 *   1. `splitCommand` walks argv, skipping GLOBAL flags (whose arity is known up front), and collects
 *      the leading words that name a command.
 *   2. `parseFlags` parses the rest against the command's full flag spec (global + schema flags), so
 *      `--country DE` knows that DE is a value and `--has-github` knows it takes none.
 */
import { usageError } from "./errors.js";

export type FlagKind = "bool" | "value" | "multi";

export interface FlagSpec {
  /** Canonical long name without dashes, kebab-case. */
  name: string;
  kind: FlagKind;
  short?: string;
  /** Extra accepted spellings (snake_case of a schema property, old names). */
  aliases?: string[];
}

export interface Parsed {
  positionals: string[];
  /** bool → true/false, value → string, multi → string[] */
  flags: Record<string, boolean | string | string[]>;
  /** Order of flags as given (for `--arg` repeated etc.). */
  passthrough: string[];
}

export const GLOBAL_FLAGS: FlagSpec[] = [
  { name: "output", kind: "value", short: "o" },
  { name: "select", kind: "value" },
  { name: "out", kind: "value" },
  { name: "no-color", kind: "bool" },
  { name: "quiet", kind: "bool", short: "q" },
  { name: "profile", kind: "value" },
  { name: "api-url", kind: "value" },
  { name: "yes", kind: "bool", short: "y" },
  { name: "max-credits", kind: "value" },
  { name: "dry-run", kind: "bool" },
  { name: "debug", kind: "bool" },
  { name: "help", kind: "bool", short: "h" },
  { name: "version", kind: "bool", short: "V" },
  { name: "all", kind: "bool" },
  { name: "max-rows", kind: "value" },
  { name: "limit", kind: "value" },
  { name: "json", kind: "bool" },
  { name: "input", kind: "value" },
  { name: "no-input", kind: "bool" },
];

export const GLOBAL_NAMES = new Set(GLOBAL_FLAGS.map((f) => f.name));

function index(specs: FlagSpec[]): { long: Map<string, FlagSpec>; short: Map<string, FlagSpec> } {
  const long = new Map<string, FlagSpec>();
  const short = new Map<string, FlagSpec>();
  for (const s of specs) {
    long.set(s.name, s);
    for (const a of s.aliases ?? []) long.set(a, s);
    if (s.short) short.set(s.short, s);
  }
  return { long, short };
}

/** Leading command words, with global flags (and their values) skipped wherever they appear. */
export function splitCommand(argv: string[], isCommandPrefix: (words: string[]) => boolean): { words: string[]; rest: string[] } {
  const { long, short } = index(GLOBAL_FLAGS);
  const words: string[] = [];
  const rest: string[] = [];
  let collecting = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a.startsWith("-") && a !== "-") {
      rest.push(a);
      const name = a.slice(2).split("=")[0]!;
      const spec = a.startsWith("--") ? long.get(name) ?? (name.startsWith("no-") ? long.get(name.slice(3)) : undefined) : short.get(a.slice(1, 2));
      const inline = a.includes("=") || (!a.startsWith("--") && a.length > 2);
      if (spec && spec.kind !== "bool" && !inline && !a.startsWith("--no-") && i + 1 < argv.length) rest.push(argv[++i]!);
      continue;
    }
    if (collecting && isCommandPrefix([...words, a])) {
      words.push(a);
      continue;
    }
    collecting = false;
    rest.push(a);
  }
  return { words, rest };
}

export function parseFlags(argv: string[], specs: FlagSpec[]): Parsed {
  const { long, short } = index(specs);
  const out: Parsed = { positionals: [], flags: {}, passthrough: [] };
  const set = (spec: FlagSpec, value: boolean | string) => {
    if (spec.kind === "multi") {
      const prev = out.flags[spec.name];
      out.flags[spec.name] = [...(Array.isArray(prev) ? prev : []), String(value)];
    } else {
      out.flags[spec.name] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-" || !a.startsWith("-") || /^-\d/.test(a)) {
      out.positionals.push(a);
      continue;
    }
    let name: string;
    let inline: string | undefined;
    let spec: FlagSpec | undefined;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      inline = eq >= 0 ? a.slice(eq + 1) : undefined;
      spec = long.get(name) ?? long.get(name.replace(/_/g, "-"));
      if (!spec && name.startsWith("no-")) {
        const pos = long.get(name.slice(3)) ?? long.get(name.slice(3).replace(/_/g, "-"));
        if (pos?.kind === "bool") {
          if (inline !== undefined) throw usageError(`--${name} takes no value.`);
          set(pos, false);
          continue;
        }
      }
    } else {
      name = a.slice(1, 2);
      inline = a.length > 2 ? a.slice(2).replace(/^=/, "") : undefined;
      spec = short.get(name);
    }
    if (!spec) {
      const all = [...long.keys()];
      const guess = didYouMean(name, all);
      throw usageError(`Unknown flag ${a.split("=")[0]}.`, guess ? `Did you mean --${guess}?` : "See --help for the flags.");
    }
    if (spec.kind === "bool") {
      if (inline === undefined) set(spec, true);
      else if (/^(true|1|yes)$/i.test(inline)) set(spec, true);
      else if (/^(false|0|no)$/i.test(inline)) set(spec, false);
      else throw usageError(`--${spec.name} is a switch: use --${spec.name} or --no-${spec.name}.`);
      continue;
    }
    let value = inline;
    if (value === undefined) {
      if (i + 1 >= argv.length) throw usageError(`--${spec.name} needs a value.`);
      value = argv[++i]!;
    }
    set(spec, value);
  }
  return out;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n]!;
}

export function didYouMean(input: string, options: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestD = Infinity;
  const lower = input.toLowerCase();
  for (const o of options) {
    const d = levenshtein(lower, o.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = o;
    }
  }
  if (best === undefined) return undefined;
  const limit = Math.max(2, Math.floor(input.length / 3));
  return bestD <= limit || best.toLowerCase().startsWith(lower) ? best : undefined;
}
