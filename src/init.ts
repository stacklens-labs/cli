/**
 * `stacklens init` — one command from nothing to a working agent setup (owner, 09.12: agents first).
 *
 *   1. sign in (or, without a terminal, start a sign-in the agent shows to its person)
 *   2. add the Stacklens MCP server to the chosen / detected agents (env-var reference, never the key)
 *   3. install the skill file
 *   4. a free first query
 *
 * `--json` without `--yes` prints the PLAN and changes nothing. A terminal person is asked per agent;
 * `--yes` or naming `--agent` answers for them.
 */
import { GLOBAL_FLAGS, parseFlags } from "./args.js";
import type { Ctx } from "./context.js";
import { EXIT } from "./errors.js";
import { applyInstall, clientId, CLIENTS, detectAgents, ENV_EXPORT_LINE, installPlan, installSkill, preview, skillPath, SKILL_AGENTS, type Client } from "./integrations.js";
import { keySourceLabel } from "./config.js";
import { login, printJson, startPendingLogin, validEmail } from "./login.js";
import { besideText, pingEnabled, render } from "./ping.js";
import { c } from "./term.js";
import { usageError } from "./errors.js";

const INIT_SPECS = [
  ...GLOBAL_FLAGS,
  { name: "agent", kind: "multi" as const },
  { name: "project", kind: "bool" as const },
  { name: "skip-auth", kind: "bool" as const },
  { name: "skip-mcp", kind: "bool" as const },
  { name: "skip-skill", kind: "bool" as const },
  { name: "email", kind: "value" as const },
];

type SkillAgent = (typeof SKILL_AGENTS)[number];

export interface InitPlan {
  auth: { action: "skip" | "none" | "sign_in"; logged_in: boolean; source: string | null };
  agents_detected: Array<{ agent: Client; installed: boolean; evidence: string | null }>;
  mcp: Array<{ agent: Client; target: string; config: string; note: string | null }>;
  skill: Array<{ agent: SkillAgent; file: string }>;
  first_query: string;
  env: string;
}

export function initPlan(ctx: Ctx, flags: Record<string, unknown>): InitPlan {
  const a = ctx.auth();
  const project = flags.project === true;
  const detected = detectAgents(ctx.env);
  const asked = (flags.agent as string[] | undefined)?.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean);
  const agents: Client[] = asked?.length
    ? asked.includes("all")
      ? [...CLIENTS]
      : [...new Set(asked.map(clientId))]
    : detected.filter((d) => d.installed).map((d) => d.agent);
  const mcp = flags["skip-mcp"]
    ? []
    : agents.flatMap((agent) => {
        if (project && (agent === "windsurf" || agent === "codex")) return []; // user-level only
        const p = installPlan(agent, { url: a.apiUrl, project, env: ctx.env });
        return [{ agent, target: p.file ?? "claude mcp add-json --scope user", config: preview(p), note: p.note ?? null }];
      });
  const skillAgents = (agents.length ? agents : (["claude-code"] as Client[])).filter((x): x is SkillAgent => (SKILL_AGENTS as readonly string[]).includes(x));
  const skill = flags["skip-skill"] ? [] : skillAgents.map((agent) => ({ agent, file: skillPath(agent, project, { env: ctx.env }) }));
  return {
    auth: { action: flags["skip-auth"] ? "skip" : a.apiKey ? "none" : "sign_in", logged_in: Boolean(a.apiKey), source: a.apiKey ? keySourceLabel(a, ctx.env) : null },
    agents_detected: detected,
    mcp,
    skill,
    first_query: "stacklens search hubspot --json",
    env: ENV_EXPORT_LINE,
  };
}

export async function init(ctx: Ctx, rest: string[], firstQuery: () => Promise<void>): Promise<number> {
  const p = parseFlags(rest, INIT_SPECS);
  const email = typeof p.flags.email === "string" ? p.flags.email.trim() : undefined;
  if (email !== undefined && !validEmail(email)) throw usageError(`"${email}" is not an email address.`);
  const plan = initPlan(ctx, p.flags);

  // ── machine mode: the plan, or the plan applied ──
  if (ctx.machine) {
    if (!ctx.g.yes) {
      printJson(ctx, { applied: false, plan, next_step: `stacklens init --yes --json${(p.flags.agent as string[] | undefined)?.map((x) => ` --agent ${x}`).join("") ?? ""}` });
      return EXIT.ok;
    }
    let auth: Record<string, unknown> = { ...plan.auth };
    if (plan.auth.action === "sign_in") auth = await startPendingLogin(ctx, "login", email);
    const mcp = plan.mcp.map((m) => {
      try {
        const where = applyInstall(installPlan(m.agent, { url: ctx.auth().apiUrl, project: p.flags.project === true, env: ctx.env }));
        return { agent: m.agent, status: "installed", target: where, note: m.note };
      } catch (e) {
        return { agent: m.agent, status: "failed", error: (e as Error).message };
      }
    });
    const skill = plan.skill.map((s) => ({ agent: s.agent, status: "installed", file: installSkill(s.agent, p.flags.project === true, { env: ctx.env }) }));
    printJson(ctx, {
      applied: true,
      auth,
      mcp,
      skill,
      env: plan.env,
      first_query: plan.first_query,
      next_step: auth.status === "pending" ? auth.next_step : plan.first_query,
    });
    return EXIT.ok;
  }

  // ── a person at a terminal ──
  const t = ctx.term;
  const intro = [
    c.bold(t, "Let's set up Stacklens"),
    c.dim(t, "Sign in, connect your AI agents, install the skill, run a first query."),
  ];
  ctx.err(pingEnabled(t) ? besideText(render(t, "onit"), intro).join("\n") : intro.join("\n"));
  ctx.err("");
  const ask = async (q: string) => ctx.g.yes || !ctx.interactive || (await ctx.confirm(q));

  // 1. sign in
  if (plan.auth.action === "sign_in") {
    ctx.err(c.bold(t, "1. Sign in"));
    await login(ctx, "login", email ? ["--email", email] : []);
  } else ctx.err(`${c.bold(t, "1. Sign in")}  ${plan.auth.action === "skip" ? c.dim(t, "skipped") : c.green(t, `already signed in (${plan.auth.source})`)}`);

  // 2. agents
  ctx.err("");
  ctx.err(c.bold(t, "2. AI agents"));
  if (!plan.mcp.length) ctx.err(c.dim(t, p.flags["skip-mcp"] ? "  skipped" : "  No agents found. Later: stacklens mcp install <agent>"));
  const named = Boolean((p.flags.agent as string[] | undefined)?.length);
  let anyInstalled = false;
  for (const m of plan.mcp) {
    if (!named && !(await ask(`  Add Stacklens to ${m.agent}?`))) continue;
    try {
      const where = applyInstall(installPlan(m.agent, { url: ctx.auth().apiUrl, project: p.flags.project === true, env: ctx.env }));
      ctx.err(`  ${c.green(t, "✓")} ${m.agent}: ${where}`);
      anyInstalled = true;
    } catch (e) {
      ctx.err(`  ${c.red(t, "✗")} ${m.agent}: ${(e as Error).message}`);
    }
  }
  if (anyInstalled) ctx.err(c.dim(t, `  Agents read the key from STACKLENS_API_KEY. Add to your shell profile:\n    ${plan.env}`));

  // 3. skill
  ctx.err("");
  ctx.err(c.bold(t, "3. Skill"));
  if (!plan.skill.length) ctx.err(c.dim(t, "  skipped"));
  for (const s of plan.skill) {
    if (!(await ask(`  Install the Stacklens skill for ${s.agent}?`))) continue;
    ctx.err(`  ${c.green(t, "✓")} ${installSkill(s.agent, p.flags.project === true, { env: ctx.env })}`);
  }

  // 4. first query
  ctx.err("");
  ctx.err(`${c.bold(t, "4. First query")}  ${c.dim(t, "stacklens search hubspot (free)")}`);
  if (ctx.auth().apiKey) await firstQuery();
  else ctx.err(c.dim(t, "  Sign in first: stacklens login"));
  return EXIT.ok;
}
