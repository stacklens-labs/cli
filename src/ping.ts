/**
 * Ping — the Stacklens mascot, as ANSI half-block pixel art. Visual only (v1 has no chat).
 *
 * A sprite is a grid of one-letter pixels; two grid rows make one terminal line (▀ ▄ █ with fg/bg
 * colours). Truecolor when the terminal says so, 256-colour neighbours otherwise. Ping is OFF when
 * output is piped, colour is off (NO_COLOR / --no-color), --quiet, or CI — callers ask `pingEnabled`.
 */
import type { Term } from "./term.js";

export type PingState = "idle" | "excited" | "exploring" | "onit";

/** . empty · B body blue · L light signal blue · W visor · K eye · G magnifier glass */
const PALETTE: Record<string, { rgb: [number, number, number]; x256: number }> = {
  B: { rgb: [26, 92, 255], x256: 27 },
  L: { rgb: [51, 181, 255], x256: 39 },
  W: { rgb: [244, 247, 255], x256: 255 },
  K: { rgb: [6, 9, 20], x256: 16 },
  G: { rgb: [200, 225, 255], x256: 153 },
};

const BODY = [
  "......BBBBBBBBB......",
  ".....BBBBBBBBBBB.....",
  "...BBBWWWWWWWWWBBB...",
  "...BBBWWWWWWWWWBBB...",
  "...BBBWWWWWWWWWBBB...",
  "...BBBWWWWWWWWWBBB...",
  ".....BBBBBBBBBBB.....",
  "......BBBBBBBBB......",
  ".......BB...BB.......",
  ".......BB...BB.......",
];

const ANTENNA_SIGNAL = [
  "....L...BBB...L......",
  "...L....BBB....L.....",
  "...L.....B.....L.....",
  "....L....B....L......",
];
const ANTENNA_PLAIN = [
  "........BBB..........",
  "........BBB..........",
  ".........B...........",
  ".........B...........",
];
const ANTENNA_WAVES = [
  "........BBB....LLL...",
  "........BBB......LL..",
  ".........B....LL..L..",
  ".........B......L.L..",
];

type Eyes = Array<[row: number, col: number]>;
// Visor rows are BODY rows 2..5, columns 6..14.
const EYES: Record<PingState, Eyes> = {
  idle: [[3, 8], [4, 8], [3, 12], [4, 12]],
  exploring: [[3, 9], [4, 9], [3, 13], [4, 13]],
  // ^ ^
  excited: [[3, 8], [4, 7], [4, 9], [3, 12], [4, 11], [4, 13]],
  // one eye open, one squint (on it)
  onit: [[3, 8], [4, 8], [4, 11], [4, 12], [4, 13]],
};

function setPx(grid: string[], r: number, c: number, ch: string): void {
  const row = grid[r];
  if (row === undefined || c < 0) return;
  const padded = row.padEnd(c + 1, ".");
  grid[r] = padded.slice(0, c) + ch + padded.slice(c + 1);
}

export function sprite(state: PingState): string[] {
  const head = state === "excited" || state === "idle" ? ANTENNA_SIGNAL : state === "onit" ? ANTENNA_WAVES : ANTENNA_PLAIN;
  const body = [...BODY];
  const grid = [...head, ...body];
  const off = head.length;
  for (const [r, c] of EYES[state]) setPx(grid, off + r, c, "K");
  // ears
  for (const r of [3, 4]) {
    setPx(grid, off + r, 2, "B");
    if (state !== "exploring") setPx(grid, off + r, 18, "B");
  }
  if (state === "exploring") {
    // magnifier at the right edge, over the ear
    const glass: Array<[number, number, string]> = [
      [off + 1, 17, "K"], [off + 1, 18, "K"], [off + 1, 19, "K"],
      [off + 2, 16, "K"], [off + 2, 17, "G"], [off + 2, 18, "G"], [off + 2, 19, "G"], [off + 2, 20, "K"],
      [off + 3, 16, "K"], [off + 3, 17, "G"], [off + 3, 18, "G"], [off + 3, 19, "G"], [off + 3, 20, "K"],
      [off + 4, 17, "K"], [off + 4, 18, "K"], [off + 4, 19, "K"],
      [off + 5, 16, "K"], [off + 6, 15, "K"],
    ];
    for (const [r, c, ch] of glass) setPx(grid, r, c, ch);
  }
  if (state === "excited") {
    setPx(grid, 1, 18, "L"); setPx(grid, 2, 19, "L"); setPx(grid, 3, 18, "L"); setPx(grid, 3, 19, "L");
  }
  const width = Math.max(...grid.map((r) => r.length));
  return grid.map((r) => r.padEnd(width, "."));
}

function fg(t: Term, ch: string): string {
  const p = PALETTE[ch]!;
  return t.truecolor ? `38;2;${p.rgb.join(";")}` : `38;5;${p.x256}`;
}
function bg(t: Term, ch: string): string {
  const p = PALETTE[ch]!;
  return t.truecolor ? `48;2;${p.rgb.join(";")}` : `48;5;${p.x256}`;
}

/** Render a sprite to terminal lines (2 pixel rows per line). Requires colour. */
export function render(t: Term, state: PingState): string[] {
  const g = sprite(state);
  const lines: string[] = [];
  for (let r = 0; r < g.length; r += 2) {
    const top = g[r]!;
    const bot = g[r + 1] ?? ".".repeat(top.length);
    let line = "";
    for (let c = 0; c < top.length; c++) {
      const a = top[c]!;
      const b = bot[c]!;
      if (a === "." && b === ".") line += " ";
      else if (a === b) line += `\x1b[${fg(t, a)}m█\x1b[0m`;
      else if (b === ".") line += `\x1b[${fg(t, a)}m▀\x1b[0m`;
      else if (a === ".") line += `\x1b[${fg(t, b)}m▄\x1b[0m`;
      else line += `\x1b[${fg(t, a)};${bg(t, b)}m▀\x1b[0m`;
    }
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines;
}

/**
 * Ping ships with the AI assistant, not before it (owner, 10.12.2026: «персонаж будет в версии с агентом, где будет
 * ИИ ассистент»). The sprites and states stay for that version; until then every screen prints its text alone.
 */
export const PING_SHIPS = false;

export function pingEnabled(t: Term): boolean {
  return PING_SHIPS && t.pretty && t.color && !t.quiet && !t.ci;
}

/** One-line spinner frames: the antenna signal grows and fades. */
export const SPINNER_FRAMES = ["  ·  ", " (·) ", "((·))", "((·))", " (·) ", "  ·  "];

export interface Spinner {
  update(text: string): void;
  stop(final?: string): void;
}

/** Spinner on stderr. A no-op (prints the final line only) when Ping is off. */
export function spinner(t: Term, text: string, stream: NodeJS.WritableStream = process.stderr): Spinner {
  if (!t.errTTY || !t.color || t.ci || t.quiet) {
    return {
      update() {},
      stop(final) {
        if (final && !t.quiet) stream.write(final + "\n");
      },
    };
  }
  let i = 0;
  let label = text;
  const draw = () => {
    const f = SPINNER_FRAMES[i++ % SPINNER_FRAMES.length]!;
    stream.write(`\r\x1b[2K\x1b[38;5;39m${f}\x1b[0m ${label}`);
  };
  draw();
  const timer = setInterval(draw, 140);
  timer.unref?.();
  return {
    update(s) {
      label = s;
    },
    stop(final) {
      clearInterval(timer);
      stream.write("\r\x1b[2K");
      if (final) stream.write(final + "\n");
    },
  };
}

/** Sprite lines side by side with text lines (text vertically centred-ish). */
export function besideText(art: string[], text: string[], gap = 3): string[] {
  const n = Math.max(art.length, text.length);
  const top = Math.max(0, Math.floor((art.length - text.length) / 2));
  const artWidth = 21;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = art[i] ?? "";
    const visible = a.replace(/\x1b\[[0-9;]*m/g, "").length;
    const t = text[i - top] ?? "";
    out.push(a + " ".repeat(Math.max(0, artWidth - visible + gap)) + t);
  }
  return out;
}
