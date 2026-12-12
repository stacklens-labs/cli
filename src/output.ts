/**
 * Output. TTY → table (or key/value for one record); pipe → JSON. `-o json|jsonl|csv|yaml|table`,
 * `--select a,b.c`, `--out FILE`.
 *
 * The server's `usage` (credits), `request_id` and `rate_limit` are lifted into `_meta`, which is
 * ALWAYS present in json/jsonl/yaml output when the server returned them — `--quiet` never hides it.
 */
import { c, displayWidth, padEnd, stripAnsi, truncate, type Term } from "./term.js";
import { commandForHint, humanizeToolNames } from "./commands.js";
import { usageError } from "./errors.js";

export type Format = "json" | "jsonl" | "csv" | "yaml" | "table";
export const FORMATS: Format[] = ["json", "jsonl", "csv", "yaml", "table"];

export interface Meta {
  credits_charged?: number;
  credits_balance?: number | null;
  operation?: string | null;
  request_id?: string;
  rate_limit?: unknown;
  pages?: number;
  truncated_at?: number;
  /** `--all` stopped early (a later page refused): what the rows lack and why. */
  incomplete?: { code: string; message: string; exit_code: number };
}

export interface Shaped {
  /** Rows when the answer is a list, else null. */
  rows: Record<string, unknown>[] | null;
  /** The answer without envelope fields (data stays). */
  body: unknown;
  meta: Meta;
  /** A grouped answer (`search`: `data.companies = {total, data: […]}`, …), one entry per group. `rows` then holds
   *  every group's rows in one list, for csv and jsonl. */
  groups?: Array<{ key: string; total: number | undefined; rows: Record<string, unknown>[] }>;
}

const META_KEYS = ["usage", "request_id", "rate_limit"];

export function shape(payload: unknown): Shaped {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { rows: Array.isArray(payload) ? (payload as Record<string, unknown>[]) : null, body: payload, meta: {} };
  }
  const p = payload as Record<string, unknown>;
  const meta: Meta = {};
  const usage = p.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === "object") {
    if (typeof usage.credits_charged === "number") meta.credits_charged = usage.credits_charged;
    if ("credits_balance" in usage) meta.credits_balance = usage.credits_balance as number | null;
    if (usage.operation) meta.operation = usage.operation as string;
  }
  if (typeof p.request_id === "string") meta.request_id = p.request_id;
  if (p.rate_limit) meta.rate_limit = p.rate_limit;
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (!META_KEYS.includes(k)) body[k] = v;
  const isRows = (v: unknown) => Array.isArray(v) && v.every((r) => r && typeof r === "object" && !Array.isArray(r));
  let rows: Record<string, unknown>[] | null = null;
  let groups: Shaped["groups"];
  if ("data" in body) {
    rows = isRows(body.data) ? (body.data as Record<string, unknown>[]) : null;
    // `{data: {companies: {total, data: [...]}, software: {...}}}`: a table per group (QA 10.12: the terminal showed
    // "companies total=1059" and not one name).
    const d = body.data;
    if (!rows && d && typeof d === "object" && !Array.isArray(d)) {
      const entries = Object.entries(d as Record<string, unknown>).filter(
        ([, v]) => v && typeof v === "object" && !Array.isArray(v) && isRows((v as Record<string, unknown>).data),
      );
      if (entries.length && entries.length === Object.keys(d as object).length) {
        groups = entries.map(([key, v]) => {
          const g = v as Record<string, unknown>;
          return { key, total: typeof g.total === "number" ? g.total : undefined, rows: g.data as Record<string, unknown>[] };
        });
        rows = groups.flatMap((g) => g.rows);
      }
    }
  }
  else {
    // No `data`: a body with exactly ONE list of records (docs `hits`, `pages`, `methods`) is that list.
    const lists = Object.keys(body).filter((k) => isRows(body[k]) && (body[k] as unknown[]).length > 0);
    if (lists.length === 1) rows = body[lists[0]!] as Record<string, unknown>[];
  }
  return groups ? { rows, body, meta, groups } : { rows, body, meta };
}

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) {
      const i = Number(part);
      cur = Number.isInteger(i) ? cur[i] : cur.map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>)[part] : undefined));
    } else if (typeof cur === "object") cur = (cur as Record<string, unknown>)[part];
    else return undefined;
  }
  return cur;
}

/** `--select name` on one record: the field is under `data` (`companies get` → `{data: {name}}`), and the person
 *  should not have to know the envelope (QA 10.12: `--select name` printed only `_meta`). */
export function getField(body: unknown, path: string): unknown {
  const v = getPath(body, path);
  if (v !== undefined) return v;
  const d = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).data : undefined;
  return d && typeof d === "object" && !Array.isArray(d) ? getPath(d, path) : undefined;
}

export function selectRows(rows: Record<string, unknown>[], select: string[]): Record<string, unknown>[] {
  return rows.map((r) => Object.fromEntries(select.map((p) => [p, getPath(r, p)])));
}

/**
 * Fields in `--select` that no row has (Mac QA 0.1.12, С2): `--select name,year_founded` printed an empty column, and a
 * misspelt field looked like missing data. Null counts as present: the field exists, the value is unknown.
 */
export function unknownSelected(s: Shaped, select: string[] | undefined): string[] {
  if (!select?.length) return [];
  const rows = s.rows;
  if (rows) {
    if (!rows.length) return [];
    return select.filter((p) => rows.every((r) => getPath(r, p) === undefined));
  }
  return select.filter((p) => getField(s.body, p) === undefined);
}

/** `%D1%8F…` slugs read as text on screen; the data keeps them encoded. */
function readable(s: string): string {
  if (!/%[0-9A-Fa-f]{2}/.test(s)) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** "an HTML page "<title>"" for a string that is a web page (with any "405: " lead kept); undefined otherwise. */
export function htmlSummary(v: string): string | undefined {
  if (!/^\s*(?:[^<]{0,80}:\s*)?<(?:!doctype html|html|head|body)\b/i.test(v)) return undefined;
  const title = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(v)?.[1]?.trim();
  const lead = v.slice(0, v.indexOf("<")).replace(/[:\s]+$/, "").trim();
  return [lead, `an HTML page${title ? ` "${title}"` : ""}`].filter(Boolean).join(": ");
}

/** Short human form of any value, for table cells. */
export function summarize(v: unknown, max = 60): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") {
    // A webhook endpoint that answered with a web page: the cell names it instead of printing its markup
    // (Mac QA 0.1.11: `webhooks deliveries` showed "<!doctype html><html…" in the error column). JSON keeps the body.
    const html = htmlSummary(v);
    if (html !== undefined) return html;
    return readable(v.replace(/\s+/g, " "));
  }
  if (typeof v === "number") {
    // Thousands get separators from 1 000 (Mac QA 0.1.7: "1285" beside "7,122"); a year (founded 1998) stays a year.
    if (Number.isInteger(v)) return Math.abs(v) >= 1000 && !(v >= 1900 && v <= 2100) ? v.toLocaleString("en-US") : String(v);
    // A table cell is read, not computed with: 0.9958183856812262 → 0.9958 (QA 0.1.6). JSON keeps the full value.
    return String(Number(v.toPrecision(4)));
  }
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (Array.isArray(v)) {
    if (v.length === 0) return "";
    if (v.every((x) => x === null || typeof x !== "object")) {
      const s = v.map((x) => summarize(x)).join(", ");
      return s.length <= max ? s : `${truncate(s, max - 6)} (${v.length})`;
    }
    const names = v.map((x) => pickName(x)).filter(Boolean) as string[];
    if (names.length === v.length) {
      const s = names.join(", ");
      return s.length <= max ? s : `${truncate(s, max - 6)} (${v.length})`;
    }
    return `[${v.length} items]`;
  }
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.tool === "string" && (o.args === undefined || (o.args && typeof o.args === "object"))) {
      const cmd = commandForHint(o as { tool: string; args?: Record<string, unknown> });
      if (cmd) return cmd;
    }
    const name = pickName(v);
    if (name) return name;
    const keys = Object.keys(v as object);
    // Empty values say nothing: `whoami` printed "limit=" (Mac QA 0.1.11).
    const scalars = keys.filter((k) => {
      const x = (v as Record<string, unknown>)[k];
      return x !== null && x !== undefined && x !== "" && typeof x !== "object";
    });
    if (scalars.length && scalars.length <= 3) return scalars.map((k) => `${k}=${summarize((v as Record<string, unknown>)[k])}`).join(" ");
    // The keys name what is inside (a detector's filters per source); braces read as code in a table (Mac QA 0.1.7).
    return `${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", …" : ""}`;
  }
  return String(v);
}

function pickName(x: unknown): string | undefined {
  if (!x || typeof x !== "object") return undefined;
  const o = x as Record<string, unknown>;
  for (const k of ["name", "title", "slug", "label", "value", "id"]) if (typeof o[k] === "string" || typeof o[k] === "number") return String(o[k]);
  return undefined;
}

// "heading" right after "title": every hit of one docs page shares the title, the heading is what tells them apart
// (Mac QA 0.1.7: at 60 columns `docs search` showed eight identical "Rate limits /api/rate-limits api" rows).
const PRIORITY = [
  "name", "company_name", "company", "title", "heading", "product_name", "slug", "company_slug", "catalog_type", "value", "count", "hq_country", "industry", "employee_count", "category_l1", "vendor_name", "company_count",
  // A price is what a quote is asked for: it leads, the token follows (QA 0.1.6: the price sat in "20 more columns").
  "credits_required", "would_charge_credits", "unique_company_count", "already_unlocked_count", "balance", "balance_after",
];
const isIdCol = (k: string) => k === "id" || k.endsWith("_id") || k === "uuid" || k.endsWith("_ids");
/** Columns that rarely help at a glance; still in JSON. */
const NOISY = new Set(["next", "actions", "description", "logo_url", "logo", "url_refresh", "links", "_links"]);
/** Navigation hints for agents: kept in JSON, not in a spreadsheet. */
const CSV_SKIP = new Set(["next", "actions", "links", "_links"]);

/** A table cell: ids stay as the server wrote them (594773, not 594,773). */
function cell(k: string, v: unknown): string {
  if (isIdCol(k) && typeof v === "number") return String(v);
  return summarize(v);
}

/** Words broken into lines no wider than the terminal (a 276-character note wrapped wherever the terminal cut it). */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(20, width);
  const out: string[] = [];
  let line = "";
  for (const w of text.split(/\s+/).filter(Boolean)) {
    if (line && displayWidth(line) + 1 + displayWidth(w) > max) {
      out.push(line);
      line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out;
}

const isEmpty = (v: unknown) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

export function columnsOf(rows: Record<string, unknown>[]): string[] {
  const seen: string[] = [];
  for (const r of rows.slice(0, 50)) for (const k of Object.keys(r)) if (!seen.includes(k)) seen.push(k);
  // Rows with no slug are addressed by id (detectors, tables, lists, webhooks): the id is what the next command takes
  // (QA 0.1.6: `detectors list` had no id column, so `detectors progress <id>` could not be called from it).
  const bySlug = seen.some((k) => k === "slug" || k === "company_slug");
  const score = (k: string) => {
    const p = PRIORITY.indexOf(k);
    if (p >= 0) return p;
    if (k === "id" && !bySlug) return 0.5;
    if (NOISY.has(k)) return 1000;
    if (isIdCol(k)) return 500;
    return 100 + seen.indexOf(k);
  };
  return [...seen].sort((a, b) => score(a) - score(b));
}

/** A column name in lines of at most `w`, broken after "_"; at most three lines, the last one cut if it must be. */
export function headerLines(name: string, w: number): string[] {
  if (displayWidth(name) <= w) return [name];
  const parts = name.split(/(?<=_)/);
  const lines: string[] = [];
  let cur = "";
  for (const p of parts) {
    if (cur && displayWidth(cur + p) > w) {
      lines.push(cur);
      cur = p;
    } else cur += p;
  }
  if (cur) lines.push(cur);
  if (lines.length > 3) lines.splice(2, lines.length - 2, lines.slice(2).join(""));
  return lines;
}

/** Aligned table cut to the terminal width. Columns that do not fit are dropped and named. */
export function renderTable(rows: Record<string, unknown>[], t: Term, columns?: string[]): string {
  if (!rows.length) return c.dim(t, "No results.");
  // Columns empty in every row (a locked company's label) say nothing; they stay in JSON.
  const cols = columns ?? columnsOf(rows).filter((k) => !NOISY.has(k) && rows.some((r) => !isEmpty(r[k])));
  const cells = rows.map((r) => cols.map((k) => cell(k, columns ? getPath(r, k) : r[k])));
  const MAX_COL = 48;
  const widths = cols.map((k, i) => Math.min(MAX_COL, Math.max(displayWidth(k), ...cells.map((row) => displayWidth(row[i]!)))));
  // Fit: keep columns left to right while they fit; shrink the widest kept column last.
  const gap = 2;
  const kept: number[] = [];
  let used = 0;
  for (let i = 0; i < cols.length; i++) {
    const w = Math.max(4, widths[i]!);
    // Columns named in --select are all shown, narrowed instead (Mac QA 0.1.8: the fifth selected column was dropped
    // and named "1 more column", the one thing the person asked for).
    if (!columns && used + w + (kept.length ? gap : 0) > t.columns && kept.length >= 2) continue;
    kept.push(i);
    used += w + (kept.length > 1 ? gap : 0);
  }
  // Too wide: take a character at a time from the widest kept column, down to 6 (a header stays readable).
  while (used > t.columns && kept.length) {
    const widest = kept.reduce((a, b) => (widths[b]! > widths[a]! ? b : a));
    if (widths[widest]! <= 6) break;
    widths[widest] = widths[widest]! - 1;
    used -= 1;
  }
  const dropped = cols.filter((_, i) => !kept.includes(i));
  const line = (vals: string[], header: boolean) =>
    kept
      .map((i, j) => {
        const raw = truncate(vals[i]!, widths[i]!);
        const padded = j === kept.length - 1 ? raw : padEnd(raw, widths[i]!);
        if (header) return c.bold(t, padded);
        return isIdCol(cols[i]!) ? c.dim(t, padded) : padded;
      })
      .join(" ".repeat(gap))
      .replace(/\s+$/, "");
  // A header narrower than its name wraps at "_" onto a second (and third) line instead of losing its end
  // (Mac QA 0.1.10 and 0.1.11: five selected columns at 80 showed "revenue_fisca…", "funding_last_r…").
  const heads = cols.map((k, i) => headerLines(k, widths[i]!));
  const depth = Math.max(1, ...kept.map((i) => heads[i]!.length));
  const headRows = Array.from({ length: depth }, (_, l) => line(heads.map((h) => h[l] ?? ""), true));
  const out = [...headRows, ...cells.map((r) => line(r, false))];
  if (dropped.length) {
    // "and N more", not ", …": the sentence ends with its own period (Mac QA 0.1.8: "…, hq_city, ….").
    const named = dropped.slice(0, 5).join(", ") + (dropped.length > 5 ? ` and ${dropped.length - 5} more` : "");
    // The way out is the part that must survive a narrow terminal: the names wrap, the hint is never cut (Mac QA 0.1.7).
    for (const l of wrapText(`${dropped.length} more column${dropped.length > 1 ? "s" : ""}: ${named}. See them with --select or -o json.`, t.columns)) out.push(c.dim(t, l));
  }
  return out.join("\n");
}

const RECORD_NOISY = new Set(["semantics", "links", "_links"]);

/** One record as `key  value` lines; nested arrays of records summarised. */
export function renderRecord(obj: Record<string, unknown>, t: Term, indent = ""): string {
  // `semantics` is a note for an agent; a person reads it in --json (Mac QA 0.1.11: `lists
  // create` printed a whole `semantics` block of cut lines).
  const keys = Object.keys(obj).filter((k) => obj[k] !== null && obj[k] !== undefined && !RECORD_NOISY.has(k) && !(Array.isArray(obj[k]) && (obj[k] as unknown[]).length === 0));
  const w = Math.min(28, Math.max(0, ...keys.map((k) => k.length)));
  const lines: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 3 && indent.length < 4) {
      lines.push(`${indent}${c.bold(t, k)}`);
      lines.push(renderRecord(v as Record<string, unknown>, t, indent + "  "));
      continue;
    }
    const val = truncate(isIdCol(k) && typeof v === "number" ? String(v) : summarize(v, Math.max(20, t.columns - w - 4 - indent.length)), Math.max(10, t.columns - w - 3 - indent.length));
    lines.push(`${indent}${c.dim(t, padEnd(k, w))}  ${isIdCol(k) ? c.dim(t, val) : val}`);
  }
  return lines.join("\n");
}

export function csvCell(v: unknown): string {
  // A number is data, not a formula: `-1.58` stays `-1.58` (Mac QA 0.1.8: `'-1.58` broke the import). Only text that a
  // spreadsheet would run gets the leading apostrophe.
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  const s =
    v === null || v === undefined
      ? ""
      : Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")
        ? v.join("; ")
        : typeof v === "object"
          ? JSON.stringify(v)
          : typeof v === "string"
            ? (htmlSummary(v) ?? v) // a spreadsheet cell, not a web page (Mac QA 0.1.12, С8); JSON keeps the body
            : String(v);
  const formula = /^[=+\-@\t]/.test(s) && !/^[+-]?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s);
  return /[",\n\r]/.test(s) || formula ? `"${(formula ? "'" : "") + s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns ?? columnsOf(rows).filter((k) => !CSV_SKIP.has(k));
  const out = [cols.map(csvCell).join(",")];
  for (const r of rows) out.push(cols.map((k) => csvCell(columns ? getPath(r, k) : r[k])).join(","));
  return out.join("\n");
}

function yamlScalar(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  const s = String(v);
  if (s === "" || /^[\s\-?:,[\]{}#&*!|>'"%@`]|: |#|\n|^(true|false|null|yes|no|~)$|^[\d.+-]+$/i.test(s) || /\s$/.test(s)) return JSON.stringify(s);
  return s;
}

export function toYaml(v: unknown, indent = ""): string {
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    return v
      .map((x) => {
        if (x && typeof x === "object" && Object.keys(x).length) {
          const inner = toYaml(x, indent + "  ");
          return `${indent}- ${inner.slice(indent.length + 2)}`;
        }
        return `${indent}- ${x && typeof x === "object" ? (Array.isArray(x) ? "[]" : "{}") : yamlScalar(x)}`;
      })
      .join("\n");
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>);
    if (!entries.length) return "{}";
    return entries
      .map(([k, x]) => {
        const key = /^[\w.-]+$/.test(k) ? k : JSON.stringify(k);
        if (x && typeof x === "object" && (Array.isArray(x) ? x.length : Object.keys(x).length)) return `${indent}${key}:\n${toYaml(x, indent + "  ")}`;
        return `${indent}${key}: ${x && typeof x === "object" ? (Array.isArray(x) ? "[]" : "{}") : yamlScalar(x)}`;
      })
      .join("\n");
  }
  return indent + yamlScalar(v);
}

const hasMeta = (m: Meta) => Object.keys(m).length > 0;

export interface FormatOptions {
  format: Format;
  select?: string[];
  term: Term;
}

/**
 * A `{tool, args}` hint (`next`, `actions.*`) in machine output also carries the CLI command that does it. Whoever
 * reads CLI JSON runs CLI commands; Mac QA 0.1.10 and 0.1.11 found `"next": {"tool": "stacklens_list_tables"}` with
 * nothing to type. The tool and its args stay for an agent that holds the MCP door too.
 */
/**
 * The CLI command for a `next` the server wrote as a REST path (Mac QA 0.1.12, F3): `lists create` answered
 * `"next": "/v1/company-lists/<id>"`, a path a person cannot type. Only reads with a CLI twin are mapped.
 */
export function commandForRestPath(path: string): string | undefined {
  const m = /^\/v1\/([a-z-]+)(?:\/([^/?#]+))?(?:\?([^#]*))?$/.exec(path);
  if (!m) return undefined;
  const [, kind, id, query] = m;
  const q = new URLSearchParams(query ?? "");
  const one = id ? decodeURIComponent(id) : undefined;
  if (kind === "company-lists" && one) return `stacklens lists get ${one}`;
  if (kind === "companies" && one) return commandForHint({ tool: "stacklens_get_company", args: { company_slug: one } });
  if (kind === "tables" && one) return commandForHint({ tool: "stacklens_read_table", args: { table_id: one } });
  if (kind === "tables" && !one) {
    const project = q.get("project_id");
    return commandForHint({ tool: "stacklens_list_tables", args: project ? { project_id: project } : {} });
  }
  return undefined;
}

/** `next_command` beside a `next` that is a REST path, in every format: the path stays as the server wrote it. */
export function withNextCommand(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  if (typeof o.next !== "string" || o.next_command !== undefined) return v;
  const cmd = commandForRestPath(o.next);
  return cmd ? { ...o, next_command: cmd } : v;
}

export function withCommands(v: unknown, depth = 0): unknown {
  if (depth > 4 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => withCommands(x, depth + 1));
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof o.tool === "string" && o.tool.startsWith("stacklens_") && (o.args === undefined || (o.args && typeof o.args === "object")) && o.command === undefined) {
    const cmd = commandForHint(o as { tool: string; args?: Record<string, unknown> });
    if (cmd) out.command = cmd;
  }
  for (const [k, x] of Object.entries(o)) out[k] = withCommands(x, depth + 1);
  return out;
}

/** The text to print for an answer. */
export function formatOutput(s0: Shaped, o: FormatOptions): string {
  const s1: Shaped = { ...s0, body: withNextCommand(s0.body), rows: s0.rows ? (s0.rows.map(withNextCommand) as typeof s0.rows) : s0.rows };
  const s: Shaped = o.format === "json" || o.format === "jsonl" || o.format === "yaml" ? { ...s1, body: withCommands(s1.body), rows: s1.rows ? (withCommands(s1.rows) as typeof s1.rows) : s1.rows } : s1;
  const sel = o.select?.length ? o.select : undefined;
  let rows = s.rows;
  if (sel && rows) rows = selectRows(rows, sel);
  switch (o.format) {
    case "json": {
      let body: unknown = s.body;
      if (sel) body = rows ? { data: rows } : Object.fromEntries(sel.map((p) => [p, getField(s.body, p)]));
      if (body && typeof body === "object" && !Array.isArray(body)) return JSON.stringify({ ...body, ...(hasMeta(s.meta) ? { _meta: s.meta } : {}) }, null, 2);
      return JSON.stringify(hasMeta(s.meta) ? { data: body, _meta: s.meta } : body, null, 2);
    }
    case "jsonl": {
      const list = rows ?? [sel ? Object.fromEntries(sel.map((p) => [p, getField(s.body, p)])) : s.body];
      const lines = list.map((r) => JSON.stringify(r));
      if (hasMeta(s.meta)) lines.push(JSON.stringify({ _meta: s.meta }));
      return lines.join("\n");
    }
    case "yaml": {
      let body: unknown = s.body;
      if (sel) body = rows ? { data: rows } : Object.fromEntries(sel.map((p) => [p, getField(s.body, p)]));
      const obj = body && typeof body === "object" && !Array.isArray(body) ? { ...body } : { data: body };
      return toYaml(hasMeta(s.meta) ? { ...obj, _meta: s.meta } : obj);
    }
    case "csv": {
      if (rows) return toCsv(rows, sel);
      const one = s.body && typeof s.body === "object" ? ((s.body as Record<string, unknown>).data ?? s.body) : s.body;
      if (one && typeof one === "object" && !Array.isArray(one)) return toCsv([one as Record<string, unknown>], sel);
      throw usageError("This answer is not a table; use -o json or -o yaml.");
    }
    case "table": {
      if (s.groups && !sel) {
        const parts: string[] = [];
        for (const g of s.groups) {
          const title = g.key.charAt(0).toUpperCase() + g.key.slice(1);
          const count = g.total !== undefined ? ` ${c.dim(o.term, `${g.rows.length} of ${g.total.toLocaleString("en-US")}`)}` : "";
          parts.push(`${c.bold(o.term, title)}${count}`);
          // The group title already says what each row is.
          const rows = g.rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "type" && k !== "catalog_type")));
          parts.push(rows.length ? renderTable(rows, o.term) : c.dim(o.term, "No results."));
          parts.push("");
        }
        return parts.join("\n").replace(/\n+$/, "");
      }
      if (rows) {
        const lines = [renderTable(rows, o.term, sel)];
        const b = s.body as Record<string, unknown>;
        const total = typeof b.total === "number" ? b.total : undefined;
        // A locked company shows a few rows and cannot be paged: say why, not "--page N" (QA 10.12).
        const note = ["locked_note", "note"].map((k) => b[k]).find((x) => typeof x === "string" && x.trim()) as string | undefined;
        if (b.locked === true && note) lines.push(...wrapText(humanizeToolNames(note), o.term.columns).map((l) => c.yellow(o.term, l)));
        else if (total !== undefined && total > rows.length) lines.push(c.dim(o.term, `Showing ${rows.length} of ${total.toLocaleString("en-US")}. Next page: --page N, everything: --all.`));
        else if (b.has_more === true) lines.push(c.dim(o.term, `More rows available: --all, or follow next_cursor with --cursor.`));
        return lines.join("\n");
      }
      if (typeof s.body === "string") return s.body;
      const b = s.body as Record<string, unknown>;
      // A documentation page reads as the page itself.
      if (!sel && b && typeof b.markdown === "string") return b.markdown;
      const data = b && typeof b === "object" && "data" in b ? b.data : b;
      const rec = Array.isArray(data) && data.length === 1 && data[0] && typeof data[0] === "object" ? data[0] : data;
      if (rec && typeof rec === "object" && !Array.isArray(rec)) {
        const obj = sel ? Object.fromEntries(sel.map((p) => [p, getPath(rec, p)])) : (rec as Record<string, unknown>);
        const extra = rec === b ? {} : Object.fromEntries(Object.entries(b).filter(([k]) => k !== "data" && k !== "next" && !(k in (obj as object))));
        return renderRecord({ ...obj, ...(sel ? {} : extra) }, o.term);
      }
      return summarize(data, o.term.columns);
    }
  }
}

export function pickFormat(flag: string | undefined, t: Term, outFile?: string): Format {
  if (flag) {
    if (!FORMATS.includes(flag as Format)) throw usageError(`-o must be one of: ${FORMATS.join(", ")}.`);
    return flag as Format;
  }
  if (outFile) {
    const ext = outFile.split(".").pop()?.toLowerCase();
    if (ext === "csv") return "csv";
    if (ext === "jsonl" || ext === "ndjson") return "jsonl";
    if (ext === "yaml" || ext === "yml") return "yaml";
    return "json";
  }
  return t.pretty ? "table" : "json";
}

export function creditsLine(m: Meta, t: Term): string | undefined {
  if (!m.credits_charged) return undefined;
  const left = typeof m.credits_balance === "number" ? ` · ${m.credits_balance.toLocaleString("en-US")} left` : "";
  return c.yellow(t, `Spent ${m.credits_charged.toLocaleString("en-US")} credit${m.credits_charged === 1 ? "" : "s"}${left}`);
}

export { stripAnsi };
