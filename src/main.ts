/**
 * Entry point: global flags → builtin or curated command → run. Every failure ends as a CliError
 * with an exit code from errors.ts; nothing else calls process.exit.
 *
 * Machine mode (owner, 09.12): with --json, -o json, or stdout not a terminal, stdout carries JSON
 * only — data, or `{"error": {code, message, next_step, exit_code}}` — and nothing ever prompts.
 */
import { GLOBAL_FLAGS, didYouMean, parseFlags, splitCommand } from "./args.js";
import { BUILTIN_SPECS, findBuiltin } from "./builtins.js";
import { allPaths, COMMANDS, commandsUnder, findCommand, GROUP_SUMMARY, humanizeToolNames, RAW_ONLY, setCurrentCommand, type CommandDef } from "./commands.js";
import { complete, completionScript } from "./completion.js";
import { maskKey } from "./config.js";
import { globalsFrom, makeCtx, type Ctx, printsJson } from "./context.js";
import { builtinSpecJson, commandSpec, commandsJson, toolJson } from "./describe.js";
import { doctor, fixPermissions, renderChecks } from "./doctor.js";
import { CliError, EXIT, errorJson, usageError } from "./errors.js";
import { builtinHelp, commandHelp, groupHelp, rootHelp, toolHelp } from "./help.js";
import { init } from "./init.js";
import { applyInstall, clientId, installPlan, installSkill, preview, skillText, SKILL_AGENTS } from "./integrations.js";
import { authList, authStatus, authSwitch, authToken, keyInArgv, login, logout, printJson, whoami } from "./login.js";
import { callTool, catalogue, findTool, initialize, refreshCatalogue, SNAPSHOT, type ToolDef } from "./mcp.js";
import { besideText, pingEnabled, render, spinner } from "./ping.js";
import { riskOf, RISK_LABEL } from "./risk.js";
import { buildPlan, commandFlags, emit, execute } from "./run.js";
import { shape } from "./output.js";
import { c } from "./term.js";
import { maybeNotifyUpdate } from "./update.js";
import { VERSION } from "./version.js";

const BUILTIN_WORDS = new Set(["init", "login", "signup", "logout", "whoami", "auth", "doctor", "commands", "tools", "mcp", "skill", "completion", "__complete", "help", "version"]);

/**
 * Is `words` (so far) a command path? Only KNOWN path words are taken, so a flag's value
 * (`login --email a@b.c`) is never mistaken for a subcommand; positionals stay in `rest`.
 */
function isPrefix(words: string[]): boolean {
  if (words[0] === "help") return words.length === 1 || isPrefix(words.slice(1));
  if (words.length === 1 && BUILTIN_WORDS.has(words[0]!)) return true;
  if (BUILTIN_WORDS.has(words[0]!)) return BUILTIN_SPECS.some((b) => words.length <= b.path.length && words.every((w, i) => b.path[i] === w));
  return COMMANDS.some((cmd) => allPaths(cmd).some((p) => words.length <= p.length && words.every((w, i) => p[i] === w)));
}

export async function main(argv: string[], over: Partial<Ctx> = {}): Promise<number> {
  let ctx: Ctx | undefined;
  try {
    if (argv[0] === "__complete") {
      const out = complete(argv.slice(1), over.env ?? process.env);
      (over.out ?? ((x: string) => process.stdout.write(x + "\n")))(out.join("\n"));
      return EXIT.ok;
    }
    const { words, rest } = splitCommand(argv, isPrefix);
    // Globals are parsed leniently here (command flags come later); unknown flags are left for the command.
    const gflags: Record<string, boolean | string | string[]> = {};
    const lenient = lenientGlobals(rest);
    Object.assign(gflags, lenient);
    const g = globalsFrom(gflags);
    ctx = makeCtx(g, over);
    if (keyInArgv(argv)) {
      ctx.err(c.yellow(ctx.term, "Warning: an API key is on the command line, where shell history and `ps` keep it. Use STACKLENS_API_KEY or `stacklens login --with-key` (stdin)."));
    }
    if (g.version && words.length === 0) {
      ctx.out(ctx.machine && g.json ? JSON.stringify({ version: VERSION }) : VERSION);
      return EXIT.ok;
    }
    const code = await dispatch(ctx, words, rest);
    if (words[0] !== "__complete") await maybeNotifyUpdate(ctx);
    return code;
  } catch (e) {
    return report(e, ctx, argv, over);
  }
}

function lenientGlobals(rest: string[]): Record<string, boolean | string> {
  const out: Record<string, boolean | string> = {};
  const byLong = new Map(GLOBAL_FLAGS.map((f) => [f.name, f]));
  const byShort = new Map(GLOBAL_FLAGS.filter((f) => f.short).map((f) => [f.short!, f]));
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") break;
    let spec;
    let inline: string | undefined;
    if (a.startsWith("--")) {
      const [n, v] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      spec = byLong.get(n);
      inline = v;
    } else if (/^-[a-zA-Z]/.test(a)) {
      spec = byShort.get(a[1]!);
      inline = a.length > 2 ? a.slice(2).replace(/^=/, "") : undefined;
    }
    if (!spec) continue;
    if (spec.kind === "bool") out[spec.name] = inline === undefined ? true : !/^(false|0|no)$/i.test(inline);
    else if (inline !== undefined) out[spec.name] = inline;
    else if (i + 1 < rest.length) out[spec.name] = rest[++i]!;
  }
  return out;
}

function report(e: unknown, ctx: Ctx | undefined, argv: string[], over: Partial<Ctx>): number {
  const err = ctx?.err ?? over.err ?? ((s: string) => process.stderr.write(s + "\n"));
  const out = ctx?.out ?? over.out ?? ((s: string) => process.stdout.write(s + "\n"));
  const machine = ctx ? ctx.machine : argv.includes("--json") || !(over.term?.isTTY ?? process.stdout.isTTY);
  const t = ctx?.term;
  const raw =
    e instanceof CliError
      ? e
      : new CliError(`Unexpected error: ${(e as Error)?.message ?? String(e)}`, EXIT.internal, "Please report it with `stacklens --version` and the command you ran.");
  // Whoever reads a CLI error, person or agent, runs CLI commands: MCP tool names become commands (QA 10.12), and
  // an empty message never reaches the screen.
  const message = humanizeToolNames(raw.message.trim() || `Something went wrong (exit ${raw.exitCode}).`);
  const ce = new CliError(
    message,
    raw.exitCode,
    raw.hint ? (machine ? nextStepOnly(humanizeToolNames(raw.hint)) : dropRepeatedHint(message, humanizeToolNames(raw.hint))) : undefined,
    raw.apiCode,
    raw.details,
    raw.cliCode,
    raw.extra,
  );
  if (machine) {
    out(JSON.stringify(errorJson(ce)));
    if (!(e instanceof CliError) || ctx?.g.debug) err(String((e as Error)?.stack ?? e));
    return ce.exitCode;
  }
  // A person who answered "no" made no error (Mac QA 0.1.9: "Error: Cancelled. Nothing was changed.").
  if (ce.cliCode === "cancelled") err(ce.message);
  else err(t ? c.red(t, `Error: ${ce.message}`) : `Error: ${ce.message}`);
  if (ce.hint) for (const line of ce.hint.split("\n")) err(t ? c.dim(t, line) : line);
  if (ctx?.g.debug && (ce.details || !(e instanceof CliError))) err(e instanceof CliError ? JSON.stringify(ce.details, null, 2) : String((e as Error)?.stack ?? e));
  return ce.exitCode;
}

/** `--help` of a builtin: text, or the spec as JSON with --json. */
function builtinHelpOut(ctx: Ctx, words: string[]): number {
  const b = findBuiltin(words);
  // `auth --help`, `mcp --help`, `skill --help`: the group's own commands, not the root help (QA 10.12).
  if (!b && words.length === 1 && BUILTIN_SPECS.some((x) => x.path[0] === words[0] && x.path.length > 1)) {
    if (ctx.g.json || ctx.g.output === "json") return print(ctx, JSON.stringify(BUILTIN_SPECS.filter((x) => x.path[0] === words[0]).map(builtinSpecJson), null, 2));
    return print(ctx, `${c.bold(ctx.term, `stacklens ${words[0]}`)}\n${groupText(ctx, words[0]!)}`);
  }
  if (!b) return print(ctx, rootHelp(ctx.term));
  if (ctx.g.json || ctx.g.output === "json") return print(ctx, JSON.stringify(builtinSpecJson(b), null, 2));
  return print(ctx, builtinHelp(b, ctx.term));
}

async function dispatch(ctx: Ctx, words: string[], rest: string[]): Promise<number> {
  const [w0, w1] = words;
  if (!w0) {
    // Before --help: `stacklens serch --help` printed the whole help with 0 and no word on the typo (Mac QA 0.1.12, С5).
    if (rest.some((a) => !a.startsWith("-"))) {
      const word = rest.find((a) => !a.startsWith("-"))!;
      const options = [...new Set([...COMMANDS.map((x) => x.path[0]!), ...BUILTIN_WORDS])].filter((x) => !x.startsWith("_"));
      const first = word.trim().split(/\s+/)[0]!;
      // `stacklens "companies search"`: one quoted word that is a command written with its space.
      const quoted = first !== word.trim() && options.includes(first);
      const guess = quoted ? word.trim().replace(/\s+/g, " ") : didYouMean(word, options);
      const help = ctx.g.help ? " --help" : "";
      throw usageError(
        `Unknown command "${word}".`,
        guess ? `Did you mean \`stacklens ${guess}${help}\`${quoted ? " (without the quotes)" : ""}?` : "Run `stacklens --help` (agents: `stacklens commands --json`).",
      );
    }
    if (ctx.g.help) return ctx.g.json ? print(ctx, JSON.stringify(commandsJson(ctx.env), null, 2)) : print(ctx, rootHelp(ctx.term));
    if (ctx.g.json) return print(ctx, JSON.stringify(commandsJson(ctx.env), null, 2));
    if (!ctx.term.pretty) return print(ctx, rootHelp(ctx.term));
    return welcome(ctx);
  }
  if (ctx.g.help && BUILTIN_WORDS.has(w0) && w0 !== "help" && w0 !== "tools") return builtinHelpOut(ctx, words);
  switch (w0) {
    case "help":
      ctx.g.help = true;
      return words.length > 1 || rest.length ? dispatch(ctx, words.slice(1), rest) : print(ctx, rootHelp(ctx.term));
    case "version":
      return print(ctx, ctx.g.json ? JSON.stringify({ version: VERSION }) : VERSION);
    case "__complete":
      return print(ctx, complete([...words.slice(1), ...rest], ctx.env).join("\n"));
    case "completion": {
      const shell = w1 ?? parseFlags(rest, GLOBAL_FLAGS).positionals[0];
      if (!shell) return builtinHelpOut(ctx, ["completion"]);
      return print(ctx, completionScript(shell));
    }
    case "commands":
      parseFlags(rest, GLOBAL_FLAGS);
      if (ctx.machine) return print(ctx, JSON.stringify(commandsJson(ctx.env), null, 2));
      return print(ctx, [
        ...BUILTIN_SPECS.map((b) => `stacklens ${b.path.join(" ")}  ${c.dim(ctx.term, b.summary)}`),
        ...COMMANDS.map((x) => `stacklens ${x.path.join(" ")}  ${c.dim(ctx.term, x.summary)}`),
      ].join("\n"));
    case "init":
      return init(ctx, rest, async () => {
        await runCommand(ctx, ["search"], ["hubspot", "--limit", "5"]);
      });
    case "login":
    case "signup":
      return login(ctx, w0, rest);
    case "logout":
      return logout(ctx, rest);
    case "whoami":
      parseFlags(rest, GLOBAL_FLAGS);
      return whoami(ctx);
    case "auth":
      if (w1 === "status") return authStatus(ctx, rest);
      if (w1 === "list") return authList(ctx);
      if (w1 === "switch") return authSwitch(ctx, words[2] ?? parseFlags(rest, GLOBAL_FLAGS).positionals[0]);
      if (w1 === "token") return authToken(ctx);
      if (w1 === "login" || w1 === "signup") return login(ctx, w1, rest);
      if (w1 === "logout") return logout(ctx, rest);
      {
        const stray = w1 ?? parseFlags(rest, GLOBAL_FLAGS).positionals[0];
        if (stray) throw usageError(`Unknown: stacklens auth ${stray}.`, "Use status, list, switch, token, login or logout.");
      }
      return print(ctx, groupText(ctx, "auth"));
    case "doctor": {
      const p = parseFlags(rest, [...GLOBAL_FLAGS, { name: "fix", kind: "bool" }]);
      if (p.flags.fix) fixPermissions(ctx);
      const s = spinner(ctx.term, "Checking…");
      const r = await doctor(ctx).finally(() => s.stop());
      // A named `-o table` wins over a pipe (Mac QA 0.1.8: `doctor -o table | cat` printed JSON).
      if (printsJson(ctx)) ctx.out(JSON.stringify(r, null, 2));
      else ctx.out(renderChecks(ctx, r.checks));
      return r.ok ? EXIT.ok : EXIT.internal;
    }
    case "tools":
      return tools(ctx, words.slice(1), rest);
    case "mcp":
      return mcpInstall(ctx, words.slice(1), rest);
    case "skill":
      return skill(ctx, words.slice(1), rest);
  }
  return runCommand(ctx, words, rest);
}

function groupText(ctx: Ctx, group: string): string {
  return BUILTIN_SPECS.filter((b) => b.path[0] === group)
    .map((b) => `  stacklens ${b.path.join(" ")}  ${c.dim(ctx.term, b.summary)}`)
    .join("\n");
}

function print(ctx: Ctx, s: string): number {
  ctx.out(s);
  return EXIT.ok;
}

async function runCommand(ctx: Ctx, words: string[], rest: string[]): Promise<number> {
  const found = findCommand(words);
  if (!found || found.used < words.length) {
    const prefix = found ? words.slice(0, found.used) : words;
    const word = rest.find((a) => !a.startsWith("-"));
    const options = commandsUnder(prefix).map((x) => x.path[prefix.length]!);
    if (!found && (!word || ctx.g.help)) return print(ctx, groupHelp(prefix, ctx.term));
    const guess = word ? didYouMean(word, options) : undefined;
    throw usageError(
      `Unknown command "stacklens ${[...prefix, word ?? ""].join(" ").trim()}".`,
      guess ? `Did you mean \`stacklens ${[...prefix, guess].join(" ")}\`?` : `Run \`stacklens ${prefix.join(" ")} --help\`.`,
    );
  }
  const cmd = found.cmd;
  setCurrentCommand(cmd);
  if (ctx.g.help && (ctx.g.json || ctx.g.output === "json")) return print(ctx, JSON.stringify(commandSpec(cmd, ctx.env), null, 2));
  if (ctx.g.help) {
    const tool = cmd.flow === "buy" ? findTool("stacklens_quote_technographics", ctx.env)! : (cmd.docs ? SNAPSHOT.docs_tools.find((t) => t.name === cmd.tool) : findTool(cmd.tool, ctx.env))!;
    return print(ctx, commandHelp(cmd, ctx.term, ctx.env, tool));
  }
  const { props, specs } = commandFlags(cmd, ctx.env);
  const parsed = parseFlags(rest, specs);
  const plan = buildPlan(cmd, parsed, props, ctx);
  return (await execute(ctx, plan)) ?? EXIT.ok;
}

// ─── tools list | describe | call ──────────────────────────────────────────────────────────────

function homeOf(tool: string): string {
  const cmd = COMMANDS.find((x) => x.tool === tool && !x.docs);
  return cmd ? `stacklens ${cmd.path.join(" ")}` : RAW_ONLY[tool] ? "(tools call)" : "";
}

async function tools(ctx: Ctx, sub: string[], rest: string[]): Promise<number> {
  const verb = sub[0] ?? "list";
  const named = sub[1] ?? rest.find((a) => !a.startsWith("-"));
  if (ctx.g.help && !((verb === "call" || verb === "describe") && named)) return builtinHelpOut(ctx, ["tools", verb]);
  if (verb === "list") {
    const p = parseFlags(rest, [...GLOBAL_FLAGS, { name: "refresh", kind: "bool" }]);
    if (!sub[0] && p.positionals.length) throw usageError(`Unknown: stacklens tools ${p.positionals[0]}.`, "Use list, describe <tool> or call <tool>.");
    let list: ToolDef[] = catalogue(ctx.env);
    if (p.flags.refresh) {
      const a = ctx.auth();
      const o = { url: `${a.apiUrl}/api/mcp`, apiKey: a.apiKey, fetchImpl: ctx.fetchImpl, debug: ctx.debug };
      await initialize(o).catch(() => undefined); // identifies the client; the door is stateless
      list = await refreshCatalogue(o, ctx.env);
      if (!ctx.machine) ctx.err(c.dim(ctx.term, `Refreshed: ${list.length} tools.`));
    }
    const rows = list.map((t) => {
      const risk = riskOf(t.name, {}, t.annotations, t._meta);
      return {
        name: t.name,
        cost: RISK_LABEL[risk],
        spends: t._meta?.["ai.stacklens/spends"] ?? (risk === "spend" || risk === "standing"),
        command: homeOf(t.name),
        summary: t.description.split(/(?<=\.)\s/)[0],
      };
    });
    emit(ctx, shape({ data: rows, total: rows.length }));
    return EXIT.ok;
  }
  const name = sub[1] ?? rest.find((a) => !a.startsWith("-"));
  if (!name) throw usageError(`Usage: stacklens tools ${verb} <tool>`);
  const restNoName = sub[1] ? rest : rest.filter((a) => a !== name);
  const tool = findTool(name, ctx.env);
  if (!tool) {
    const guess = didYouMean(name, catalogue(ctx.env).map((t) => t.name));
    throw new CliError(`Unknown tool "${name}".`, EXIT.unknownTool, guess ? `Did you mean ${guess}?` : "List them with `stacklens tools list` (add --refresh for the server's newest).");
  }
  if (verb === "describe") {
    parseFlags(restNoName, GLOBAL_FLAGS);
    if (ctx.machine) return print(ctx, JSON.stringify(toolJson(tool), null, 2));
    return print(ctx, toolHelp(tool, ctx.term));
  }
  if (verb === "call") {
    if (ctx.g.help) return ctx.g.json ? print(ctx, JSON.stringify(toolJson(tool), null, 2)) : print(ctx, toolHelp(tool, ctx.term));
    const cmd: CommandDef = { path: ["tools", "call"], tool: tool.name, summary: "" };
    const { props, specs } = commandFlags(cmd, ctx.env, true);
    const parsed = parseFlags(restNoName, specs);
    const plan = buildPlan(cmd, parsed, props, ctx, true);
    return (await execute(ctx, plan)) ?? EXIT.ok;
  }
  throw usageError(`Unknown: stacklens tools ${verb}.`, "Use list, describe or call.");
}

// ─── mcp install ──────────────────────────────────────────────────────────────────────────────

async function mcpInstall(ctx: Ctx, sub: string[], rest: string[]): Promise<number> {
  const p = parseFlags(rest, [...GLOBAL_FLAGS, { name: "print", kind: "bool" }, { name: "project", kind: "bool" }]);
  const client = sub[1] ?? p.positionals[0];
  if (!sub[0] && !client) return builtinHelpOut(ctx, ["mcp"]);
  if (sub[0] !== "install" || !client) return builtinHelpOut(ctx, ["mcp", "install"]);
  const a = ctx.auth();
  const plan = installPlan(clientId(client), { url: a.apiUrl, project: p.flags.project === true, env: ctx.env });
  if (p.flags.print || ctx.g.dryRun) {
    return print(ctx, ctx.machine ? JSON.stringify({ agent: plan.client, applied: false, target: plan.file ?? "claude mcp add-json --scope user", config: preview(plan), note: plan.note ?? null }, null, 2) : preview(plan));
  }
  const where = applyInstall(plan);
  if (ctx.machine) return print(ctx, JSON.stringify({ agent: plan.client, applied: true, target: where, note: plan.note ?? null, logged_in: Boolean(a.apiKey) }, null, 2));
  ctx.err(c.green(ctx.term, `Added Stacklens to ${plan.client}: ${where}`));
  if (plan.note) ctx.err(c.dim(ctx.term, plan.note));
  if (!a.apiKey) ctx.err(c.yellow(ctx.term, "You are not signed in yet: run `stacklens login`."));
  return EXIT.ok;
}

async function skill(ctx: Ctx, sub: string[], rest: string[]): Promise<number> {
  const p = parseFlags(rest, [...GLOBAL_FLAGS, { name: "project", kind: "bool" }, { name: "print", kind: "bool" }, { name: "agent", kind: "multi" }]);
  const verb = sub[0];
  if (verb === "show" || (verb === "install" && p.flags.print)) {
    return print(ctx, ctx.g.json ? JSON.stringify({ name: "stacklens", text: skillText() }) : skillText().trimEnd());
  }
  if (!verb) return builtinHelpOut(ctx, ["skill"]);
  if (verb !== "install") return builtinHelpOut(ctx, ["skill", "install"]);
  const asked = ((p.flags.agent as string[] | undefined) ?? ["claude-code"]).flatMap((x) => x.split(",")).map((x) => x.trim());
  const agents = asked.includes("all") ? [...SKILL_AGENTS] : asked.map((x) => {
    const id = clientId(x);
    if (!(SKILL_AGENTS as readonly string[]).includes(id)) throw usageError(`${id} has no skill folder.`, "Give it the text instead: stacklens skill show");
    return id as (typeof SKILL_AGENTS)[number];
  });
  const installed = agents.map((agent) => ({ agent, file: installSkill(agent, p.flags.project === true, { env: ctx.env }) }));
  if (ctx.machine) return print(ctx, JSON.stringify({ installed }, null, 2));
  for (const i of installed) ctx.err(c.green(ctx.term, `Wrote ${i.file}`));
  return EXIT.ok;
}

// ─── welcome ──────────────────────────────────────────────────────────────────────────────────

async function welcome(ctx: Ctx): Promise<number> {
  const t = ctx.term;
  const a = ctx.auth();
  let balance: string | undefined;
  if (a.apiKey) {
    try {
      const r = await callTool({ url: `${a.apiUrl}/api/mcp`, apiKey: a.apiKey, fetchImpl: ctx.fetchImpl, timeoutMs: 4000 }, "stacklens_credit_balance", {});
      const b = r.payload as Record<string, unknown>;
      const v = (b.balance ?? (b.data as Record<string, unknown> | undefined)?.balance) as number | undefined;
      if (typeof v === "number") balance = v.toLocaleString("en-US");
    } catch {
      /* welcome never fails */
    }
  }
  const who = a.apiKey
    ? `${c.green(t, "●")} ${a.stored.user_email ?? "Logged in"}${a.stored.team?.name ? ` · ${a.stored.team.name}` : ""}${balance ? ` · ${balance} credits` : ""}`
    : `${c.yellow(t, "○")} Not logged in: ${c.cyan(t, "stacklens login")} or ${c.cyan(t, "stacklens signup")}`;
  const text = [
    `${c.bold(t, "Stacklens")} ${c.dim(t, VERSION)}`,
    c.dim(t, "Small ping. Big signal."),
    "",
    who,
    "",
    c.bold(t, "Try"),
    // Not signed in: `init` first, it signs in and connects the agents in one go (Mac QA 0.1.12, С9).
    ...(a.apiKey ? [] : [`  ${c.cyan(t, "stacklens init")}  ${c.dim(t, "sign in and connect your AI agents")}`]),
    `  ${c.cyan(t, "stacklens search hubspot")}`,
    `  ${c.cyan(t, "stacklens companies search --country DE --uses software:salesforce-sales-cloud")}`,
    `  ${c.cyan(t, "stacklens products companies technology kubernetes --all -o csv")}`,
    `  ${c.cyan(t, "stacklens companies stack stripe")}`,
    ...(a.apiKey ? [`  ${c.cyan(t, "stacklens init")}  ${c.dim(t, "connect your AI agents")}`] : []),
    "",
    c.dim(t, "stacklens --help for everything"),
  ];
  ctx.out(pingEnabled(t) ? besideText(render(t, "idle"), text).join("\n") : text.join("\n"));
  return EXIT.ok;
}

export { GROUP_SUMMARY };

/**
 * A hint line whose command the message already names is said twice (QA 0.1.6: `companies get no-such` told to run
 * `stacklens companies search` in the message and again in the hint). Such lines go; the request id stays.
 */
/**
 * An agent reads `next_step` as the thing to do: it keeps the advice even when the message says it too, and it never
 * is the request id alone (Mac QA 0.1.10 and 0.1.11: `companies get <missing>` gave "next_step": "Request id: req_…").
 * The id stays in its own field, `request_id`.
 */
export function nextStepOnly(hint: string): string | undefined {
  const lines = hint.split("\n").filter((l) => l.trim() && !/^Request id: /.test(l));
  return lines.length ? lines.join("\n") : undefined;
}

export function dropRepeatedHint(message: string, hint: string): string | undefined {
  const lines = hint.split("\n").filter((l) => {
    const cmd = /`(stacklens [^`<]+?)\s*(?:<[^`]*>)?`/.exec(l)?.[1]?.trim();
    return !cmd || !message.includes(cmd);
  });
  return lines.length ? lines.join("\n") : undefined;
}

