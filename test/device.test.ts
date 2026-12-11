import { createServer, type Server } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { pollForGrant, requestDeviceCode } from "../src/auth.js";
import { configPath, pendingPath, readConfig, writePending } from "../src/config.js";
import { pipeTerm, run, tmpEnv, ttyTerm } from "./helpers.js";

let server: Server | undefined;
/** Node 18 keeps fetch's keep-alive sockets open, so close() alone waits for them forever (Node 19+ drops idle ones). */
const stop = (s: Server) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
afterEach(() => (server ? stop(server) : undefined));

/** A fake device-flow server answering the token endpoint from a script of responses. */
function fakeServer(script: Array<{ status: number; body: unknown }>, seen: Array<{ path: string; body: unknown }> = []): Promise<string> {
  let i = 0;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ path: req.url!, body });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/cli/device/code") {
        res.end(JSON.stringify({ device_code: "dc_secret", user_code: "BCDF-GHJK", verification_uri: "http://x/cli", verification_uri_complete: "http://x/cli?code=BCDF-GHJK", expires_in: 600, interval: 1 }));
        return;
      }
      const step = script[Math.min(i++, script.length - 1)]!;
      res.statusCode = step.status;
      res.end(JSON.stringify(step.body));
    });
  });
  return new Promise((resolve) => server!.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as { port: number }).port}`)));
}

const grant = { api_key: "sl_grantedgrantedgranted", key_id: "k_1", team: { id: "t1", name: "Acme" }, scopes: ["read"], user: { email: "ana@acme.com" } };

describe("device flow", () => {
  it("pending → slow_down (+5 s) → success", async () => {
    const base = await fakeServer([
      { status: 400, body: { error: "authorization_pending" } },
      { status: 400, body: { error: "slow_down" } },
      { status: 400, body: { error: "authorization_pending" } },
      { status: 200, body: grant },
    ]);
    const code = await requestDeviceCode(base, "login");
    expect(code.user_code).toBe("BCDF-GHJK");
    const sleeps: number[] = [];
    const g = await pollForGrant(base, code, { sleep: async (ms) => void sleeps.push(ms) });
    expect(g.api_key).toBe(grant.api_key);
    expect(sleeps).toEqual([1000, 1000, 6000, 6000]);
  });
  it("expired_token → exit 3", async () => {
    const base = await fakeServer([{ status: 400, body: { error: "expired_token" } }]);
    const code = await requestDeviceCode(base, "login");
    await expect(pollForGrant(base, code, { sleep: async () => {} })).rejects.toMatchObject({ exitCode: 3 });
  });
  it("access_denied → exit 4", async () => {
    const base = await fakeServer([{ status: 400, body: { error: "access_denied" } }]);
    const code = await requestDeviceCode(base, "signup");
    await expect(pollForGrant(base, code, { sleep: async () => {} })).rejects.toMatchObject({ exitCode: 4 });
  });
  it("gives up at expires_in even if the server keeps saying pending", async () => {
    const base = await fakeServer([{ status: 400, body: { error: "authorization_pending" } }]);
    const code = { ...(await requestDeviceCode(base, "login")), expires_in: 3 };
    let t = 0;
    await expect(pollForGrant(base, code, { sleep: async (ms) => void (t += ms), now: () => t })).rejects.toMatchObject({ exitCode: 3 });
  });
  it("sends client, hostname, os and mode", async () => {
    const seen: Array<{ path: string; body: unknown }> = [];
    const base = await fakeServer([], seen);
    await requestDeviceCode(base, "signup");
    expect(seen[0]!.body).toMatchObject({ mode: "signup", client: expect.stringMatching(/^stacklens-cli\//), os: expect.any(String), hostname: expect.any(String) });
  });
  it("`stacklens login` in a terminal: code + link on stderr, key stored 0600, never printed whole", async () => {
    const base = await fakeServer([{ status: 200, body: grant }]);
    const env = tmpEnv({ STACKLENS_API_URL: base });
    const r = await run(["login", "--email", "ana@acme.com"], { env, term: ttyTerm(), fetchImpl: fetch });
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/Your code:.*BCDF-GHJK/);
    expect(r.err).toMatch(/cli\?code=BCDF-GHJK#email=ana%40acme\.com/);
    expect(r.err + r.out).not.toMatch(/sl_grantedgrantedgranted/);
    expect(statSync(configPath(env)).mode & 0o777).toBe(0o600);
    expect(readConfig(env).profiles.default).toMatchObject({ api_key: grant.api_key, user_email: "ana@acme.com", team: { name: "Acme" } });
  }, 15_000);
  it("an interactive sign-in removes a stale pending file at start, and leaves one a concurrent `login --json` wrote during its wait", async () => {
    for (const [step, code] of [[{ status: 200, body: grant }, 0], [{ status: 400, body: { error: "access_denied" } }, 4], [{ status: 400, body: { error: "expired_token" } }, 3]] as const) {
      const base = await fakeServer([step]);
      const env = tmpEnv({ STACKLENS_API_URL: base });
      writePending({ device_code: "dc_stale", user_code: "STAL-EOLD", mode: "login", api_url: base, expires_at: new Date(Date.now() + 600_000).toISOString() }, env);
      const whilePolling: boolean[] = [];
      const spy: typeof fetch = (url, init) => {
        if (String(url).includes("/token")) {
          whilePolling.push(existsSync(pendingPath(env)));
          // an agent ran `login --json` meanwhile: its file is not this flow's to delete
          writePending({ device_code: "dc_during", user_code: "DURI-NGXX", mode: "login", api_url: base, expires_at: new Date(Date.now() + 600_000).toISOString() }, env);
        }
        return fetch(url, init);
      };
      const r = await run(["login", "--no-browser"], { env, term: ttyTerm(), fetchImpl: spy });
      expect(r.code, String(code)).toBe(code);
      expect(whilePolling.length).toBeGreaterThan(0);
      expect(whilePolling.every((x) => x === false), "pending file still there while the terminal flow polls").toBe(true);
      expect(JSON.parse(readFileSync(pendingPath(env), "utf8")), String(code)).toMatchObject({ device_code: "dc_during" });
      await stop(server!);
      server = undefined;
    }
  }, 20_000);
  it("agent sign-in: `login` without a terminal keeps the device_code in a 0600 file, never on stdout; `--complete` reads it", async () => {
    const seen: Array<{ path: string; body: unknown }> = [];
    const base = await fakeServer([{ status: 503, body: { error: "temporarily_unavailable" } }, { status: 200, body: { ...grant, key_name: "CLI · box" } }], seen);
    const env = tmpEnv({ STACKLENS_API_URL: base });
    const r1 = await run(["signup", "--email", "ana+x@acme.com"], { env, term: pipeTerm(), fetchImpl: fetch });
    expect(r1.code).toBe(0);
    const j = JSON.parse(r1.out);
    expect(j).toMatchObject({ status: "pending", user_code: "BCDF-GHJK", expires_in: 600, mode: "signup", next_step: "stacklens login --complete" });
    expect(j.device_code).toBeUndefined();
    expect(r1.out + r1.err).not.toContain("dc_secret");
    expect(j.verification_uri_complete).toBe("http://x/cli?code=BCDF-GHJK#email=ana%2Bx%40acme.com");
    // the email never reaches the server
    expect(JSON.stringify(seen)).not.toMatch(/acme\.com/);
    expect(readConfig(env).profiles.default).toBeUndefined();
    const pending = pendingPath(env);
    expect(statSync(pending).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(pending, "utf8"))).toMatchObject({ device_code: "dc_secret", user_code: "BCDF-GHJK", mode: "signup", expires_at: expect.any(String) });
    const r2 = await run(["login", "--complete", "--timeout", "30"], { env, term: pipeTerm(), fetchImpl: fetch });
    expect(r2.code).toBe(0);
    expect(r2.err).not.toMatch(/command line/);
    expect(JSON.parse(r2.out)).toMatchObject({ logged_in: true, team: { name: "Acme" }, key_name: "CLI · box", key: expect.stringMatching(/…/) });
    expect(r2.out).not.toMatch(/sl_grantedgrantedgranted/);
    expect(readConfig(env).profiles.default).toMatchObject({ api_key: grant.api_key, key_name: "CLI · box" });
    expect(existsSync(pending)).toBe(false);
  }, 20_000);
  it("`--complete -` reads the device_code from stdin; a code on argv still works but warns", async () => {
    const base = await fakeServer([{ status: 200, body: grant }]);
    const env = tmpEnv({ STACKLENS_API_URL: base });
    const r1 = await run(["login", "--complete", "-"], { env, term: pipeTerm(), fetchImpl: fetch, stdin: "dc_secret\n" });
    expect(r1.code).toBe(0);
    expect(r1.err).toBe("");
    const env2 = tmpEnv({ STACKLENS_API_URL: base });
    const r2 = await run(["login", "--complete", "dc_secret"], { env: env2, term: pipeTerm(), fetchImpl: fetch });
    expect(r2.code).toBe(0);
    expect(r2.err).toMatch(/device code is on the command line/);
  });
  it("`--complete` with nothing pending: exit 3 and how to start", async () => {
    const r = await run(["login", "--complete"], { term: pipeTerm() });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "no_pending_login", next_step: expect.stringContaining("stacklens login --json") });
  });
  it("a denied or expired sign-in deletes the pending file", async () => {
    for (const error of ["access_denied", "expired_token"]) {
      const base = await fakeServer([{ status: 400, body: { error } }]);
      const env = tmpEnv({ STACKLENS_API_URL: base });
      await run(["login"], { env, term: pipeTerm(), fetchImpl: fetch });
      expect(existsSync(pendingPath(env))).toBe(true);
      const r = await run(["login", "--complete"], { env, term: pipeTerm(), fetchImpl: fetch });
      expect(r.code).toBe(error === "access_denied" ? 4 : 3);
      expect(existsSync(pendingPath(env)), error).toBe(false);
      await stop(server!);
      server = undefined;
    }
  });
  it("a sign-up that expires or is denied says to sign up again, not to log in", async () => {
    const env = tmpEnv();
    writePending({ device_code: "dc_old", user_code: "X", mode: "signup", api_url: "http://x", expires_at: new Date(Date.now() - 1000).toISOString() }, env);
    const r = await run(["login", "--complete"], { env, term: pipeTerm() });
    expect(JSON.parse(r.out).error).toMatchObject({ code: "expired_token", next_step: "Start a new one: stacklens signup --json" });
    for (const error of ["expired_token", "access_denied"]) {
      const base = await fakeServer([{ status: 400, body: { error } }]);
      const env2 = tmpEnv({ STACKLENS_API_URL: base });
      await run(["signup"], { env: env2, term: pipeTerm(), fetchImpl: fetch });
      const r2 = await run(["login", "--complete"], { env: env2, term: pipeTerm(), fetchImpl: fetch });
      const hint = JSON.parse(r2.out).error.next_step as string;
      expect(hint, error).toContain("stacklens signup");
      expect(hint, error).not.toContain("stacklens login");
      await stop(server!);
      server = undefined;
    }
  });
  it("a login keeps pointing at login", async () => {
    const base = await fakeServer([{ status: 400, body: { error: "expired_token" } }]);
    const code = await requestDeviceCode(base, "login");
    await expect(pollForGrant(base, code, { sleep: async () => {} })).rejects.toMatchObject({ hint: expect.stringContaining("stacklens login --json") });
  });
  it("a pending file past its expiry is not used", async () => {
    const env = tmpEnv();
    writePending({ device_code: "dc_old", user_code: "X", mode: "login", api_url: "http://x", expires_at: new Date(Date.now() - 1000).toISOString() }, env);
    const r = await run(["login", "--complete"], { env, term: pipeTerm() });
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out).error.code).toBe("expired_token");
    expect(existsSync(pendingPath(env))).toBe(false);
  });
  it("--complete fills expires_at from one diagnose call when the grant lacks it", async () => {
    const base = await fakeServer([{ status: 200, body: grant }]);
    const env = tmpEnv({ STACKLENS_API_URL: base });
    const mcp = (async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/api/mcp")) return fetch(url, init);
      const body = JSON.parse(String(init!.body));
      const payload = body.params.arguments.what === "keys" ? { data: [{ is_current: true, expires_at: "2027-03-09T00:00:00Z" }] } : { data: { team: "Acme" } };
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
    }) as typeof fetch;
    const r = await run(["login", "--complete", "dc_secret"], { env, term: pipeTerm(), fetchImpl: mcp });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ expires_at: "2027-03-09T00:00:00Z", team: { id: "t1", name: "Acme" } });
    expect(readConfig(env).profiles.default!.expires_at).toBe("2027-03-09T00:00:00Z");
  });
  it("a malformed --email is refused before any request", async () => {
    const r = await run(["login", "--email", "not-an-email"], { term: pipeTerm() });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).error.code).toBe("usage_error");
  });
  it("503 temporarily_unavailable keeps polling", async () => {
    const base = await fakeServer([{ status: 503, body: { error: "temporarily_unavailable" } }, { status: 200, body: grant }]);
    const code = await requestDeviceCode(base, "login");
    const g = await pollForGrant(base, code, { sleep: async () => {} });
    expect(g.api_key).toBe(grant.api_key);
  });
});
