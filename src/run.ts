/**
 * Run one tool call end to end: flags → arguments → validation → consent/price → call → paging →
 * output. Shared by curated commands and `stacklens tools call`.
 */
import { countryNames, unknownCountries } from "./countries.js";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { GLOBAL_FLAGS, GLOBAL_NAMES, parseFlags, type FlagSpec, type Parsed } from "./args.js";
import type { CommandDef, Positional } from "./commands.js";
import { COMMANDS, humanizeToolNames } from "./commands.js";
import { scopeHint } from "./errors.js";
import type { Ctx } from "./context.js";
import { keySourceLabel } from "./config.js";
import { CliError, EXIT, refusedKey, usageError } from "./errors.js";
import { callTool, DOCS_MCP_URL, findDocsTool, findTool, type JsonSchema, type ToolDef } from "./mcp.js";
import { creditsLine, formatOutput, pickFormat, shape, unknownSelected, type Shaped } from "./output.js";
import { spinner } from "./ping.js";
import { riskOf, type Risk } from "./risk.js";
import { checkArgs, convertProp, kebab, looseValue, readJsonArg, schemaFlags, type PropFlag } from "./schema-flags.js";
import { c } from "./term.js";

export interface Plan {
  tool: ToolDef;
  args: Record<string, unknown>;
  docs: boolean;
  flow?: CommandDef["flow"];
  /** The command as typed, for questions: `stacklens tables archive 0a30…` (not the tool's name, Mac QA 0.1.8). */
  command?: string;
  /** Extra non-schema flags the flow reads (--quote-token, --save). */
  extra: Record<string, string | boolean | string[]>;
}

const EXTRA_FLAGS: Record<string, FlagSpec[]> = {
  buy: [{ name: "quote-token", kind: "value" }, { name: "idempotency-key", kind: "value" }],
  export: [{ name: "save", kind: "value" }],
  raw: [{ name: "arg", kind: "multi", short: "a" }],
};

export function toolFor(cmd: Pick<CommandDef, "tool" | "docs">, env: NodeJS.ProcessEnv): ToolDef {
  const t = cmd.docs ? findDocsTool(cmd.tool) : findTool(cmd.tool, env);
  if (!t) throw new CliError(`Unknown tool ${cmd.tool}.`, EXIT.unknownTool, "Refresh the list with `stacklens tools list --refresh`.");
  return t;
}

/** The schema whose flags a command offers. `buy` takes the quote's flags (it quotes first). */
export function flagSchema(cmd: Pick<CommandDef, "tool" | "docs" | "flow">, env: NodeJS.ProcessEnv): JsonSchema {
  if (cmd.flow === "buy") return toolFor({ tool: "stacklens_quote_technographics" }, env).inputSchema;
  return toolFor(cmd, env).inputSchema;
}

export function commandFlags(cmd: Pick<CommandDef, "tool" | "docs" | "flow" | "fixed" | "hide" | "positionals">, env: NodeJS.ProcessEnv, raw = false): { props: PropFlag[]; specs: FlagSpec[] } {
  const hidden = [...Object.keys(cmd.fixed ?? {}), ...(cmd.hide ?? [])];
  const props = schemaFlags(flagSchema(cmd, env), hidden, GLOBAL_NAMES);
  const specs = [...GLOBAL_FLAGS, ...props.map((p) => p.spec), ...(cmd.flow ? EXTRA_FLAGS[cmd.flow] ?? [] : []), ...(raw ? EXTRA_FLAGS.raw! : [])];
  return { props, specs };
}

function positionalValue(p: Positional, words: string[]): unknown {
  if (p.transform === "scope") {
    return words.map((w) => {
      const m = /^(technology|software|vendor):(.+)$/.exec(w);
      if (!m) throw usageError(`"${w}" is not catalog_type:slug.`, "Example: software:hubspot-crm, technology:kubernetes, vendor:hubspot");
      return { catalog_type: m[1], slug: m[2] };
    });
  }
  if (p.transform === "args.table_id") return { table_id: words[0] };
  return p.variadic ? words : words[0];
}

/** parsed argv → plan (no network). */
export function buildPlan(cmd: CommandDef, parsed: Parsed, props: PropFlag[], ctx: Ctx, raw = false): Plan {
  const schema = flagSchema(cmd, ctx.env);
  const tool = toolFor(cmd, ctx.env);
  let args: Record<string, unknown> = {};
  if (ctx.g.input !== undefined) {
    const j = readJsonArg(ctx.g.input, "--input");
    if (!j || typeof j !== "object" || Array.isArray(j)) throw usageError("--input must be a JSON object of tool arguments.");
    args = { ...(j as Record<string, unknown>) };
  }
  if (raw) {
    for (const pair of (parsed.flags.arg as string[] | undefined) ?? []) {
      const eq = pair.indexOf("=");
      if (eq <= 0) throw usageError(`--arg takes key=value, got "${pair}".`);
      args[pair.slice(0, eq)] = looseValue(pair.slice(eq + 1));
    }
  }
  for (const pf of props) {
    const v = parsed.flags[pf.flag];
    if (v === undefined) continue;
    const value = convertProp(v, pf);
    // `args` of export_rows: k=v pairs MERGE into what a positional already put there.
    args[pf.prop] = value;
  }
  const pos = cmd.positionals ?? [];
  const words = parsed.positionals;
  let i = 0;
  for (const p of pos) {
    if (i >= words.length) break;
    const take = p.variadic ? words.slice(i) : [words[i]!];
    i += take.length;
    // Given as a flag, a leading word slot steps aside for the next one: `lists manage --action remove <list_id>`
    // read the list id as the action (Mac QA 0.1.10).
    if (args[p.prop] !== undefined && p.transform !== "args.table_id" && parsed.flags[props.find((x) => x.prop === p.prop)?.flag ?? ""] !== undefined) {
      if (pos.slice(pos.indexOf(p) + 1).some((x) => args[x.prop] === undefined)) {
        i -= take.length;
        continue;
      }
    }
    const pf = props.find((x) => x.prop === p.prop);
    let value = positionalValue(p, take);
    if (!p.transform && pf) value = convertProp(p.variadic ? take : take[0]!, pf);
    else if (!p.transform && schema.properties?.[p.prop]) value = convertProp(p.variadic ? take : take[0]!, { flag: p.name, schema: schema.properties[p.prop]! });
    if (p.transform === "args.table_id" && args.args && typeof args.args === "object") value = { ...(args.args as object), ...(value as object) };
    if (args[p.prop] !== undefined && !(p.transform === "args.table_id")) {
      throw usageError(`<${p.name}> was given both as a word and as --${kebab(p.prop)}.`);
    }
    args[p.prop] = value;
  }
  if (i < words.length) {
    throw usageError(
      `Unexpected argument${words.length - i > 1 ? "s" : ""}: ${words.slice(i).join(" ")}.`,
      pos.length ? `Usage: stacklens ${cmd.path.join(" ")} ${pos.map((p) => `<${p.name}${p.variadic ? "…" : ""}>`).join(" ")}` : "This command takes flags only; see --help.",
    );
  }
  Object.assign(args, cmd.fixed ?? {});
  if (ctx.g.limit !== undefined) {
    const sizeProp = schema.properties?.page_size ? "page_size" : schema.properties?.limit ? "limit" : undefined;
    if (!sizeProp) throw usageError("This command returns all its rows at once, so --limit does not apply here. Drop it.");
    args[sizeProp] = ctx.g.limit;
  }
  const extra: Plan["extra"] = {};
  for (const s of cmd.flow ? EXTRA_FLAGS[cmd.flow] ?? [] : []) if (parsed.flags[s.name] !== undefined) extra[s.name] = parsed.flags[s.name]!;
  // Validate before any network call. `buy --quote-token` skips the quote's required scopes.
  const flagOf = (prop: string) => {
    const p = pos.find((x) => x.prop === prop);
    return p ? `<${p.name}>` : `--${props.find((x) => x.prop === prop)?.flag ?? kebab(prop)}`;
  };
  if (!(cmd.flow === "buy" && extra["quote-token"])) checkArgs(schema, args, flagOf);
  args = countryNames(args); // `--country DE` → Germany: the API matches full names only (TASK-4060)
  for (const u of unknownCountries) {
    // Not an error: the data may hold a name this list lacks. But a zero must not look like a real zero.
    ctx.err(`Warning: "${u}" is not a country name Stacklens knows. Country names: stacklens companies filter-values country`);
  }
  unknownCountries.clear();
  // The question repeats what was typed, flags included: "remove <id>" alone did not say WHICH rows (Mac QA 0.1.10).
  const shown = ["stacklens", ...cmd.path, ...words.map(shellWord)];
  for (const pf of props) {
    const v = parsed.flags[pf.flag];
    if (v === undefined) continue;
    if (v === true) shown.push(`--${pf.flag}`);
    else if (v === false) shown.push(`--no-${pf.flag}`);
    else for (const one of Array.isArray(v) ? v : [v]) shown.push(`--${pf.flag}`, shellWord(String(one)));
  }
  const command = raw ? undefined : shown.join(" ");
  return { tool, args, docs: Boolean(cmd.docs), flow: cmd.flow, extra, command };
}

// ─── consent and price ───────────────────────────────────────────────────────────────────────

interface ConsentOpts {
  /** The call charges credits; `--max-credits N` (already checked against the price) counts as consent. */
  spend?: boolean;
  /** What an agent needs to decide and repeat the call (price, balance, quote_token …). */
  extra?: Record<string, unknown>;
  nextStep?: string;
}

/**
 * Ask, or refuse. A terminal person is asked; anything else (agent, pipe, CI, --no-input, --json)
 * is NEVER prompted and gets exit 4 with a JSON error naming the flags that consent (owner, 09.12).
 */
async function consent(ctx: Ctx, what: string, o: ConsentOpts = {}): Promise<void> {
  if (ctx.g.yes) return;
  if (o.spend && ctx.g.maxCredits !== undefined) return; // budget() already held the price under the cap
  if (!ctx.interactive) {
    const flags = o.spend ? "--yes, or --max-credits N to allow up to N credits" : "--yes";
    // At a terminal only -o json made this run machine mode: the way to be asked is to drop it (Mac QA 0.1.11).
    const askable = ctx.term.isTTY && !ctx.g.json && ctx.g.output === "json" && process.stdin.isTTY;
    throw new CliError(
      `${what} Not confirmed: this run cannot ask.`,
      EXIT.refused,
      o.nextStep ?? `Repeat with ${flags}${askable ? ", or without -o json to be asked" : ""}.`,
      undefined,
      undefined,
      "confirmation_required",
      { consent_flags: o.spend ? ["--yes", "--max-credits"] : ["--yes"], ...(o.extra ?? {}) },
    );
  }
  const ok = await ctx.confirm(c.bold(ctx.term, what));
  if (!ok) throw new CliError("Cancelled. Nothing was changed.", EXIT.refused, undefined, undefined, undefined, "cancelled");
}

function budget(ctx: Ctx, cost: number, what: string): void {
  if (ctx.g.maxCredits !== undefined && cost > ctx.g.maxCredits) {
    throw new CliError(`${what} costs ${cost} credits, over --max-credits ${ctx.g.maxCredits}.`, EXIT.budget, "Narrow the selection or raise --max-credits.");
  }
}

const n = (x: unknown) => (typeof x === "number" ? x.toLocaleString("en-US") : String(x ?? "?"));

function summaryLine(plan: Plan): string {
  if (plan.command) return `run \`${plan.command}\``;
  const a = plan.args;
  const target = a.action ? `${plan.tool.name.replace(/^stacklens_/, "")} ${a.action}` : plan.tool.name.replace(/^stacklens_/, "");
  const id = ["detector_id", "table_id", "list_id", "webhook_id", "team_id", "project_id", "url", "name"].map((k) => a[k]).find((v) => typeof v === "string");
  return `${target}${id ? ` (${id})` : ""}`;
}

/** A word as a shell would need it typed again. */
function shellWord(w: string): string {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/**
 * Why a `confirm` call asks, said per action (Mac QA 0.1.8: one sentence, "it cannot be undone, or it reaches people
 * or systems outside Stacklens", was asked before an archive that `unarchive` undoes). No reason is invented: an
 * action this table does not know gets none.
 */
export function confirmReason(tool: string, args: Record<string, unknown>): string {
  const act = String(args.action ?? "");
  if (act === "archive" || act === "archive_many") {
    const undo = COMMANDS.find((x) => x.tool === tool && !x.docs && x.fixed?.action === "unarchive");
    if (undo) return `You can undo it with \`stacklens ${undo.path.join(" ")}\`.`;
    // A tool reached through one generic command (`lists manage <action>`) is undone through it too (Mac QA 0.1.10).
    const generic = COMMANDS.find((x) => x.tool === tool && !x.docs && x.positionals?.[0]?.prop === "action");
    return generic ? `You can undo it with \`stacklens ${generic.path.join(" ")} unarchive\`.` : "";
  }
  if (tool === "stacklens_manage_webhooks") {
    if (act === "test") return "It sends a test event to the webhook's URL.";
    // The server archives a deleted webhook; nothing turns it back on (Mac QA 0.1.10: "cannot be undone", then "archived").
    if (act === "delete") return "Stacklens stops sending it events, and it cannot be turned back on.";
    return `Stacklens will send your events to ${typeof args.url === "string" ? args.url : "the webhook's URL"}.`;
  }
  if (tool === "stacklens_manage_team") {
    if (act === "invite") return "It emails each person an invitation.";
    if (act === "set_role" || act === "remove_member") return "It changes what that person can do on your team.";
  }
  if (["delete", "delete_many", "forget_aliases", "replace"].includes(act)) return "It cannot be undone.";
  if (act === "remove" && tool === "stacklens_manage_company_lists") return "The rows are removed from the list for everyone on your team.";
  if (["remove", "remove_companies"].includes(act)) return "The companies are removed for everyone on your team.";
  if (["decline_all", "reject_rows"].includes(act)) return "It applies to every selected row.";
  return "";
}

type Caller = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Prices, checks budget, asks; returns the arguments to actually send. */
type Guarded = { args: Record<string, unknown> } | { done: Record<string, unknown> };

/**
 * The scope a spend needs and this key lacks, or null (TASK-4067). Since TASK-4064 a `read` key may PRICE a purchase
 * (unlock dry run, technographics quote), so the key `stacklens login` approves by default was asked "Unlock 1 company
 * for 1 credit?" and refused only after "yes". Advisory: unknown scopes, or a tool without `_meta` scope (an older
 * server), fall through to the old path, and the server still enforces.
 */
export { scopeHint } from "./errors.js";

async function missingScope(ctx: Ctx, plan: Plan, call: Caller): Promise<string | null> {
  const need = plan.tool._meta?.["ai.stacklens/scope"];
  if (!need || need === "read") return null;
  const a = ctx.auth();
  // A saved login knows its key's scopes; an env key may be any key, so it is asked.
  let scopes = a.keySource === "profile" && Array.isArray(a.stored.scopes) && a.stored.scopes.length ? a.stored.scopes : undefined;
  if (!scopes) {
    try {
      const r = await call("stacklens_diagnose_access", { what: "account" });
      const d = (r.data && typeof r.data === "object" && !Array.isArray(r.data) ? r.data : r) as Record<string, unknown>;
      const s = (d.key as { scopes?: unknown } | undefined)?.scopes ?? d.scopes;
      if (Array.isArray(s)) scopes = s.map(String);
    } catch {
      return null;
    }
  }
  return scopes && !scopes.includes(need) ? need : null;
}

async function guard(ctx: Ctx, plan: Plan, risk: Risk, call: Caller): Promise<Guarded> {
  if (risk === "read" || risk === "write") return { args: plan.args };
  // Every question waits for a key that can do the work: a read-only key was asked "Continue?" before
  // `tables archive` and refused only after "yes" (Mac QA 0.1.9), as unlock was before TASK-4067.
  {
    const need = await missingScope(ctx, plan, call);
    if (need) {
      const spends = risk === "spend" || risk === "standing";
      const what = plan.flow === "buy" ? "buy technographics" : plan.command ? `run \`${plan.command}\`` : humanizeToolNames(`run ${plan.tool.name}`);
      throw new CliError(
        `This API key does not carry the "${need}" permission, so it cannot ${what}. ${spends ? "Nothing was priced or charged." : "Nothing was changed."}`,
        EXIT.refused,
        scopeHint(need),
        "scope_not_granted",
        undefined,
        undefined,
        { required_scope: need },
      );
    }
  }
  if (risk === "confirm") {
    const why = confirmReason(plan.tool.name, plan.args);
    await consent(ctx, `This will ${summaryLine(plan)}.${why ? ` ${why}` : ""} Continue?`);
    return { args: plan.args };
  }
  if (risk === "standing") {
    const cap = typeof plan.args.total_cap === "number" ? plan.args.total_cap : undefined;
    if (ctx.g.maxCredits !== undefined && (cap === undefined || cap > ctx.g.maxCredits)) {
      throw new CliError(
        `${summaryLine(plan)} spends a credit per finding with no total above --max-credits ${ctx.g.maxCredits}.`,
        EXIT.budget,
        `Add --total-cap ${ctx.g.maxCredits} (or lower) so it can never spend more.`,
      );
    }
    await consent(ctx, `This will ${summaryLine(plan)}. It spends 1 credit per finding${cap ? `, at most ${n(cap)} in total` : ""}${typeof plan.args.daily_cap === "number" ? `, at most ${n(plan.args.daily_cap)} a day` : ""}. Continue?`, {
      spend: true,
      ...(cap === undefined ? { nextStep: "Repeat with --yes, or with --total-cap N --max-credits N so it can never spend more than N." } : {}),
    });
    return { args: plan.args };
  }
  // spend
  if (plan.tool.name === "stacklens_unlock_company") {
    const s = spinner(ctx.term, "Pricing…");
    const q = await call(plan.tool.name, { ...plan.args, dry_run: true }).finally(() => s.stop());
    const data = ((q.data as Record<string, unknown>) ?? q) as Record<string, unknown>;
    const cost = Number(data.would_charge_credits ?? 0);
    const ids = (data.would_unlock_ids as unknown[]) ?? [];
    if (cost === 0 && ids.length === 0) {
      ctx.err(c.dim(ctx.term, "Nothing to unlock: every company is already yours or was not found."));
      return { done: q };
    }
    if (data.insufficient === true) {
      throw new CliError(`Unlocking ${ids.length} companies costs ${n(cost)} credits; ${n(data.shortfall)} short.`, EXIT.refused, "Top up in the app, or unlock fewer.");
    }
    budget(ctx, cost, `Unlocking ${ids.length} compan${ids.length === 1 ? "y" : "ies"}`);
    await consent(ctx, `Unlock ${n(ids.length)} compan${ids.length === 1 ? "y" : "ies"} for ${n(cost)} credit${cost === 1 ? "" : "s"}${data.balance_after !== undefined ? ` (balance after: ${n(data.balance_after)})` : ""}?`, {
      spend: true,
      extra: { price: { credits: cost, companies: ids.length, balance: data.balance ?? null, balance_after: data.balance_after ?? null } },
      nextStep: `Repeat with --max-credits ${cost} (or --yes) to unlock for ${cost} credits.`,
    });
    return { args: plan.args };
  }
  if (plan.tool.name === "stacklens_buy_technographics") {
    let token = plan.extra["quote-token"] as string | undefined;
    if (!token) {
      const s = spinner(ctx.term, "Getting a price…");
      const q = await call("stacklens_quote_technographics", plan.args).finally(() => s.stop());
      const d = (Array.isArray(q.data) ? q.data[0] : q.data ?? q) as Record<string, unknown>;
      const cost = Number(d.credits_required ?? 0);
      token = String(d.quote_token ?? "");
      if (!token) throw new CliError("The quote came back without a quote_token.", EXIT.server);
      if (d.insufficient === true) {
        throw new CliError(`This costs ${n(cost)} credits; ${n(d.shortfall)} short (balance ${n(d.balance)}).`, EXIT.refused, "Top up, or narrow with --filters.");
      }
      budget(ctx, cost, `Buying ${n(d.unique_company_count)} companies`);
      await consent(
        ctx,
        `Buy ${n(d.unique_company_count)} companies (${n(d.already_unlocked_count ?? 0)} already yours) for ${n(cost)} credits? Balance ${n(d.balance)} → ${n(d.balance_after)}.`,
        {
          spend: true,
          extra: {
            quote: {
              quote_token: token, credits_required: cost, unique_company_count: d.unique_company_count ?? null,
              already_unlocked_count: d.already_unlocked_count ?? null, balance: d.balance ?? null, balance_after: d.balance_after ?? null,
            },
          },
          nextStep: `Buy exactly this quote: stacklens technographics buy --quote-token ${token} --yes (or repeat with --max-credits ${cost}).`,
        },
      );
    } else {
      // A brought token carries its own price, which the CLI cannot read: only --yes consents.
      if (ctx.g.maxCredits !== undefined && !ctx.g.yes) {
        throw new CliError(
          "--max-credits cannot check a quote token you bring: its price was fixed when it was quoted.",
          EXIT.refused,
          "You saw the price in the quote; repeat with --yes to buy it.",
          undefined, undefined, "confirmation_required", { consent_flags: ["--yes"] },
        );
      }
      await consent(ctx, `Buy with quote ${token.slice(0, 12)}…?`);
    }
    const key = typeof plan.extra["idempotency-key"] === "string" ? (plan.extra["idempotency-key"] as string) : randomUUID();
    return { args: { quote_token: token, idempotency_key: key } };
  }
  await consent(ctx, `This will ${summaryLine(plan)} and may spend credits. Continue?`, { spend: false, nextStep: "Repeat with --yes: the CLI cannot price this call, so --max-credits does not consent to it." });
  return { args: plan.args };
}

// ─── execute ─────────────────────────────────────────────────────────────────────────────────

/**
 * Whether the server's own `dry_run` previews THIS call. A schema that has `dry_run` is not enough: on
 * `stacklens_manage_company_lists` it is honoured only by the resolve actions, and `lists create --dry-run` created the
 * list (Mac QA 0.1.8). Unlock is priced by its own flow. Anything else gets the local preview, which sends nothing.
 */
const SERVER_DRY_RUN: Record<string, (a: Record<string, unknown>) => boolean> = {
  stacklens_manage_company_lists: (a) => ["accept_all", "decline_all", "confirm_rows", "reject_rows"].includes(String(a.action ?? "")),
};
export function serverPreviews(tool: string, args: Record<string, unknown>, schemaHasDryRun: boolean): boolean {
  if (!schemaHasDryRun || tool === "stacklens_unlock_company") return false;
  const rule = SERVER_DRY_RUN[tool];
  return rule ? rule(args) : false;
}

export async function execute(ctx: Ctx, plan: Plan): Promise<number | void> {
  const risk: Risk = plan.docs ? "read" : riskOf(plan.tool.name, plan.args, plan.tool.annotations, plan.tool._meta);
  const supportsDryRun = serverPreviews(plan.tool.name, plan.args, Boolean(plan.tool.inputSchema.properties?.dry_run));
  const loggedIn = Boolean(ctx.auth().apiKey);
  if (ctx.g.dryRun && supportsDryRun && loggedIn && !plan.docs) {
    plan.args.dry_run = true; // the server's own preview, free and changes nothing
  } else if (ctx.g.dryRun) {
    // No network, no login: exactly what would be sent.
    const out = {
      dry_run: true, tool: plan.tool.name, arguments: plan.args, risk, spends: risk === "spend" || risk === "standing",
      server: plan.docs ? DOCS_MCP_URL : `${ctx.auth().apiUrl}/api/mcp`, logged_in: plan.docs ? null : loggedIn,
    };
    ctx.out(JSON.stringify(out, null, 2));
    return;
  }
  const auth = ctx.auth();
  if (!plan.docs && !auth.apiKey) {
    throw new CliError("Not logged in.", EXIT.auth, "Run `stacklens login` (agents: `stacklens login --json`), or set STACKLENS_API_KEY.", undefined, undefined, "not_authenticated");
  }
  const rpcOpts = plan.docs
    ? { url: DOCS_MCP_URL, fetchImpl: ctx.fetchImpl, debug: ctx.debug }
    : { url: `${auth.apiUrl}/api/mcp`, apiKey: auth.apiKey, fetchImpl: ctx.fetchImpl, debug: ctx.debug };
  const source = plan.docs ? "" : keySourceLabel(auth, ctx.env);
  const call: Caller = async (name, args) => {
    let r;
    try {
      r = await callTool(rpcOpts, name, args);
    } catch (e) {
      if (plan.docs) throw e;
      // Keys approved on /cli default to `read`: a spend with one needs a new key, not a retry.
      if (e instanceof CliError && e.apiCode === "scope_not_granted" && (risk === "spend" || risk === "standing")) {
        // `buy` quotes first: the refusal names the quote tool, which reads as the wrong command (QA 0.1.4).
        const msg = plan.flow === "buy" ? "This API key does not carry the \"unlock\" permission, so it cannot buy technographics." : e.message;
        throw new CliError(msg, EXIT.refused, scopeHint("unlock"), e.apiCode, e.details, undefined, e.extra);
      }
      throw refusedKey(e, source);
    }
    return (r.payload && typeof r.payload === "object" && !Array.isArray(r.payload) ? r.payload : { data: r.payload }) as Record<string, unknown>;
  };

  const guarded = await guard(ctx, plan, risk, call);
  if ("done" in guarded) return emit(ctx, shape(guarded.done));
  const args = guarded.args;
  const name = plan.flow === "buy" ? "stacklens_buy_technographics" : plan.tool.name;

  if (ctx.g.all) {
    const all = await paginate(ctx, plan.tool, name, args, call);
    emit(ctx, all);
    // The rows are out; the exit code still says the list is incomplete.
    return all.meta?.incomplete?.exit_code ?? EXIT.ok;
  }

  const s = spinner(ctx.term, risk === "spend" ? "On it…" : "Exploring…");
  let payload: Record<string, unknown>;
  try {
    payload = await call(name, args);
  } finally {
    s.stop();
  }
  if (plan.flow === "export" && plan.extra.save !== undefined) await save(ctx, payload, String(plan.extra.save));
  emit(ctx, shape(payload));
  // What a table write did, in words: the table view hid `project_id` and `archived` in "more columns" (Mac QA 0.1.12, С7).
  const said = !ctx.machine ? tableWriteLine(name, args, payload) : undefined;
  if (said) ctx.err(c.green(ctx.term, said));
  const reopen = !ctx.machine ? reopenLine(payload) : undefined;
  if (reopen) ctx.err(c.dim(ctx.term, reopen));
  // A webhook's signing secret comes back this once (Mac QA 0.1.10: printed with no word that it will not again).
  const created = (payload.data ?? payload) as Record<string, unknown>;
  if (!ctx.machine && name === "stacklens_manage_webhooks" && args.action === "create" && typeof created?.secret === "string") {
    ctx.err(c.yellow(ctx.term, "Save the secret now: Stacklens shows it only this once. Keep it out of shared screens and logs."));
  }
}

async function paginate(ctx: Ctx, tool: ToolDef, name: string, args: Record<string, unknown>, call: Caller): Promise<Shaped> {
  const props = tool.inputSchema.properties ?? {};
  const byPage = "page" in props;
  const byCursor = !byPage && "cursor" in props;
  if (!byPage && !byCursor) throw usageError("This command returns one page; --all does not apply.");
  const rows: Record<string, unknown>[] = [];
  let last: Shaped | undefined;
  let pages = 0;
  let page = typeof args.page === "number" ? args.page : 1;
  let cursor: string | undefined = typeof args.cursor === "string" ? args.cursor : undefined;
  let stopped: CliError | undefined;
  const s = spinner(ctx.term, "Fetching…");
  try {
    for (;;) {
      const a = { ...args, ...(byPage ? { page } : {}), ...(byCursor && cursor ? { cursor } : {}) };
      let sh: Shaped;
      try {
        sh = shape(await call(name, a));
      } catch (e) {
        // A later page refused (the daily row budget, a rate limit): the rows already fetched were paid for in the
        // budget, so they are returned with the reason instead of thrown away (QA 0.1.4).
        if (!rows.length || !(e instanceof CliError)) throw e;
        stopped = e;
        break;
      }
      pages++;
      last = sh;
      if (!sh.rows) break;
      rows.push(...sh.rows);
      const b = sh.body as Record<string, unknown>;
      const total = typeof b.total === "number" ? b.total : undefined;
      s.update(`Fetched ${rows.length.toLocaleString("en-US")}${total ? ` of ${total.toLocaleString("en-US")}` : ""} rows…`);
      if (rows.length >= ctx.g.maxRows) break;
      if (byPage) {
        if (b.has_more !== true || sh.rows.length === 0) break;
        page++;
      } else {
        const next = typeof b.next_cursor === "string" ? b.next_cursor : undefined;
        if (!next || b.has_more === false) break;
        cursor = next;
      }
    }
  } finally {
    s.stop();
  }
  if (!last) throw new CliError("No answer.", EXIT.server);
  const truncated = rows.length > ctx.g.maxRows;
  const kept = rows.slice(0, ctx.g.maxRows);
  const b = { ...(last.body as Record<string, unknown>), data: kept, page: undefined, next: undefined, next_cursor: undefined, has_more: undefined };
  for (const k of Object.keys(b)) if ((b as Record<string, unknown>)[k] === undefined) delete (b as Record<string, unknown>)[k];
  if (rows.length >= ctx.g.maxRows && !ctx.term.quiet) ctx.err(c.dim(ctx.term, `Stopped at --max-rows ${ctx.g.maxRows}. Raise it to fetch more.`));
  if (stopped) ctx.err(c.yellow(ctx.term, `Stopped after ${kept.length.toLocaleString("en-US")} rows: ${humanizeToolNames(stopped.message)}${stopped.hint ? ` ${humanizeToolNames(stopped.hint)}` : ""}`));
  return {
    rows: kept,
    body: b,
    meta: {
      ...last.meta,
      pages,
      ...(truncated || rows.length >= ctx.g.maxRows ? { truncated_at: ctx.g.maxRows } : {}),
      ...(stopped ? { incomplete: { code: stopped.apiCode ?? stopped.cliCode ?? "stopped", message: stopped.message, exit_code: stopped.exitCode } } : {}),
    },
  };
}

async function save(ctx: Ctx, payload: Record<string, unknown>, path: string): Promise<void> {
  const d = (Array.isArray(payload.data) ? payload.data[0] : payload.data) as Record<string, unknown> | undefined;
  const url = d && typeof d.url === "string" ? d.url : undefined;
  if (!url) {
    ctx.err(c.yellow(ctx.term, `Nothing to save${d?.availability ? ` (${d.availability})` : d?.row_count === 0 ? " (no rows matched)" : ""}.`));
    return;
  }
  const target = path === "" || path === "." ? basename(String(d!.filename ?? "export")) : path;
  const res = await ctx.fetchImpl(url);
  if (!res.ok) throw new CliError(`Download failed (${res.status}).`, EXIT.network, "Get a fresh link with `stacklens downloads get <download_id>`.");
  writeFileSync(target, Buffer.from(await res.arrayBuffer()));
  ctx.err(c.green(ctx.term, `Saved ${target}`));
}

/**
 * A quote whose companies are also in `would_reopen_ids` (Mac QA 0.1.12, С4: stripe in both lists at 0 credits read as a
 * contradiction). Reopened companies are a part of the unlock list: bought before, access expired, priced at the reopen rate.
 */
export function reopenLine(payload: Record<string, unknown>): string | undefined {
  const d = (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? payload.data : payload) as Record<string, unknown>;
  const ids = Array.isArray(d.would_reopen_ids) ? (d.would_reopen_ids as unknown[]).map(String) : [];
  if (d.dry_run !== true || !ids.length) return undefined;
  const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` and ${ids.length - 5} more` : "");
  return `Reopens ${shown}: your team bought ${ids.length === 1 ? "it" : "them"} before and access expired. Reopening is priced at the reopen rate, included in would_charge_credits.`;
}

/** One line on what `tables move|archive|unarchive|rename` changed, read from the row the server sent back. */
export function tableWriteLine(name: string, args: Record<string, unknown>, payload: Record<string, unknown>): string | undefined {
  if (name !== "stacklens_manage_tables") return undefined;
  const d = payload.data ?? payload;
  const row = (Array.isArray(d) ? d[0] : d) as Record<string, unknown> | undefined;
  if (!row || typeof row !== "object") return undefined;
  const title = typeof row.name === "string" && row.name ? `"${row.name}"` : "The table";
  switch (args.action) {
    case "move":
      return row.project_id ? `${title} is now in project ${String(row.project_id)}.` : `${title} is now outside any project.`;
    case "archive":
      return `${title} is archived. Bring it back: stacklens tables unarchive ${String(row.id ?? args.table_id)}`;
    case "unarchive":
      return `${title} is back from the archive.`;
    case "rename":
      return `Renamed to ${title}.`;
    default:
      return undefined;
  }
}

export function emit(ctx: Ctx, sh: Shaped): void {
  const fmt = pickFormat(ctx.g.output ?? (ctx.g.json ? "json" : undefined), ctx.term, ctx.g.out);
  const line = creditsLine(sh.meta, ctx.term);
  // Money is never hidden: the spent line prints even with --quiet. JSON-ish output carries it in _meta.
  if (line && (ctx.term.errTTY || !["json", "jsonl", "yaml"].includes(fmt))) ctx.err(line);
  const text = formatOutput(sh, { format: fmt, select: ctx.g.select, term: { ...ctx.term, color: ctx.g.out ? false : ctx.term.color } });
  const missing = unknownSelected(sh, ctx.g.select);
  if (missing.length) {
    const known = sh.rows?.[0] ? Object.keys(sh.rows[0]).slice(0, 12).join(", ") : "";
    ctx.err(c.yellow(ctx.term, `No result has ${missing.map((f) => `"${f}"`).join(", ")}: check the name in --select.${known ? ` Fields here: ${known}.` : ""}`));
  }
  if (ctx.g.out) {
    writeFileSync(ctx.g.out, text + "\n");
    if (!ctx.term.quiet) ctx.err(c.dim(ctx.term, `Wrote ${ctx.g.out}`));
    return;
  }
  ctx.out(text);
}
