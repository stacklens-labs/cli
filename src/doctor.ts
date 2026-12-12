import { configPath, maskKey, permissionIssues, readConfig, writeConfig, readPending, writePending } from "./config.js";
import type { Ctx } from "./context.js";
import { callTool, DOCS_MCP_URL, rpc } from "./mcp.js";
import { CliError, EXIT } from "./errors.js";
import { c } from "./term.js";
import { CLIENT_INFO, VERSION, userAgent } from "./version.js";

type Status = "ok" | "warn" | "fail";
interface Check {
  name: string;
  status: Status;
  detail: string;
  fix?: string;
}

export async function doctor(ctx: Ctx): Promise<{ checks: Check[]; ok: boolean }> {
  const checks: Check[] = [];
  // The standalone binary carries its own runtime; the Node line only means something for the npm install (QA 10.12).
  if (!process.versions.bun) {
    const major = Number(process.versions.node.split(".")[0]);
    checks.push({ name: "node", status: major >= 18 ? "ok" : "fail", detail: `v${process.versions.node}`, fix: major >= 18 ? undefined : "Install Node.js 18 or newer." });
  }
  checks.push({ name: "cli", status: "ok", detail: `stacklens ${VERSION}` });

  const perms = permissionIssues(ctx.env);
  checks.push(
    perms.length
      ? { name: "config permissions", status: "fail", detail: perms.map((p) => `${p.path} is ${p.mode}, should be ${p.want}`).join("; "), fix: "Run `stacklens doctor --fix` or chmod 600 the file / 700 the folder." }
      : { name: "config permissions", status: "ok", detail: configPath(ctx.env) },
  );

  const auth = ctx.auth();
  checks.push({ name: "server", status: "ok", detail: auth.apiUrl });
  if (!auth.apiKey) {
    checks.push({ name: "auth", status: "warn", detail: "not logged in", fix: "Run `stacklens login`." });
  }

  // reachability + clock
  const t0 = Date.now();
  try {
    const res = await ctx.fetchImpl(`${auth.apiUrl}/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": userAgent() },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT_INFO } }),
      signal: AbortSignal.timeout(10_000),
    });
    const ms = Date.now() - t0;
    checks.push({ name: "network", status: res.ok ? "ok" : "fail", detail: `${new URL(auth.apiUrl).host} answered ${res.status} in ${ms} ms` });
    const date = res.headers.get("date");
    if (date) {
      const skew = Math.round((Date.now() - Date.parse(date)) / 1000);
      checks.push({ name: "clock", status: Math.abs(skew) > 300 ? "warn" : "ok", detail: `${skew >= 0 ? "+" : ""}${skew}s vs server`, fix: Math.abs(skew) > 300 ? "Sync your clock (timedatectl / ntp)." : undefined });
    }
  } catch (e) {
    checks.push({ name: "network", status: "fail", detail: `cannot reach ${auth.apiUrl}: ${(e as Error).message}`, fix: "Check the connection, a proxy (HTTPS_PROXY), or STACKLENS_API_URL." });
  }

  if (auth.apiKey) {
    try {
      const r = await callTool({ url: `${auth.apiUrl}/api/mcp`, apiKey: auth.apiKey, fetchImpl: ctx.fetchImpl }, "stacklens_diagnose_access", { what: "account" });
      const p = r.payload as Record<string, unknown>;
      const team = (p.team as Record<string, unknown> | undefined)?.name ?? (p.data as Record<string, unknown> | undefined)?.team;
      checks.push({ name: "auth", status: "ok", detail: `${maskKey(auth.apiKey)} from ${auth.keySource}${team ? `, team ${typeof team === "string" ? team : JSON.stringify(team)}` : ""}` });
    } catch (e) {
      // Only a refused key is fixed by signing in again; a server that is not Stacklens (404) or is down is not
      // (Mac QA 0.1.9: "Server answered 404. → Run stacklens login").
      const refused = e instanceof CliError && e.exitCode === EXIT.auth;
      const serverDown = checks.some((x) => x.name === "network" && x.status === "fail") || /does not answer like the Stacklens API/.test((e as Error).message);
      checks.push({
        name: "auth",
        status: "fail",
        detail: (e as Error).message,
        fix: refused ? "Run `stacklens login`." : serverDown ? `Check STACKLENS_API_URL (${auth.apiUrl}): it does not answer like the Stacklens API.` : "Retry later; if it persists, run `stacklens login`.",
      });
    }
  }

  try {
    await rpc({ url: DOCS_MCP_URL, fetchImpl: ctx.fetchImpl, timeoutMs: 8000 }, "tools/list");
    checks.push({ name: "docs", status: "ok", detail: new URL(DOCS_MCP_URL).host });
  } catch (e) {
    checks.push({ name: "docs", status: "warn", detail: (e as Error).message });
  }
  return { checks, ok: !checks.some((x) => x.status === "fail") };
}

export function renderChecks(ctx: Ctx, checks: Check[]): string {
  const icon = { ok: c.green(ctx.term, "✓"), warn: c.yellow(ctx.term, "!"), fail: c.red(ctx.term, "✗") };
  return checks
    .map((x) => `${icon[x.status]} ${x.name.padEnd(19)} ${x.detail}${x.fix ? `\n  ${c.dim(ctx.term, "→ " + x.fix)}` : ""}`)
    .join("\n");
}

export function fixPermissions(ctx: Ctx): void {
  const cfg = readConfig(ctx.env);
  writeConfig(cfg, ctx.env); // rewrites with 0600 / 0700
  const pending = readPending(ctx.env);
  if (pending) writePending(pending, ctx.env);
}
