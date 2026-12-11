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
  // The text column wraps under itself instead of running past the terminal (QA 0.1.6); a label wider than the
  // column ("--size-tier <small|medium|…>") puts its text on the next line instead of pushing it right (QA 0.1.7).
  const room = Math.max(30, t.columns - indent.length - w - 2);
  const hang = " ".repeat(indent.length + w + 2);
  return rows
    .map(([a, b]) => {
      const lines = b ? wrap(b, room, "").split("\n") : [""];
      if (a.length > w) return [`${indent}${c.cyan(t, a)}`, ...lines.map((l) => hang + l)].join("\n");
      return [`${indent}${c.cyan(t, padEnd(a, w))}  ${lines[0]}`, ...lines.slice(1).map((l) => hang + l)].join("\n");
    })
    .join("\n");
}

/**
 * A shell command as help shows it: one line when it fits, otherwise broken between words with ` \\` so it still
 * pastes and runs (Mac QA 0.1.10: examples of 100 characters on an 80-column terminal). Quoted words stay whole.
 */
export function shellLines(command: string, width: number, indent = "  "): string {
  if (indent.length + command.length <= width) return indent + command;
  const words = command.match(/(?:'[^']*'|"[^"]*"|\S)+/g) ?? [command];
  const lines: string[] = [];
  let cur = "";
  let pad = indent;
  for (const w of words) {
    if (cur && pad.length + cur.length + 1 + w.length + 2 > width) {
      lines.push(`${pad}${cur} \\`);
      pad = indent + "    ";
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  lines.push(pad + cur);
  return lines.join("\n");
}

/**
 * A schema description as help text: agent tool names become CLI commands, and a long one ends at a sentence,
 * never mid-word (QA 0.1.6: "spelled as stacklens_company_filter_values …", "--select or -o js…").
 */
export function flagText(description: string | undefined, flags: Record<string, string> = {}): string {
  return helpText((description ?? "").replace(/\s+/g, " ").trim(), flags);
}

/**
 * Text written for agents, made readable in a terminal (Mac QA 0.1.7): tool names become commands, Markdown bold
 * goes, and an argument name this command takes as a flag is spelled as that flag (`employees_min` → `--employees-min`).
 * Nothing is cut.
 */
export function helpText(text: string, flags: Record<string, string> = {}): string {
  let out = humanizeToolNames(text).replace(/\*\*([^*]+)\*\*/g, "$1");
  for (const [prop, flag] of Object.entries(flags)) {
    if (!prop.includes("_")) {
      // A one-word name is an ordinary word too: only its `code` spelling is the argument, and not when it sits in a
      // list of the data's own field names (Mac QA 0.1.8: "`slug`, `linkedin`, `website`, `--name`").
      out = out.replace(new RegExp(`\`${prop}\``, "g"), (m, at: number, whole: string) => {
        const head = whole.slice(Math.max(0, at - 80), at);
        const tail = whole.slice(at + m.length);
        const before = /`([a-z_]+)`(?:\s*\([^)]*\))?(?:,| and| or)\s*$/.exec(head)?.[1];
        const after = /^(?:,| and| or)\s*`([a-z_]+)`/.exec(tail)?.[1];
        const fieldList = [before, after].some((w) => w !== undefined && !(w in flags));
        // A field of the data, not the argument (Mac QA 0.1.9): "each row's `status`", "narrow a `name` match".
        const field = /(?:'s|’s) $/.test(head) || /^ match/.test(tail);
        return fieldList || field ? m : `\`--${flag}\``;
      });
      continue;
    }
    // A name with `_` is spelled differently as a flag (`employees_min` → `--employees-min`). Not inside a JSON key
    // (`"company_list_id": null`), and not where the text means the value a response carries ("`row_id` values
    // from …", "the row's `matched_by`").
    // Nor a `key: value` pair ("`needs_check: true`"), nor the last of a list of the data's fields ("`key` (…),
    // `fields` (…) and `needs_check`, the app's 'Check match'", Mac QA 0.1.9).
    const re = new RegExp(`(?<!["\\w-])(\`?)\\b${prop}\\b(\`?)(?!\`?["\\w:])(?!\`? values? from)(?!\`? with \`(?:asc|desc)\`)`, "g");
    out = out.replace(re, (m, _a: string, _b: string, at: number, whole: string) => {
      const head = whole.slice(Math.max(0, at - 80), at);
      if (/(?:'s|’s) $/.test(head)) return m;
      const before = /`([a-z_]+)`(?:\s*\([^)]*\))?(?:,| and| or)\s*$/.exec(head)?.[1];
      return before !== undefined && !(before in flags) ? m : `\`--${flag}\``;
    });
  }
  return out;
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
    shellLines("stacklens products companies software hubspot-crm --country DE --all -o csv > hubspot-de.csv", t.columns),
    "  stacklens companies unlock stripe notion-so --max-credits 5",
    "",
    `Run ${c.cyan(t, "stacklens <command> --help")} for details.`,
    `Add --json for machines; ${c.cyan(t, "stacklens commands --json")} lists everything.`,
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
    shellLines(subs[0] ? exampleFor(subs[0]) : `stacklens ${prefix.join(" ")}`, t.columns),
    "",
    c.bold(t, "Commands"),
    table(rows, t),
    "",
    `Run ${c.cyan(t, `stacklens ${prefix.join(" ")} <command> --help`)} for flags and examples.`,
  ].join("\n");
}

/** The first paragraph, whole: a rule cut mid-sentence ("Call this BEFORE …") is worse than a long one (Mac QA 0.1.7). */
function firstParagraph(desc: string): string {
  return desc.split(/\n\s*\n/)[0] ?? desc;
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

/**
 * Whether a flag belongs to an action. Descriptions of many-action tools open with the actions they serve
 * ("For `revise`, alongside `--rule`.", "For `create`, `add`, `replace`: …"); a flag that names none serves all.
 */
export function appliesTo(description: string | undefined, action: string): boolean {
  const m = /^\s*For ((?:`[a-z_]+`(?:\s*(?:,|\/|and|or)\s*)?)+)/.exec(description ?? "");
  if (!m) return true;
  return [...m[1]!.matchAll(/`([a-z_]+)`/g)].some((x) => x[1] === action);
}

/**
 * The flag text of a one-action command without the "For `set_cap`." that says which action it serves: the command
 * already is that action, and the name is the tool's word, not the CLI's (Mac QA 0.1.9).
 */
export function withoutActionPrefix(description: string | undefined): string | undefined {
  if (!description) return description;
  const m = /^\s*For (?:`[a-z_]+`(?:\s*(?:,|\/|and|or)\s*)?)+(?:,\s*(alongside [^.:]*))?[.:,]\s*/.exec(description);
  if (!m) return description;
  const rest = (m[1] ? `${m[1]}: ` : "") + description.slice(m[0].length);
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

export function commandHelp(cmd: CommandDef, t: Term, env: NodeJS.ProcessEnv, tool: ToolDef): string {
  const { props } = commandFlags(cmd, env);
  const flagNames = Object.fromEntries(props.map((p) => [p.prop, p.flag]));
  const schema = flagSchema(cmd, env);
  const req = new Set(schema.required ?? []);
  const posProps = new Set((cmd.positionals ?? []).map((p) => p.prop));
  const usage = `stacklens ${cmd.path.join(" ")}${(cmd.positionals ?? []).map((p) => (p.optional ? ` [${p.name}${p.variadic ? "…" : ""}]` : ` <${p.name}${p.variadic ? "…" : ""}>`)).join("")} [flags]`;
  const risk = riskOf(cmd.tool, { ...(cmd.fixed ?? {}) }, tool.annotations, tool._meta);
  const action = typeof cmd.fixed?.action === "string" ? cmd.fixed.action : undefined;
  const flagRows: Array<[string, string]> = props
    .filter((p) => !posProps.has(p.prop) || (cmd.positionals ?? []).find((x) => x.prop === p.prop)?.optional)
    .filter((p) => !action || appliesTo(p.schema.description, action))
    .map((p) => {
      let label = p.spec.kind === "bool" ? `--${p.flag} / --no-${p.flag}` : `--${p.flag} ${typeLabel(p.schema)}`;
      let text = action ? withoutActionPrefix(p.schema.description) : p.schema.description;
      // A long list of values goes into the text, where it wraps, instead of a label wider than the terminal.
      const values = p.schema.enum ?? p.schema.items?.enum;
      if (values && label.length + 4 > t.columns) {
        label = `--${p.flag} <${p.schema.type === "array" ? "values" : "value"}>`;
        text = `One of: ${values.join(", ")}. ${text ?? ""}`.trim();
      }
      return [label + (req.has(p.prop) && !posProps.has(p.prop) ? " *" : ""), flagText(text, flagNames)];
    });
  if (cmd.flow === "buy") {
    flagRows.push(["--quote-token <token>", "Buy a quote you already have (skips the quote step; needs --yes)"]);
    flagRows.push(["--idempotency-key <key>", "Reuse to retry a purchase safely"]);
  }
  if (cmd.flow === "export") flagRows.push(["--save [path]", "Download the file (default: its own name; use --save . )"]);
  const allAliases = allPaths(cmd).slice(1).map((p) => `stacklens ${p.join(" ")}`);
  // A one-action command whose flags are all optional still shows one in its example: `detectors set-cap <id>`
  // alone does nothing (Mac QA 0.1.9).
  const firstFlag = action && !flagRows.some(([l]) => l.endsWith(" *")) ? flagRows.find(([l]) => !l.includes(" / "))?.[0] : undefined;
  const examples = cmd.examples?.length ? cmd.examples : [exampleFor(cmd) + (firstFlag ? ` ${firstFlag}` : "")];
  return [
    c.bold(t, wrap(cmd.summary, t.columns, "")),
    "",
    c.bold(t, "Example"),
    shellLines(examples[0]!, t.columns),
    "",
    c.bold(t, "Usage"),
    `  ${usage}`,
    ...(allAliases.length ? [`  ${c.dim(t, `alias: ${allAliases.join(", ")}`)}`] : []),
    "",
    // Tool names in a description are agent words: the help names the CLI command instead (QA 0.1.5). A command
    // that is ONE action of a many-action tool (`detectors pause`) does not print the tool's text about every other
    // action (Mac QA 0.1.8): its summary says what it does.
    ...(action ? [] : [wrap(helpText(firstParagraph(tool.description), flagNames), Math.min(t.columns, 100)), ""]),
    `  ${c.dim(t, `Cost: ${RISK_LABEL[risk]} · MCP tool: ${cmd.tool}`)}`,
    ...(flagRows.length ? ["", c.bold(t, "Flags") + c.dim(t, "  (* required)"), table(flagRows, t)] : []),
    ...(examples.length > 1 ? ["", c.bold(t, "More examples"), ...examples.slice(1).map((e) => shellLines(e, t.columns))] : []),
    "",
    // Wrapped like the rest: one 122-character line ran past an 80-column terminal (Mac QA 0.1.9).
    c.dim(t, wrap("Global flags: --json, -o, --select, --out, --input, --all, --limit, --yes, --max-credits, --dry-run (see stacklens --help)", Math.min(t.columns, 100), "")),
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
    wrap(helpText(tool.description.replace(/\s+/g, " ")), Math.min(t.columns, 100)),
    "",
    c.bold(t, "Arguments") + c.dim(t, "  (* required)"),
    props.length
      ? table(props.map(([k, s]) => [`${k}${req.has(k) ? " *" : ""} ${typeLabel(s)}`, flagText(s.description)]), t)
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
    c.bold(t, wrap(b.summary, t.columns, "")),
    "",
    c.bold(t, "Example"),
    shellLines(b.examples[0]!, t.columns),
    "",
    c.bold(t, "Usage"),
    `  ${usage}`,
    ...(b.positionals?.length ? ["", table(b.positionals.map((p) => [`<${p.name}>`, p.description]), t)] : []),
    ...(rows.length ? ["", c.bold(t, "Flags"), table(rows, t)] : []),
    ...(b.examples.length > 1 ? ["", c.bold(t, "More examples"), ...b.examples.slice(1).map((e) => shellLines(e, t.columns))] : []),
    "",
    c.dim(t, wrap(`Output with --json: ${b.output}`, t.columns, "")),
  ].join("\n");
}
