/**
 * inputSchema → command-line flags, and parsed flags → tool arguments, validated BEFORE any network
 * call: unknown flags, enum values (with "did you mean"), numbers, required arguments.
 *
 *   string / integer / number   --name value
 *   boolean                     --name / --no-name
 *   enum                        --name value, checked against the enum
 *   array of scalars            --name a --name b   (enum arrays also take a,b)
 *   object / array of objects   --name '{"json":1}' | --name @file.json | --name k=v (repeatable, objects)
 *   anything                    --json '{...}' | --json @file | --json -   (merged first, flags win)
 */
import { readFileSync } from "node:fs";
import { didYouMean, type FlagSpec } from "./args.js";
import { usageError } from "./errors.js";
import type { JsonSchema } from "./mcp.js";

export const kebab = (s: string) => s.replace(/_/g, "-");

export interface PropFlag {
  prop: string;
  flag: string;
  schema: JsonSchema;
  spec: FlagSpec;
}

function typesOf(s: JsonSchema): string[] {
  if (Array.isArray(s.type)) return s.type;
  if (s.type) return [s.type];
  if (s.enum) return [typeof s.enum[0] === "number" ? "number" : "string"];
  return ["string"];
}

function isObjectish(s: JsonSchema): boolean {
  const t = typesOf(s);
  if (t.includes("object")) return true;
  if (t.includes("array")) {
    const it = s.items ? typesOf(s.items) : [];
    return it.length === 1 && it[0] === "object";
  }
  return false;
}

/** Flags of a tool's properties. `hidden` props (fixed by the command, positionals) are skipped. */
export function schemaFlags(schema: JsonSchema, hidden: Iterable<string> = [], reserved: Set<string> = new Set()): PropFlag[] {
  const hide = new Set(hidden);
  const out: PropFlag[] = [];
  for (const [prop, s] of Object.entries(schema.properties ?? {})) {
    if (hide.has(prop)) continue;
    let flag = kebab(prop);
    // A property whose name collides with a global flag gets a prefixed name (`--arg-limit`).
    if (reserved.has(flag)) flag = `arg-${flag}`;
    const t = typesOf(s);
    const kind = t.length === 1 && t[0] === "boolean" ? "bool" : t.includes("array") || (t.includes("object") && !t.includes("array")) ? "multi" : "value";
    // The snake_case spelling is an alias, unless it is itself a global flag (`limit`, `all`, `color`).
    const aliases = prop !== flag && !reserved.has(prop) && !reserved.has(kebab(prop)) ? [prop] : [];
    out.push({ prop, flag, schema: s, spec: { name: flag, kind, aliases } });
  }
  return out;
}

export function readJsonArg(raw: string, what: string): unknown {
  let text = raw;
  if (raw === "-") text = readFileSync(0, "utf8");
  else if (raw.startsWith("@")) {
    try {
      text = readFileSync(raw.slice(1), "utf8");
    } catch (e) {
      throw usageError(`${what}: cannot read ${raw.slice(1)} (${(e as Error).message}).`);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    throw usageError(`${what} is not valid JSON.`, `Example: ${what} '{"key": "value"}'`);
  }
}

/** A list flag's `@file` or `-`: a JSON array as is, otherwise one value per non-empty line. */
export function readListArg(raw: string, what: string): unknown[] {
  let text: string;
  try {
    text = raw === "-" ? readFileSync(0, "utf8") : readFileSync(raw.slice(1), "utf8");
  } catch (e) {
    throw usageError(`${what}: cannot read ${raw.slice(1)} (${(e as Error).message}).`);
  }
  if (/^\s*\[/.test(text)) {
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw usageError(`${what}: ${raw === "-" ? "stdin" : raw.slice(1)} starts like a JSON array but is not valid JSON.`);
    }
    if (Array.isArray(v)) return v;
  }
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

/** `k=v` value: JSON when it parses, a list when it has commas, else the string. */
export function looseValue(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return v.includes(",") ? v.split(",").map((x) => x.trim()).filter(Boolean) : v;
  }
}

function convertScalar(raw: string, s: JsonSchema, flag: string): unknown {
  const t = typesOf(s);
  let value: unknown = raw;
  if (t.includes("integer") || t.includes("number")) {
    const n = Number(raw);
    if (raw.trim() === "" || Number.isNaN(n)) {
      if (!t.includes("string")) throw usageError(`--${flag} needs a number, got "${raw}".`);
    } else {
      if (t.includes("integer") && !Number.isInteger(n) && !t.includes("number")) throw usageError(`--${flag} needs a whole number, got "${raw}".`);
      value = n;
    }
  } else if (t.includes("boolean") && /^(true|false)$/i.test(raw)) {
    value = raw.toLowerCase() === "true";
  }
  if (s.enum) {
    const match = s.enum.find((e) => String(e) === String(value) || String(e).toLowerCase() === String(value).toLowerCase());
    if (match === undefined) {
      const guess = didYouMean(String(value), s.enum.map(String));
      throw usageError(
        `--${flag} must be one of: ${s.enum.join(", ")}. Got "${raw}".`,
        guess ? `Did you mean ${guess}?` : undefined,
      );
    }
    value = match;
  }
  if (typeof value === "number") {
    if (s.minimum !== undefined && value < s.minimum) throw usageError(`--${flag} must be at least ${s.minimum}.`);
    if (s.maximum !== undefined && value > s.maximum) throw usageError(`--${flag} must be at most ${s.maximum}.`);
  }
  return value;
}

/** One property's raw flag value(s) → the argument value. Exported for positionals. */
export function convertProp(raw: string | string[] | boolean, pf: Pick<PropFlag, "flag" | "schema">): unknown {
  const s = pf.schema;
  const t = typesOf(s);
  if (typeof raw === "boolean") return raw;
  const list = Array.isArray(raw) ? raw : [raw];
  if (isObjectish(s)) {
    // one JSON value, or k=v pairs building an object
    if (list.length === 1 && /^\s*[[{]/.test(list[0]!)) return readJsonArg(list[0]!, `--${pf.flag}`);
    if (list.length === 1 && list[0]!.startsWith("@")) return readJsonArg(list[0]!, `--${pf.flag}`);
    if (t.includes("array")) return list.map((x) => (/^\s*[[{]/.test(x) ? readJsonArg(x, `--${pf.flag}`) : x));
    const obj: Record<string, unknown> = {};
    for (const pair of list) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw usageError(`--${pf.flag} takes JSON or key=value, got "${pair}".`, `Example: --${pf.flag} country=DE,FR`);
      obj[pair.slice(0, eq)] = looseValue(pair.slice(eq + 1));
    }
    return obj;
  }
  if (t.includes("array")) {
    // `--rows @rows.json` / `--rows -`: the file IS the list (Mac QA 0.1.8: it went to the server as the one row
    // "@rows.json"). A JSON array gives its items; any other text, one item per non-empty line.
    if (list.length === 1 && (list[0] === "-" || list[0]!.startsWith("@"))) return readListArg(list[0]!, `--${pf.flag}`);
    const item = s.items ?? { type: "string" };
    const split = item.enum || typesOf(item).every((x) => x === "integer" || x === "number");
    const values = split ? list.flatMap((x) => x.split(",").map((v) => v.trim()).filter(Boolean)) : list;
    return values.map((v) => (/^\s*\{/.test(v) && typesOf(item).includes("object") ? readJsonArg(v, `--${pf.flag}`) : convertScalar(v, item, pf.flag)));
  }
  if (list.length > 1) throw usageError(`--${pf.flag} was given ${list.length} times; it takes one value.`);
  return convertScalar(list[0]!, s, pf.flag);
}

/** Validate a complete argument object against the schema (after --json, flags, positionals). */
export function checkArgs(schema: JsonSchema, args: Record<string, unknown>, flagOf: (prop: string) => string = (p) => `--${kebab(p)}`): void {
  const props = schema.properties ?? {};
  const missing = (schema.required ?? []).filter((r) => args[r] === undefined || args[r] === null || args[r] === "");
  if (missing.length) {
    throw usageError(
      `Missing ${missing.length === 1 ? "argument" : "arguments"}: ${missing.map(flagOf).join(", ")}.`,
      "See --help for what each one takes.",
    );
  }
  for (const k of Object.keys(args)) {
    if (!(k in props)) {
      const guess = didYouMean(k, Object.keys(props));
      throw usageError(`The tool takes no argument "${k}".`, guess ? `Did you mean "${guess}"?` : "See --help.");
    }
    const s = props[k]!;
    const v = args[k];
    if (s.enum && v !== null && !s.enum.some((e) => e === v)) {
      const guess = didYouMean(String(v), s.enum.map(String));
      throw usageError(`"${k}" must be one of: ${s.enum.join(", ")}. Got ${JSON.stringify(v)}.`, guess ? `Did you mean ${guess}?` : undefined);
    }
  }
}

/** Compact type label for help: `<string>`, `<n>`, `<a|b|c>`, `<json>`, `<value>…`. */
export function typeLabel(s: JsonSchema): string {
  const t = typesOf(s);
  if (s.enum) return `<${s.enum.join("|")}>`;
  if (isObjectish(s)) return t.includes("array") ? "<json>…" : "<json|k=v>";
  if (t.includes("array")) {
    const item = s.items ?? {};
    return `${item.enum ? `<${item.enum.join("|")}>` : `<${typesOf(item)[0] === "string" ? "value" : typesOf(item)[0]}>`}…`;
  }
  if (t[0] === "boolean") return "";
  if (t[0] === "integer" || t[0] === "number") return "<n>";
  return "<value>";
}
