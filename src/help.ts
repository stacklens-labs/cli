import { BUILTIN_SPECS, type BuiltinSpec } from "./builtins.js";
import { allPaths, COMMANDS, commandsUnder, GROUP_SUMMARY, humanizeToolNames, type CommandDef } from "./commands.js";
import { exampleFor, GLOBAL_FLAG_DOCS } from "./describe.js";
import { commandFlags, flagSchema } from "./run.js";
import { riskOf, RISK_LABEL } from "./risk.js";
import { typeLabel } from "./schema-flags.js";
import { c, padEnd, type Term } from "./term.js";
import type { ToolDef } from "./mcp.js";

export const BUILTINS: Array<[string, string]> = BUILTIN_SPECS.filter((b) => !b.minor).map((b) => [b.path.join(" "), b.summary]);

const GLOBAL_HELP: Array<[string, string]> = GLOBAL_FLAG_DOCS.map((f) => [
  `${f.short ? `-${f.short}, ` : ""}--${f.name}${f.type === "boolean" ? "" : f.type === "number" ? " <n>" : " <value>"}`,
  f.description,
]);

function table(rows: Array<[string, string]>, t: Term, indent = "  "): string {
  const w = Math.min(34, Math.max(...rows.map(([a]) => a.length)));
  return rows.map(([a, b]) => `${indent}${c.cyan(t, padEnd(a, w))}  ${b}`).join("\n");
}

export function rootHelp(t: Term): string {
  const groups = [...new Set(COMMANDS.map((x) => x.path[0]!))];
  return [
    `${c.bold(t, "stacklens")} — which companies use which technologies, software and vendors.`,
    "",
    c.bold(t, "Example"),
    "  stacklens search hubspot",
    "",
    c.bold(t, "Usage"),
    "  stacklens <command> [subcommand] [args] [flags]",
    "",
    c.bold(t, "Get started"),
    table(BUILTINS, t),
    "",
    c.bold(t, "Data"),
    table(groups.map((g) => [g, GROUP_SUMMARY[g] ?? ""]), t),
    "",
    c.bold(t, "Flags (every command)"),
    table(GLOBAL_HELP, t),
    "",
    c.bold(t, "More examples"),
    "  stacklens init                       # sign in and connect your AI agents",
    "  stacklens products companies software hubspot-crm --country DE --all -o csv > hubspot-de.csv",
    "  stacklens companies unlock stripe notion-so --max-credits 5",
    "",
    `Run ${c.cyan(t, "stacklens <command> --help")} for details (add --json for machines; ${c.cyan(t, "stacklens commands --json")} for everything).`,
    "Docs: https://docs.stacklens.ai",
  ].join("\n");
}

export function groupHelp(prefix: string[], t: Term): string {
  const subs = commandsUnder(prefix);
  const own = COMMANDS.find((x) => x.path.length === prefix.length && x.path.every((w, i) => w === prefix[i]));
  const rows: Array<[string, string]> = subs.map((s) => [
    s.path.slice(prefix.length).join(" ") + (s.positionals?.length ? " " + s.positionals.map((p) => (p.optional ? `[${p.name}${p.variadic ? "…" : ""}]` : `<${p.name}${p.variadic ? "…" : ""}>`)).join(" ") : ""),
    s.summary,
  ]);
  return [
    `${c.bold(t, `stacklens ${prefix.join(" ")}`)} — ${GROUP_SUMMARY[prefix[0]!] ?? own?.summary ?? ""}`,
    "",
    c.bold(t, "Example"),
    `  ${subs[0] ? exampleFor(subs[0]) : `stacklens ${prefix.join(" ")}`}`,
    "",
    c.bold(t, "Commands"),
    table(rows, t),
    "",
    `Run ${c.cyan(t, `stacklens ${prefix.join(" ")} <command> --help`)} for flags and examples.`,
  ].join("\n");
}

function firstParagraph(desc: string, max = 600): string {
  const p = desc.split(/\n\s*\n/)[0] ?? desc;
  return p.length > max ? p.slice(0, max).replace(/\s+\S*$/, "") + " …" : p;
}

export function wrap(text: string, width: number, indent = "  "): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > width - indent.length) {
      lines.push(indent + cur.trim());
      cur = w;
    } else cur += " " + w;
  }
  if (cur.trim()) lines.push(indent + cur.trim());
  return lines.join("\n");
}

export function commandHelp(cmd: CommandDef, t: Term, env: NodeJS.ProcessEnv, tool: ToolDef): string {
  const { props } = commandFlags(cmd, env);
  const schema = flagSchema(cmd, env);
  const req = new Set(schema.required ?? []);
  const posProps = new Set((cmd.positionals ?? []).map((p) => p.prop));
  const usage = `stacklens ${cmd.path.join(" ")}${(cmd.positionals ?? []).map((p) => (p.optional ? ` [${p.name}${p.variadic ? "…" : ""}]` : ` <${p.name}${p.variadic ? "…" : ""}>`)).join("")} [flags]`;
  const risk = riskOf(cmd.tool, { ...(cmd.fixed ?? {}) }, tool.annotations, tool._meta);
  const flagRows: Array<[string, string]> = props
    .filter((p) => !posProps.has(p.prop) || (cmd.positionals ?? []).find((x) => x.prop === p.prop)?.optional)
    .map((p) => {
      const label = p.spec.kind === "bool" ? `--${p.flag} / --no-${p.flag}` : `--${p.flag} ${typeLabel(p.schema)}`;
      const d = (p.schema.description ?? "").replace(/\s+/g, " ");
      return [label + (req.has(p.prop) && !posProps.has(p.prop) ? " *" : ""), d.length > 110 ? d.slice(0, 108).replace(/\s+\S*$/, "") + " …" : d];
    });
  if (cmd.flow === "buy") {
    flagRows.push(["--quote-token <token>", "Buy a quote you already have (skips the quote step; needs --yes)"]);
    flagRows.push(["--idempotency-key <key>", "Reuse to retry a purchase safely"]);
  }
  if (cmd.flow === "export") flagRows.push(["--save [path]", "Download the file (default: its own name; use --save . )"]);
  const allAliases = allPaths(cmd).slice(1).map((p) => `stacklens ${p.join(" ")}`);
  const examples = cmd.examples?.length ? cmd.examples : [exampleFor(cmd)];
  return [
    `${c.bold(t, cmd.summary)}`,
    "",
    c.bold(t, "Example"),
    `  ${examples[0]}`,
    "",
    c.bold(t, "Usage"),
    `  ${usage}`,
    ...(allAliases.length ? [`  ${c.dim(t, `alias: ${allAliases.join(", ")}`)}`] : []),
    "",
    // Tool names in a description are agent words: the help names the CLI command instead (QA 0.1.5).
    wrap(humanizeToolNames(firstParagraph(tool.description)), Math.min(t.columns, 100)),
    "",
    `  ${c.dim(t, `Cost: ${RISK_LABEL[risk]} · tool: ${cmd.tool}`)}`,
    ...(flagRows.length ? ["", c.bold(t, "Flags") + c.dim(t, "  (* required)"), table(flagRows, t)] : []),
    ...(examples.length > 1 ? ["", c.bold(t, "More examples"), ...examples.slice(1).map((e) => `  ${e}`)] : []),
    "",
    c.dim(t, "Global flags: --json, -o, --select, --out, --input, --all, --limit, --yes, --max-credits, --dry-run (see stacklens --help)"),
  ].join("\n");
}

export function toolHelp(tool: ToolDef, t: Term): string {
  const props = Object.entries(tool.inputSchema.properties ?? {});
  const req = new Set(tool.inputSchema.required ?? []);
  const example = `stacklens tools call ${tool.name} ${props.filter(([k]) => req.has(k)).map(([k]) => `--${k.replace(/_/g, "-")} …`).join(" ")}`.trim();
  return [
    c.bold(t, tool.name) + (tool.annotations?.title ? ` — ${tool.annotations.title}` : ""),
    "",
    c.bold(t, "Example"),
    `  ${example}`,
    "",
    wrap(humanizeToolNames(tool.description.replace(/\s+/g, " ")), Math.min(t.columns, 100)),
    "",
    c.bold(t, "Arguments") + c.dim(t, "  (* required)"),
    props.length
      ? table(props.map(([k, s]) => [`${k}${req.has(k) ? " *" : ""} ${typeLabel(s)}`, (s.description ?? "").replace(/\s+/g, " ").slice(0, 120)]), t)
      : "  (none)",
  ].join("\n");
}

export function builtinHelp(b: BuiltinSpec, t: Term): string {
  const usage = `stacklens ${b.path.join(" ")}${(b.positionals ?? []).map((p) => (p.optional ? ` [${p.name}]` : ` <${p.name}>`)).join("")}${b.flags?.length ? " [flags]" : ""}`;
  const rows: Array<[string, string]> = (b.flags ?? []).map((f) => [
    `--${f.name}${f.type === "boolean" ? "" : f.type === "number" ? " <n>" : f.enum ? ` <${f.enum.join("|")}>` : " <value>"}`,
    f.description,
  ]);
  return [
    c.bold(t, b.summary),
    "",
    c.bold(t, "Example"),
    `  ${b.examples[0]}`,
    "",
    c.bold(t, "Usage"),
    `  ${usage}`,
    ...(b.positionals?.length ? ["", ...b.positionals.map((p) => `  <${p.name}>  ${p.description}`)] : []),
    ...(rows.length ? ["", c.bold(t, "Flags"), table(rows, t)] : []),
    ...(b.examples.length > 1 ? ["", c.bold(t, "More examples"), ...b.examples.slice(1).map((e) => `  ${e}`)] : []),
    "",
    c.dim(t, `Output with --json: ${b.output}`),
  ].join("\n");
}
