/** Terminal capabilities and colour. One object, decided once per run, passed around (testable). */
export interface Term {
  /** stdout is an interactive terminal. */
  isTTY: boolean;
  /** stdin is interactive: we may ask a question. */
  canPrompt: boolean;
  /** stderr is an interactive terminal (spinners, credits line). */
  errTTY: boolean;
  color: boolean;
  truecolor: boolean;
  columns: number;
  ci: boolean;
  quiet: boolean;
  /**
   * A person is reading stdout: a terminal, not CI, not TERM=dumb (owner, 09.12). Only then the
   * default output is a table and Ping is drawn; everything else gets plain JSON. NO_COLOR takes away colour
   * only (no-color.org): many people set it globally, and it turned their tables into JSON (Mac QA 0.1.7).
   */
  pretty: boolean;
}

export interface TermOpts {
  noColor?: boolean;
  quiet?: boolean;
  env?: NodeJS.ProcessEnv;
  stdout?: { isTTY?: boolean; columns?: number };
  stderr?: { isTTY?: boolean };
  stdin?: { isTTY?: boolean };
}

export function detectTerm(o: TermOpts = {}): Term {
  const env = o.env ?? process.env;
  const out = o.stdout ?? process.stdout;
  const err = o.stderr ?? process.stderr;
  const inp = o.stdin ?? process.stdin;
  const ci = Boolean(env.CI && env.CI !== "false" && env.CI !== "0");
  const isTTY = Boolean(out.isTTY);
  const errTTY = Boolean(err.isTTY);
  // no-color.org: present AND not empty disables colour; an empty NO_COLOR is ignored.
  const noColor = o.noColor || Boolean(env.NO_COLOR) || env.TERM === "dumb";
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0";
  const color = !noColor && (forced || isTTY || errTTY);
  const truecolor = color && /truecolor|24bit/i.test(env.COLORTERM ?? "");
  return {
    isTTY,
    errTTY,
    canPrompt: Boolean(inp.isTTY) && (isTTY || errTTY) && !ci,
    color,
    truecolor,
    columns: out.columns && out.columns > 20 ? out.columns : 100,
    ci,
    quiet: Boolean(o.quiet),
    pretty: isTTY && !ci && env.TERM !== "dumb",
  };
}

const esc = (open: string, close: string) => (t: Term, s: string) => (t.color ? `\x1b[${open}m${s}\x1b[${close}m` : s);

export const c = {
  bold: esc("1", "22"),
  dim: esc("2", "22"),
  red: esc("31", "39"),
  green: esc("32", "39"),
  yellow: esc("33", "39"),
  blue: esc("34", "39"),
  cyan: esc("36", "39"),
  /** Brand blue (#1a5cff), truecolor or the 256-colour neighbour. */
  brand: (t: Term, s: string) =>
    !t.color ? s : t.truecolor ? `\x1b[38;2;26;92;255m${s}\x1b[39m` : `\x1b[38;5;27m${s}\x1b[39m`,
};

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
export const stripAnsi = (s: string) => s.replace(ANSI, "");

/** Display width: wide CJK/emoji count as 2. Good enough for table alignment. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of stripAnsi(s)) {
    const cp = ch.codePointAt(0)!;
    if (cp < 32 || (cp >= 0x300 && cp <= 0x36f)) continue;
    w += cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) ? 2 : 1;
  }
  return w;
}

/** Cut a plain string to `max` display columns with an ellipsis. */
export function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(s) <= max) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

export function padEnd(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

export function padStart(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : " ".repeat(width - w) + s;
}
