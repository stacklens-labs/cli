/**
 * The agent contract (owner, 09.12): machine mode, self-description, init, skill, MCP configs
 * without keys, and every documented example actually parses.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findCommand, COMMANDS } from "../src/commands.js";
import { pendingPath, saveProfile } from "../src/config.js";
import { CLIENTS, installPlan, preview } from "../src/integrations.js";
import { riskOf } from "../src/risk.js";
import { underNpx, upgradeCommand } from "../src/update.js";
import { fakeFetch, pipeTerm, run, tmpEnv, ttyTerm } from "./helpers.js";

const KEY = "sl_secretsecretsecretkey";

function loggedIn(extra: Record<string, string> = {}) {
  const env = tmpEnv(extra);
  saveProfile("default", { api_key: KEY, api_url: "http://fake", team: { id: "t1", name: "Acme" }, scopes: ["read", "unlock"], key_name: "CLI · box" }, env);
  return env;
}

function withHome() {
  const env = tmpEnv();
  const home = join(env.STACKLENS_CONFIG_DIR!, "..", "home");
  mkdirSync(home, { recursive: true });
  return { env: { ...env, HOME: home, PATH: "" }, home };
}

// ─── machine mode ──────────────────────────────────────────────────────────────────────────

describe("machine mode", () => {
  it("--json in a terminal still gives JSON data and JSON errors on stdout", async () => {
    const ok = await run(["companies", "get", "stripe", "--json"], { env: loggedIn(), term: ttyTerm(), fetchImpl: fakeFetch({ stacklens_get_company: { data: { name: "Stripe" } } }) });
    expect(JSON.parse(ok.out).data.name).toBe("Stripe");
    const bad = await run(["products", "get", "--json"], { env: loggedIn(), term: ttyTerm() });
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out).error).toMatchObject({ code: "usage_error", exit_code: 2 });
  });
  it("an unknown command is a JSON error with a next step", async () => {
    const r = await run(["compnies", "get"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).error.next_step).toMatch(/companies/);
  });
  it("--no-input in a terminal never prompts: exit 4 instead of a question", async () => {
    const r = await run(["webhooks", "delete", "wh_1", "--no-input"], { env: loggedIn(), term: ttyTerm(), fetchImpl: fakeFetch({}) });
    expect(r.code).toBe(4);
  });
  it("--dry-run works without login and with no network", async () => {
    const r = await run(["companies", "unlock", "stripe", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ dry_run: true, spends: true, logged_in: false });
  });
  it("warns on stderr when a key is on the command line", async () => {
    const r = await run(["companies", "get", "stripe", "--dry-run", "--arg-x", ["sk", "live", "x".repeat(24)].join("_")]);
    expect(r.err).toMatch(/API key is on the command line/);
  });
});

// ─── self-description ──────────────────────────────────────────────────────────────────────

describe("self-description", () => {
  it("commands --json lists every command and builtin with flags and examples", async () => {
    const r = await run(["commands", "--json"]);
    const j = JSON.parse(r.out);
    expect(j.commands).toHaveLength(COMMANDS.length);
    expect(j.builtins.map((b: { command: string }) => b.command)).toEqual(expect.arrayContaining(["init", "login", "auth status", "tools describe", "skill show"]));
    for (const c of j.commands) expect(c.examples.length, c.command).toBeGreaterThan(0);
    const unlock = j.commands.find((c: { command: string }) => c.command === "companies unlock");
    expect(unlock).toMatchObject({ spends: true, consent: ["--yes", "--max-credits"] });
    expect(j.exit_codes["8"]).toMatch(/max-credits/);
  });
  it("<command> --help --json gives flags with types and enums", async () => {
    const r = await run(["products", "get", "--help", "--json"]);
    const j = JSON.parse(r.out);
    expect(j.command).toBe("products get");
    expect(j.positionals[0]).toMatchObject({ name: "catalog_type" });
    const b = await run(["login", "--help", "--json"]);
    expect(JSON.parse(b.out).flags.map((f: { flag: string }) => f.flag)).toEqual(expect.arrayContaining(["--complete", "--email", "--timeout"]));
  });
  it("text help shows a runnable example FIRST", async () => {
    for (const argv of [["search", "--help"], ["team", "list", "--help"], ["login", "--help"], ["--help"]]) {
      const r = await run(argv);
      const lines = r.out.split("\n").filter(Boolean);
      expect(lines[1], argv.join(" ")).toBe("Example");
      expect(lines[2]!.trim(), argv.join(" ")).toMatch(/^(stacklens |echo |eval |export )/);
    }
  });
  it("tools describe --json carries schema, annotations and _meta", async () => {
    const r = await run(["tools", "describe", "stacklens_search", "--json"]);
    expect(Object.keys(JSON.parse(r.out))).toEqual(expect.arrayContaining(["inputSchema", "annotations", "_meta", "spends", "command"]));
  });
  it("tools list --json has a spends column", async () => {
    const r = await run(["tools", "list", "--json"]);
    const rows = JSON.parse(r.out).data as Array<{ name: string; spends: boolean }>;
    expect(rows.find((x) => x.name === "stacklens_buy_technographics")!.spends).toBe(true);
    expect(rows.find((x) => x.name === "stacklens_quote_technographics")!.spends).toBe(false);
  });
});

// ─── _meta drives the spend gate ───────────────────────────────────────────────────────────

describe("server _meta is the source of truth", () => {
  it("spends:true raises a whole-tool rule; spends:false lowers a stale spend to a confirmation", () => {
    expect(riskOf("stacklens_get_company", {}, undefined, { "ai.stacklens/spends": true })).toBe("spend");
    expect(riskOf("stacklens_buy_technographics", {}, undefined, { "ai.stacklens/spends": false })).toBe("confirm");
    expect(riskOf("stacklens_quote_technographics", {}, undefined, { "ai.stacklens/spends": false })).toBe("read");
  });
  it("action-dependent tools keep their per-action level (a list is not a spend)", () => {
    expect(riskOf("stacklens_manage_team", { action: "list" }, { destructiveHint: true }, { "ai.stacklens/spends": true })).toBe("read");
    expect(riskOf("stacklens_manage_team", { action: "invite" }, { destructiveHint: true }, { "ai.stacklens/spends": true })).toBe("confirm");
  });
  it("a tool newer than the CLI is classified by the server's flags", () => {
    expect(riskOf("stacklens_new_thing", {}, { readOnlyHint: false }, { "ai.stacklens/spends": true })).toBe("spend");
    expect(riskOf("stacklens_new_thing", {}, { readOnlyHint: false, destructiveHint: false }, { "ai.stacklens/spends": false })).toBe("write");
    expect(riskOf("stacklens_new_thing", {}, { destructiveHint: true }, { "ai.stacklens/spends": false })).toBe("confirm");
    expect(riskOf("stacklens_new_thing", {}, { readOnlyHint: true }, { "ai.stacklens/spends": false })).toBe("read");
    expect(riskOf("stacklens_new_thing", {})).toBe("confirm");
  });
});

// ─── auth ──────────────────────────────────────────────────────────────────────────────────

describe("auth status / list / switch", () => {
  it("status names the source, team, scopes and key name; never the whole key", async () => {
    const r = await run(["auth", "status", "--json"], { env: loggedIn() });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j).toMatchObject({ logged_in: true, key_source: "profile", team: { name: "Acme" }, scopes: ["read", "unlock"], key_name: "CLI · box" });
    expect(j.source).toMatch(/profile "default" in .*config\.json/);
    expect(r.out).not.toContain(KEY);
  });
  it("status --check shows the key's expiry from the server", async () => {
    const f = fakeFetch({
      stacklens_diagnose_access: (a: Record<string, unknown>) =>
        a.what === "keys"
          ? { data: [{ name: "CLI · box", is_current: true, scopes: ["read"], expires_at: "2027-03-09T00:00:00Z" }] }
          : { data: { team: { id: "t1", name: "Acme" } } },
    });
    const r = await run(["auth", "status", "--check"], { env: loggedIn(), fetchImpl: f });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ valid: true, scopes: ["read"], expires_at: "2027-03-09T00:00:00Z" });
  });
  it("status --check keeps the saved team id when the server's account answer names the team only", async () => {
    const f = fakeFetch({
      stacklens_diagnose_access: (a: Record<string, unknown>) =>
        a.what === "keys" ? { data: [{ name: "CLI · box", is_current: true, scopes: ["read"] }] } : { data: { team: "Acme" } },
    });
    const r = await run(["auth", "status", "--check"], { env: loggedIn(), fetchImpl: f });
    expect(JSON.parse(r.out).team).toEqual({ id: "t1", name: "Acme" });
  });
  it("status without a login: exit 3 and the next step", async () => {
    const r = await run(["auth", "status"]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out)).toMatchObject({ logged_in: false, next_step: "stacklens login --json" });
  });
  it("the environment wins and says so", async () => {
    const r = await run(["auth", "status"], { env: loggedIn({ STACKLENS_API_KEY: "sl_envenvenvenvenvenvenv" }) });
    expect(JSON.parse(r.out)).toMatchObject({ key_source: "env", source: "STACKLENS_API_KEY (environment)", team: null });
  });
  it("list and switch", async () => {
    const env = loggedIn();
    saveProfile("work", { api_key: "sl_workworkworkworkwork", team: { id: "t2", name: "Work" } }, env);
    const l = JSON.parse((await run(["auth", "list"], { env })).out).data;
    expect(l.map((x: { profile: string }) => x.profile)).toEqual(["default", "work"]);
    expect((await run(["auth", "switch", "work"], { env })).code).toBe(0);
    expect(JSON.parse((await run(["auth", "status"], { env })).out).team.name).toBe("Work");
    const bad = await run(["auth", "switch", "wrk"], { env });
    expect(bad.code).toBe(2);
    expect(JSON.parse(bad.out).error.next_step).toMatch(/work/);
  });
  // TASK-4068 (Mac QA 0.1.7, Ф1): logout used to forget the key locally and leave it working on the server.
  const server = (status: number, body: unknown, seen: { method?: string; url?: string; auth?: string | null }[] = []) =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ method: init?.method, url: String(input), auth: new Headers(init?.headers).get("authorization") });
      return Response.json(body, { status });
    }) as typeof fetch;
  it("logout revokes the saved key on the server, then removes it", async () => {
    const seen: { method?: string; url?: string; auth?: string | null }[] = [];
    const env = loggedIn();
    const r = await run(["logout"], { env, fetchImpl: server(200, { revoked: true }, seen) });
    expect(JSON.parse(r.out)).toMatchObject({ logged_out: true, key_revoked: true, revoke: "revoked", next_step: null });
    expect(seen).toEqual([{ method: "DELETE", url: "http://fake/api/v1/me/keys/current", auth: `Bearer ${KEY}` }]);
    expect((await run(["auth", "token"], { env })).code).not.toBe(0);
  });
  it("a key the server no longer accepts counts as ended", async () => {
    const r = await run(["logout"], { env: loggedIn(), fetchImpl: server(401, { error: { code: "invalid_key" } }) });
    expect(JSON.parse(r.out)).toMatchObject({ key_revoked: true, revoke: "gone", next_step: null });
  });
  it("when the server cannot revoke it, logout still removes the key and says where to revoke it", async () => {
    for (const [status, body, outcome, why] of [
      [404, { error: { code: "no_such_method" } }, "unsupported", /cannot revoke a key from the terminal/],
      [409, { error: { code: "still_in_use" } }, "default_key", /default key/],
      [500, { error: { code: "internal_error" } }, "unreachable", /answered 500/],
    ] as const) {
      const r = await run(["logout"], { env: loggedIn(), fetchImpl: server(status, body) });
      const j = JSON.parse(r.out);
      expect(j).toMatchObject({ logged_out: true, key_revoked: false, revoke: outcome, revoke_url: "http://fake/en/workspace/api/keys" });
      expect(j.next_step).toMatch(why);
      expect(j.next_step).toContain('revoke "CLI · box"');
    }
    const off = await run(["logout"], { env: loggedIn(), fetchImpl: (async () => { throw Object.assign(new Error("x"), { code: "ECONNREFUSED" }); }) as typeof fetch });
    expect(JSON.parse(off.out)).toMatchObject({ logged_out: true, key_revoked: false, revoke: "unreachable" });
    expect(JSON.parse(off.out).next_step).toMatch(/connection was refused.*may still work/);
  });
  it("a key from STACKLENS_API_KEY is not this login's: nothing is revoked", async () => {
    const seen: { method?: string }[] = [];
    const r = await run(["logout"], { env: { ...tmpEnv(), STACKLENS_API_KEY: KEY }, fetchImpl: server(200, {}, seen) });
    expect(seen).toEqual([]);
    expect(JSON.parse(r.out)).toMatchObject({ logged_out: false, key_revoked: false, revoke: "not_saved", env_key_still_set: true });
  });
});

// ─── MCP configs never hold a key ──────────────────────────────────────────────────────────

describe("mcp install", () => {
  it("no agent config contains the key, in either scope; each references STACKLENS_API_KEY or a secret input", () => {
    for (const client of CLIENTS) {
      for (const project of [false, true]) {
        let text: string;
        try {
          text = preview(installPlan(client, { url: "https://app.stacklens.ai", project, env: { HOME: "/h", STACKLENS_API_KEY: KEY } }));
        } catch {
          continue; // a client without that scope
        }
        expect(text, `${client} project=${project}`).not.toContain(KEY);
        expect(text, `${client} project=${project}`).toMatch(/STACKLENS_API_KEY|input:stacklens-api-key/);
      }
    }
  });
  it("--print in machine mode is JSON and changes nothing", async () => {
    const { env, home } = withHome();
    const r = await run(["mcp", "install", "cursor", "--print"], { env });
    expect(JSON.parse(r.out)).toMatchObject({ agent: "cursor", applied: false });
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
  });
  it("the old name `claude` still works", async () => {
    const r = await run(["mcp", "install", "claude", "--print"], { env: withHome().env });
    expect(JSON.parse(r.out).agent).toBe("claude-code");
  });
});

// ─── init and the skill ────────────────────────────────────────────────────────────────────

describe("init", () => {
  it("--json without --yes prints the plan and changes nothing", async () => {
    const { env, home } = withHome();
    mkdirSync(join(home, ".cursor"));
    const r = await run(["init", "--json"], { env });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.applied).toBe(false);
    expect(j.plan.mcp.map((m: { agent: string }) => m.agent)).toEqual(["cursor"]); // detected by ~/.cursor
    expect(j.plan.auth.action).toBe("sign_in");
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
  });
  it("--yes --json applies: agent configs (env reference), skill file, and a pending sign-in for the person", async () => {
    const { env, home } = withHome();
    const f = (async (url: string) => {
      if (String(url).endsWith("/api/cli/device/code")) {
        return Response.json({ device_code: "dc_1", user_code: "WDJB-MJHT", verification_uri: "https://app/cli", verification_uri_complete: "https://app/cli?code=WDJB-MJHT", expires_in: 900, interval: 5 });
      }
      throw new Error("unexpected " + url);
    }) as typeof fetch;
    const r = await run(["init", "--agent", "cursor,codex", "--yes", "--json", "--email", "ann@acme.com"], { env, fetchImpl: f });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.auth).toMatchObject({ status: "pending", user_code: "WDJB-MJHT", next_step: "stacklens login --complete" });
    expect(r.out).not.toContain("dc_1");
    expect(JSON.parse(readFileSync(pendingPath(env), "utf8")).device_code).toBe("dc_1");
    expect(j.auth.verification_uri_complete).toBe("https://app/cli?code=WDJB-MJHT#email=ann%40acme.com");
    expect(j.mcp.map((m: { status: string }) => m.status)).toEqual(["installed", "installed"]);
    const cursor = readFileSync(join(home, ".cursor", "mcp.json"), "utf8");
    expect(cursor).toContain("${env:STACKLENS_API_KEY}");
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain('bearer_token_env_var = "STACKLENS_API_KEY"');
    expect(readFileSync(join(home, ".codex", "skills", "stacklens", "SKILL.md"), "utf8")).toMatch(/^---\nname: stacklens/);
    expect(j.next_step).toBe("stacklens login --complete");
  });
});

describe("skill", () => {
  it("skill show prints the one SKILL.md; it teaches the agent sign-in and spending rules", async () => {
    const r = await run(["skill", "show"]);
    const text = readFileSync(join(__dirname, "..", "skill", "SKILL.md"), "utf8").trimEnd();
    expect(r.out).toBe(text);
    for (const must of ["auth status --json", "login --json", "login --complete", "--max-credits", "technographics quote", "--email", "verified email", "exit"]) {
      expect(text, must).toContain(must);
    }
  });
});

// ─── every documented example parses ───────────────────────────────────────────────────────

/** Split a shell line into words (quotes honoured; comments, pipes and redirects cut off). */
function shellWords(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let q: string | null = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === q) q = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      continue;
    }
    if (ch === "#" && !cur) break;
    if (ch === "|" || ch === ">" || ch === "&") break;
    if (/\s/.test(ch)) {
      if (cur || has) words.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
  }
  if (cur || has) words.push(cur);
  return words;
}

function documentedExamples(): Array<{ from: string; line: string }> {
  const out: Array<{ from: string; line: string }> = [];
  for (const file of ["README.md", "skill/SKILL.md"]) {
    const text = readFileSync(join(__dirname, "..", file), "utf8");
    for (const m of text.matchAll(/^\s*(stacklens [^\n`]+)$/gm)) out.push({ from: file, line: m[1]! });
    for (const m of text.matchAll(/`(stacklens [^`\n]+)`/g)) out.push({ from: file, line: m[1]! });
  }
  for (const c of COMMANDS) for (const e of c.examples ?? []) out.push({ from: `commands ${c.path.join(" ")}`, line: e });
  return out;
}

describe("documented examples", () => {
  it("every curated-command example in README, SKILL.md and the command map parses (dry run, no network)", async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const { from, line } of documentedExamples()) {
      if (/…|\.\.\.|<[a-z_ ]+>/i.test(line) && !/<(device_code|quote_token|id|table_id|list_id|detector_id|webhook_id|download_id|tool)>/.test(line)) continue;
      const argv = shellWords(line.replace(/<[a-z_]+>/g, "x1")).slice(1);
      if (!argv.length || !findCommand(argv.filter((w) => !w.startsWith("-")).slice(0, 3))) continue;
      if (argv.includes("--help") || argv.includes("--save") || argv.some((w) => w.startsWith("@"))) continue; // files the test does not have
      const r = await run([...argv, "--dry-run"], { term: pipeTerm() });
      checked++;
      if (r.code !== 0) failures.push(`${from}: ${line}\n   → ${r.out || r.err}`);
    }
    expect(failures).toEqual([]);
    expect(checked).toBeGreaterThan(40);
  });
});

describe("upgrade command follows how this copy was installed", () => {
  it("npm install → npm i -g", () => {
    expect(upgradeCommand({ node: "20.19.6" } as NodeJS.ProcessVersions, "linux")).toBe("npm i -g @stacklens/cli");
  });
  it("standalone build → the install script, never npm (a second copy)", () => {
    const bun = { node: "24.3.0", bun: "1.4.5" } as unknown as NodeJS.ProcessVersions;
    expect(upgradeCommand(bun, "darwin")).toBe("curl -fsSL https://stacklens.ai/install.sh | sh");
    expect(upgradeCommand(bun, "win32")).toBe("irm https://stacklens.ai/install.ps1 | iex");
  });
});

describe("update check", () => {
  it("is silent under npx", () => {
    expect(underNpx({ npm_execpath: "/usr/lib/node_modules/npm/bin/npx-cli.js" })).toBe(true);
    expect(underNpx({ npm_command: "exec" })).toBe(true);
    expect(underNpx({})).toBe(false);
  });
});
