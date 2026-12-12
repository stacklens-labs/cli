/**
 * Self-description for agents (owner, 09.12): `stacklens commands --json`, `<command> --help --json`,
 * `tools describe --json`. Everything here is DERIVED — from the command map, the tool schemas and
 * the builtin table — so it cannot disagree with what the parser accepts. Field names are a stable
 * contract (README › "For agents").
 */
import { GLOBAL_NAMES } from "./args.js";
import { BUILTIN_SPECS, type BuiltinSpec } from "./builtins.js";
import { allPaths, COMMANDS, RAW_ONLY, type CommandDef } from "./commands.js";
import { EXIT } from "./errors.js";
import type { JsonSchema, ToolDef } from "./mcp.js";
import { riskOf, RISK_LABEL, type Risk } from "./risk.js";
import { commandFlags, flagSchema, toolFor } from "./run.js";
import { VERSION } from "./version.js";

export const GLOBAL_FLAG_DOCS: Array<{ name: string; type: string; description: string; short?: string }> = [
  { name: "json", type: "boolean", description: "Machine mode: JSON on stdout (errors too), never a prompt. The default when stdout is not a terminal." },
  { name: "output", short: "o", type: "string", description: "table | json | jsonl | csv | yaml. json is machine mode, as --json: it never asks, so a confirmation needs --yes" },
  { name: "select", type: "string", description: "Only these fields, comma-separated (a.b for nested)" },
  { name: "out", type: "string", description: "Write the output to a file (format from the extension)" },
  { name: "input", type: "string", description: "Tool arguments as a JSON object: inline, @file or - (stdin). Flags win." },
  { name: "all", type: "boolean", description: "Fetch every page, up to --max-rows" },
  { name: "max-rows", type: "number", description: "Stop --all after this many rows (default 1000)" },
  { name: "limit", type: "number", description: "Rows per page, for commands that return pages" },
  { name: "yes", short: "y", type: "boolean", description: "Consent to spending or an irreversible action" },
  { name: "max-credits", type: "number", description: "Consent to spend up to N credits; anything costing more is refused (exit 8)" },
  { name: "dry-run", type: "boolean", description: "Show the call without making it (no login needed), or the server's own free preview" },
  { name: "no-input", type: "boolean", description: "Never prompt, even in a terminal" },
  { name: "profile", type: "string", description: "Use another saved login" },
  { name: "api-url", type: "string", description: "Another server (default https://app.stacklens.ai)" },
  { name: "quiet", short: "q", type: "boolean", description: "Less on stderr (credits spent still shown)" },
  { name: "no-color", type: "boolean", description: "No colour (also NO_COLOR)" },
  { name: "debug", type: "boolean", description: "Log requests to stderr" },
];

export const EXIT_CODE_DOCS: Record<string, string> = {
  [EXIT.ok]: "ok",
  [EXIT.internal]: "unexpected error (a bug: report it)",
  [EXIT.usage]: "bad arguments or unknown flag",
  [EXIT.auth]: "not logged in, or the key was refused",
  [EXIT.refused]: "refused: needs --yes/--max-credits, cancelled, insufficient credits, no permission",
  [EXIT.unknownTool]: "unknown tool",
  [EXIT.network]: "network error or timeout",
  [EXIT.server]: "server error",
  [EXIT.budget]: "over --max-credits",
};

function flagType(s: JsonSchema): string {
  const t = Array.isArray(s.type) ? s.type.find((x) => x !== "null") : s.type;
  if (t === "array") return `${flagType(s.items ?? {})}[]`;
  return t ?? (s.enum ? "string" : "json");
}

const PLACEHOLDER: Record<string, string> = {
  query: "hubspot", slug: "stripe", catalog_type: "software", company: "stripe.com", product: "hubspot.com",
  name: "'Q1 targets'", column: "country", path: "/api/errors",
};

/** A runnable example for a command that has none: placeholders only where an id is needed. */
export function exampleFor(cmd: CommandDef): string {
  if (cmd.examples?.length) return cmd.examples[0]!;
  const words = (cmd.positionals ?? []).filter((p) => !p.optional).map((p) => PLACEHOLDER[p.name] ?? `<${p.name}>`);
  return ["stacklens", ...cmd.path, ...words].join(" ");
}

function costOf(cmd: CommandDef, tool: ToolDef): { risk: Risk; cost: string; spends: boolean } {
  const risk = cmd.docs ? "read" : riskOf(cmd.flow === "buy" ? "stacklens_buy_technographics" : cmd.tool, { ...(cmd.fixed ?? {}) }, tool.annotations, tool._meta);
  return { risk, cost: RISK_LABEL[risk], spends: risk === "spend" || risk === "standing" };
}

export function commandSpec(cmd: CommandDef, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const tool = toolFor(cmd, env);
  const schema = flagSchema(cmd, env);
  const { props } = commandFlags(cmd, env);
  const req = new Set(schema.required ?? []);
  const posProps = new Set((cmd.positionals ?? []).map((p) => p.prop));
  const flags = props
    .filter((p) => !posProps.has(p.prop) || (cmd.positionals ?? []).find((x) => x.prop === p.prop)?.optional)
    .map((p) => ({
      flag: `--${p.flag}`,
      argument: p.prop,
      type: flagType(p.schema),
      required: req.has(p.prop) && !posProps.has(p.prop),
      ...(p.schema.enum ? { enum: p.schema.enum } : p.schema.items?.enum ? { enum: p.schema.items.enum } : {}),
      ...(p.schema.default !== undefined ? { default: p.schema.default } : {}),
      ...(p.schema.minimum !== undefined ? { minimum: p.schema.minimum } : {}),
      ...(p.schema.maximum !== undefined ? { maximum: p.schema.maximum } : {}),
      repeatable: p.spec.kind === "multi",
      description: (p.schema.description ?? "").replace(/\s+/g, " ").trim(),
    }));
  if (cmd.flow === "buy") {
    flags.push({ flag: "--quote-token", argument: "quote_token", type: "string", required: false, repeatable: false, description: "Buy a quote you already have (from `technographics quote`)" });
    flags.push({ flag: "--idempotency-key", argument: "idempotency_key", type: "string", required: false, repeatable: false, description: "Reuse to retry a purchase safely (default: a new one per run)" });
  }
  if (cmd.flow === "export") flags.push({ flag: "--save", argument: "", type: "string", required: false, repeatable: false, description: "Download the file to this path (. = its own name)" });
  const { risk, cost, spends } = costOf(cmd, tool);
  return {
    command: cmd.path.join(" "),
    aliases: allPaths(cmd).slice(1).map((p) => p.join(" ")),
    summary: cmd.summary,
    tool: cmd.tool,
    door: cmd.docs ? "docs" : "product",
    needs_login: !cmd.docs,
    cost,
    risk,
    spends,
    consent: spends ? ["--yes", "--max-credits"] : risk === "confirm" ? ["--yes"] : [],
    positionals: (cmd.positionals ?? []).map((p) => ({
      name: p.name,
      argument: p.transform === "args.table_id" ? "args.table_id" : p.prop,
      required: !p.optional,
      variadic: Boolean(p.variadic),
      ...(p.transform === "scope" ? { format: "catalog_type:slug (technology:kubernetes, software:hubspot-crm, vendor:hubspot)" } : {}),
    })),
    flags,
    fixed_arguments: cmd.fixed ?? {},
    examples: cmd.examples?.length ? cmd.examples : [exampleFor(cmd)],
    pagination: schema.properties?.page ? "page" : schema.properties?.cursor ? "cursor" : null,
  };
}

export function builtinSpecJson(b: BuiltinSpec): Record<string, unknown> {
  return {
    command: b.path.join(" "),
    summary: b.summary,
    builtin: true,
    positionals: (b.positionals ?? []).map((p) => ({ name: p.name, required: !p.optional, description: p.description })),
    flags: (b.flags ?? []).map((f) => ({ flag: `--${f.name}`, type: f.type, repeatable: Boolean(f.multiple), ...(f.enum ? { enum: f.enum } : {}), description: f.description })),
    examples: b.examples,
    output: b.output,
  };
}

export function commandsJson(env: NodeJS.ProcessEnv): Record<string, unknown> {
  return {
    cli: "stacklens",
    version: VERSION,
    machine_mode: "JSON on stdout when --json is given or stdout is not a terminal; errors as {error:{code,message,next_step,exit_code}}; never a prompt.",
    global_flags: GLOBAL_FLAG_DOCS.map((f) => ({ flag: `--${f.name}`, ...(f.short ? { short: `-${f.short}` } : {}), type: f.type, description: f.description })),
    exit_codes: EXIT_CODE_DOCS,
    builtins: BUILTIN_SPECS.map(builtinSpecJson),
    commands: COMMANDS.map((c) => commandSpec(c, env)),
    raw_only_tools: RAW_ONLY,
  };
}

export function toolJson(tool: ToolDef): Record<string, unknown> {
  const risk = riskOf(tool.name, {}, tool.annotations, tool._meta);
  const cmd = COMMANDS.find((x) => x.tool === tool.name && !x.docs);
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations ?? null,
    _meta: tool._meta ?? null,
    cost: RISK_LABEL[risk],
    spends: tool._meta?.["ai.stacklens/spends"] ?? (risk === "spend" || risk === "standing"),
    command: cmd ? `stacklens ${cmd.path.join(" ")}` : null,
  };
}

/** Names no schema flag may take (they are global): exported for tests. */
export const RESERVED_FLAGS = GLOBAL_NAMES;
