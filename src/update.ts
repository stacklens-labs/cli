/**
 * Once a day, in an interactive terminal only, ask the npm registry for the latest version and say
 * so on stderr. Never in a pipe or CI; off with STACKLENS_NO_UPDATE_CHECK=1. Failures are silent.
 */
import { readConfig, writeConfig } from "./config.js";
import type { Ctx } from "./context.js";
import { c } from "./term.js";
import { VERSION } from "./version.js";

const DAY = 24 * 3600 * 1000;

export function newer(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

/** Under `npx` the newest version runs anyway; telling the person to upgrade is noise. */
export function underNpx(env: NodeJS.ProcessEnv): boolean {
  return /\bnpx\b/.test(env.npm_execpath ?? "") || /\bnpx\b|npm\/[\d.]+ .*exec/.test(env.npm_config_user_agent ?? "") || env.npm_command === "exec";
}

/**
 * How THIS copy was installed decides how to upgrade it: the standalone build (install.sh / install.ps1) runs
 * under Bun's runtime and npm does not know about it, so telling it `npm i -g` would install a second copy beside it.
 */
export function upgradeCommand(versions: NodeJS.ProcessVersions = process.versions, platform: NodeJS.Platform = process.platform): string {
  if (typeof (versions as Record<string, string | undefined>).bun === "string") {
    return platform === "win32" ? "irm https://stacklens.ai/install.ps1 | iex" : "curl -fsSL https://stacklens.ai/install.sh | sh";
  }
  return "npm i -g @stacklens/cli";
}

export function updateCheckAllowed(ctx: Ctx): boolean {
  return (
    ctx.term.isTTY && ctx.term.errTTY && !ctx.term.ci && !ctx.machine &&
    !ctx.env.STACKLENS_NO_UPDATE_CHECK && !ctx.env.NO_UPDATE_NOTIFIER && !underNpx(ctx.env) &&
    !ctx.g.quiet && !VERSION.includes("dev")
  );
}

export async function maybeNotifyUpdate(ctx: Ctx, now = Date.now()): Promise<void> {
  if (!updateCheckAllowed(ctx)) return;
  try {
    const cfg = readConfig(ctx.env);
    let latest = cfg.latest_version;
    if (!cfg.update_checked_at || now - Date.parse(cfg.update_checked_at) > DAY) {
      const res = await ctx.fetchImpl("https://registry.npmjs.org/@stacklens/cli/latest", { signal: AbortSignal.timeout(1500) });
      if (res.ok) latest = String(((await res.json()) as { version?: string }).version ?? "");
      writeConfig({ ...cfg, update_checked_at: new Date(now).toISOString(), latest_version: latest }, ctx.env);
    }
    if (latest && newer(latest, VERSION)) {
      ctx.err(c.dim(ctx.term, `\nA new stacklens is out: ${VERSION} → ${latest}.  ${upgradeCommand()}`));
    }
  } catch {
    /* never fail a command because of the update check */
  }
}
