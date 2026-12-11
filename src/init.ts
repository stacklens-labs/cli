/**
 * `stacklens init` — one command from nothing to a working agent setup (owner, 09.12: agents first).
 *
 *   1. sign in (or, without a terminal, start a sign-in the agent shows to its person)
 *   2. connect the detected agents: the MCP server (env-var reference, never the key), the skill, and the key line in
 *      the shell profile
 *   3. a free first query
 *
 * `--json` without `--yes` prints the PLAN and changes nothing. A terminal person answers ONE question for all agents
 * found (default yes, TASK-4060); `--yes` or naming `--agent` answers for them.
 */
import { GLOBAL_FLAGS, parseFlags } from "./args.js";
import type { Ctx } from "./context.js";
import { EXIT } from "./errors.js";
import { addKeyToProfile, applyInstall, CLIENT_LABEL, clientId, CLIENTS, detectAgents, ENV_EXPORT_LINE, home, installPlan, installSkill, preview, skillPath, SKILL_AGENTS, type Client } from "./integrations.js";
import { keySourceLabel } from "./config.js";
import { login, printJson, startPendingLogin, validEmail } from "./login.js";
import { besideText, pingEnabled, render } from "./ping.js";
import { askYesNo } from "./prompt.js";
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

function tilde(file: string, env: NodeJS.ProcessEnv): string {
  const h = home(env);
  return file.startsWith(h + "/") ? `~${file.slice(h.length)}` : file;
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
  const skillAgents = agents.filter((x): x is SkillAgent => (SKILL_AGENTS as readonly string[]).includes(x));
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
    const profile = mcp.some((m) => m.status === "installed") ? addKeyToProfile(ctx.env) : null;
    printJson(ctx, {
      applied: true,
      auth,
      mcp,
      skill,
      env: plan.env,
      env_profile: profile ? { file: profile.file, added: !profile.already } : null,
      first_query: plan.first_query,
      next_step: auth.status === "pending" ? auth.next_step : plan.first_query,
    });
    return EXIT.ok;
  }

  // ── a person at a terminal ──
  const t = ctx.term;
  const intro = [
    c.bold(t, "Let's set up Stacklens"),
    c.dim(t, "Sign in, connect your AI agents, run a first query."),
  ];
  ctx.err(pingEnabled(t) ? besideText(render(t, "onit"), intro).join("\n") : intro.join("\n"));
  ctx.err("");
  // 1. sign in
  if (plan.auth.action === "sign_in") {
    ctx.err(c.bold(t, "1. Sign in"));
    await login(ctx, "login", email ? ["--email", email] : [], { fromInit: true });
  } else ctx.err(`${c.bold(t, "1. Sign in")}  ${plan.auth.action === "skip" ? c.dim(t, "skipped") : c.green(t, `already signed in (${plan.auth.source})`)}`);

  // 2. agents: ONE question for everything found (owner, 10.12: six [y/N] questions read as a form, and Enter said
  // "no" to each). The MCP server and the skill go together; one agent at a time stays possible later.
  ctx.err("");
  ctx.err(c.bold(t, "2. AI agents"));
  const project = p.flags.project === true;
  const later = c.dim(t, "  Later: stacklens mcp install <agent> · stacklens skill install <agent>");
  if (!plan.mcp.length && !plan.skill.length) {
    ctx.err(c.dim(t, p.flags["skip-mcp"] ? "  skipped" : "  No AI agents found on this computer."));
    if (!p.flags["skip-mcp"]) ctx.err(later);
  } else {
    const names = [...new Set([...plan.mcp.map((m) => m.agent), ...plan.skill.map((s) => s.agent)])].map((x) => CLIENT_LABEL[x]);
    ctx.err(`  Found: ${names.join(", ")}`);
    const named = Boolean((p.flags.agent as string[] | undefined)?.length);
    const go =
      named || ctx.g.yes || !ctx.interactive
        ? true
        : await askYesNo(`  Connect Stacklens to ${names.length === 1 ? "it" : "them"}?`, true, () => {
            // It writes other programs' configs: a keyboard it cannot read is not a "yes" (Mac QA 0.1.7: "n" typed, 4 configs written).
            ctx.err(c.dim(t, "  Could not read the keyboard, so nothing was connected."));
            return false;
          });
    if (!go) {
      ctx.err(c.dim(t, "  Skipped."));
      ctx.err(later);
    } else {
      let anyInstalled = false;
      for (const m of plan.mcp) {
        try {
          const where = applyInstall(installPlan(m.agent, { url: ctx.auth().apiUrl, project, env: ctx.env }));
          ctx.err(`  ${c.green(t, "✓")} ${CLIENT_LABEL[m.agent]}: ${where}`);
          anyInstalled = true;
        } catch (e) {
          ctx.err(`  ${c.red(t, "✗")} ${CLIENT_LABEL[m.agent]}: ${(e as Error).message}`);
        }
      }
      for (const s of plan.skill) {
        try {
          ctx.err(`  ${c.green(t, "✓")} ${CLIENT_LABEL[s.agent]} skill: ${installSkill(s.agent, project, { env: ctx.env })}`);
        } catch (e) {
          ctx.err(`  ${c.red(t, "✗")} ${CLIENT_LABEL[s.agent]} skill: ${(e as Error).message}`);
        }
      }
      if (anyInstalled) {
        // VS Code's config asks for the key itself (`${input:…}`); the shell profile does not reach it (Mac QA 0.1.7).
        if (plan.mcp.some((m) => m.agent === "vscode")) ctx.err(c.dim(t, "  VS Code asks for the key the first time it connects: paste the output of `stacklens auth token`."));
        const r = addKeyToProfile(ctx.env);
        if (!r) ctx.err(c.dim(t, `  Agents read the key from STACKLENS_API_KEY. Set it for your user: ${plan.env}`));
        else if (r.already) ctx.err(c.dim(t, `  Agents get the key from ${tilde(r.file, ctx.env)} (already set up).`));
        else {
          ctx.err(`  ${c.green(t, "✓")} Key for agents: added to ${tilde(r.file, ctx.env)}`);
          const reopen = plan.mcp.map((m) => CLIENT_LABEL[m.agent]).filter((x) => x !== CLIENT_LABEL.vscode);
          if (reopen.length) ctx.err(c.dim(t, `  Quit and reopen ${reopen.join(", ")} and open a new terminal, so they pick it up.`));
        }
      }
    }
  }

  // 3. first query
  ctx.err("");
  ctx.err(`${c.bold(t, "3. First query")}  ${c.dim(t, "stacklens search hubspot (free)")}`);
  if (!ctx.auth().apiKey) {
    ctx.err(c.dim(t, "  Sign in first: stacklens login"));
    return EXIT.ok;
  }
  // The setup above is done whatever this query answers: a failed first query is a line, not init's exit code
  // (QA 10.12: an empty "Error:" and exit 7 made `curl … | sh` look failed after a complete setup).
  try {
    await firstQuery();
  } catch (e) {
    const msg = (e as Error).message || (e as Error).name || "unknown error";
    ctx.err(`  ${c.yellow(t, "!")} The first query did not work: ${msg}`);
    ctx.err(c.dim(t, "  Setup is done. Try it again: stacklens search hubspot"));
  }
  return EXIT.ok;
}
