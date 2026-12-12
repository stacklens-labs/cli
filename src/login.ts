/**
 * Sign-in, for agents first (owner, 09.12).
 *
 *   person at a terminal   stacklens login            → code + link, waits, saves
 *   agent / no terminal    stacklens login --json     → prints {verification_uri_complete, user_code,
 *                                                         device_code, next_step} and exits 0
 *                          stacklens login --complete <device_code>   → waits (≤ --timeout), saves
 *   CI                     echo "$KEY" | stacklens login --with-key   → checked live, then saved
 *
 * `--email` never reaches the server: it rides in the link's #fragment so the page can pre-fill it.
 * A key is saved only after a real call accepted it; a refused key names where it came from.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { exitOnCtrlC, expectStaleEnter, interrupted, keepTypedAhead, markStdinBroken } from "./prompt.js";
import { pollForGrant, requestDeviceCode, revokeOwnKey, type DeviceCode, type DeviceGrant, type RevokeOutcome } from "./auth.js";
import {
  configPath, deletePending, deleteProfile, keySourceLabel, maskKey, readConfig, readPending, saveProfile, writeConfig, writePending, type ResolvedAuth,
} from "./config.js";
import type { Ctx } from "./context.js";
import { printsJson } from "./context.js";
import { renderRecord } from "./output.js";
import { CliError, EXIT, refusedKey, usageError } from "./errors.js";
import { callTool } from "./mcp.js";
import { besideText, pingEnabled, render, spinner } from "./ping.js";
import { emit } from "./run.js";
import { shape } from "./output.js";
import { didYouMean, parseFlags, GLOBAL_FLAGS } from "./args.js";
import { c } from "./term.js";

export const KEY_RE = /^(sl_(test_)?[A-Za-z0-9]{16}[A-Za-z0-9_-]*|sk_(live|test)_[A-Za-z0-9_-]{16,})$/;

/** A key-shaped word in argv: it is now in shell history and `ps`. */
export function keyInArgv(argv: string[]): boolean {
  return argv.some((a) => KEY_RE.test(a.replace(/^--?[\w-]+=/, "")) || /^(sk_live_|sl_test_)/.test(a.replace(/^--?[\w-]+=/, "")));
}

export function validEmail(s: string): boolean {
  return s.length <= 254 && /^[^\s@"'<>()]+@[^\s@"'<>()]+\.[A-Za-z]{2,}$/.test(s);
}

/** The link with the email in its fragment (never sent to a server by the browser). */
export function linkWithEmail(link: string, email?: string): string {
  return email ? `${link}#email=${encodeURIComponent(email)}` : link;
}

/**
 * The app's API keys screen: /workspace/api/keys.
 * Signed out, the app keeps the destination through login (`/en/login?open=api%3Akeys`, checked
 * 09.12 on prod), which `/en/home` would lose.
 */
export function revokeUrl(apiUrl: string): string {
  return `${apiUrl}/en/workspace/api/keys`;
}

export function printJson(ctx: Ctx, obj: unknown): void {
  ctx.out(JSON.stringify(obj, null, 2));
}

// ─── key validation ────────────────────────────────────────────────────────────────────────────

export interface KeyFacts {
  team: { id: string; name: string };
  scopes?: string[];
  key_name?: string;
  expires_at?: string;
}

/** Ask the server about the key BEFORE trusting it. A refusal names where the key came from. */
export async function validateKey(ctx: Ctx, apiUrl: string, key: string, source: string): Promise<KeyFacts> {
  const o = { url: `${apiUrl}/api/mcp`, apiKey: key, fetchImpl: ctx.fetchImpl, debug: ctx.debug };
  let body: Record<string, unknown>;
  try {
    body = (await callTool(o, "stacklens_diagnose_access", { what: "account" })).payload as Record<string, unknown>;
  } catch (e) {
    throw refusedKey(e, source);
  }
  const data = (body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body) as Record<string, unknown>;
  const team = (data.team ?? body.team) as { id?: string; name?: string } | string | undefined;
  const facts: KeyFacts = {
    team: typeof team === "object" && team ? { id: String(team.id ?? ""), name: String(team.name ?? "") } : { id: "", name: String(team ?? "") },
  };
  // The account answer nests them under `key` (TASK-4067); the flat names are older servers.
  const scopes = ((data.key as { scopes?: unknown } | undefined)?.scopes ?? data.scopes ?? data.key_scopes) as unknown;
  if (Array.isArray(scopes)) facts.scopes = scopes.map(String);
  try {
    const keys = (await callTool(o, "stacklens_diagnose_access", { what: "keys" })).payload as { data?: Array<Record<string, unknown>> };
    const mine = keys.data?.find((k) => k.is_current === true);
    if (mine) {
      if (typeof mine.name === "string") facts.key_name = mine.name;
      if (typeof mine.expires_at === "string") facts.expires_at = mine.expires_at;
      if (Array.isArray(mine.scopes)) facts.scopes = mine.scopes.map(String);
    }
  } catch {
    /* listing keys may need a scope this key lacks; the account answer was enough */
  }
  return facts;
}

export function sourceOf(a: ResolvedAuth, env: NodeJS.ProcessEnv): string {
  return keySourceLabel(a, env);
}

export function deviceLink(code: DeviceCode, mode: "login" | "signup", email?: string): string {
  const base = code.verification_uri_complete ?? `${code.verification_uri}?code=${encodeURIComponent(code.user_code)}${mode === "signup" ? "&mode=signup" : ""}`;
  return linkWithEmail(base, email);
}

/** What an agent gets instead of a waiting terminal. Field names are a stable contract. */
export function pendingLogin(code: DeviceCode, mode: "login" | "signup", link: string): Record<string, unknown> {
  return {
    status: "pending",
    verification_uri: code.verification_uri,
    verification_uri_complete: link,
    user_code: code.user_code,
    expires_in: code.expires_in,
    interval: code.interval,
    mode,
    // No device_code here: it is a bearer secret until it expires, kept in pending-login.json (0600).
    next_step: "stacklens login --complete",
    instructions: "Show the person the link and the code. They open it on any device and approve; then run next_step, which waits and saves the key.",
  };
}

/** Keep the device flow for `login --complete` (never on stdout, never on argv). */
function rememberPending(ctx: Ctx, apiUrl: string, code: DeviceCode, mode: "login" | "signup"): void {
  writePending(
    { device_code: code.device_code, user_code: code.user_code, mode, api_url: apiUrl, interval: code.interval, expires_at: new Date(Date.now() + code.expires_in * 1000).toISOString() },
    ctx.env,
  );
}

/** Start a sign-in without waiting (used by `init` in machine mode). */
export async function startPendingLogin(ctx: Ctx, mode: "login" | "signup", email?: string): Promise<Record<string, unknown>> {
  const a = ctx.auth();
  const code = await requestDeviceCode(a.apiUrl, mode, { fetchImpl: ctx.fetchImpl });
  rememberPending(ctx, a.apiUrl, code, mode);
  return pendingLogin(code, mode, deviceLink(code, mode, email));
}

// ─── login / signup ────────────────────────────────────────────────────────────────────────────

const LOGIN_SPECS = [
  ...GLOBAL_FLAGS,
  { name: "with-key", kind: "bool" as const },
  { name: "no-browser", kind: "bool" as const },
  { name: "email", kind: "value" as const },
  // bool: `--complete` reads the pending file, `--complete -` stdin, `--complete <code>` argv (warns)
  { name: "complete", kind: "bool" as const },
  { name: "timeout", kind: "value" as const },
];

function canOpenBrowser(env: NodeJS.ProcessEnv): boolean {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.BROWSER);
}

function openBrowser(url: string, env: NodeJS.ProcessEnv): void {
  const cmd = env.BROWSER ?? (process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open");
  const args = process.platform === "win32" && !env.BROWSER ? ["/c", "start", '""', url.replace(/&/g, "^&")] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the URL is on screen anyway */
  }
}

async function readSecret(ctx: Ctx): Promise<string> {
  if (!process.stdin.isTTY || !ctx.interactive) {
    if (process.stdin.isTTY) throw usageError("--with-key reads the key from stdin.", "echo \"$KEY\" | stacklens login --with-key");
    return (await ctx.readStdin()).trim();
  }
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    process.stderr.write("Paste your API key (input hidden): ");
    out._writeToOutput = () => {};
    rl.question("", (a) => {
      rl.close();
      process.stderr.write("\n");
      resolve(a.trim());
    });
  });
}

export interface LoginResult {
  logged_in: true;
  profile: string;
  user: string | null;
  team: { id: string; name: string } | null;
  scopes: string[] | null;
  key: string;
  key_name: string | null;
  expires_at?: string | null;
  config_path: string;
}

/** One `diagnose_access keys` call for the new key's expiry, when the grant did not carry it. Best effort. */
async function withExpiry(ctx: Ctx, apiUrl: string, grant: DeviceGrant): Promise<DeviceGrant> {
  if (grant.expires_at) return grant;
  try {
    const r = (await callTool({ url: `${apiUrl}/api/mcp`, apiKey: grant.api_key, fetchImpl: ctx.fetchImpl, debug: ctx.debug, timeoutMs: 10_000 }, "stacklens_diagnose_access", { what: "keys" })).payload as {
      data?: Array<Record<string, unknown>>;
    };
    const mine = r.data?.find((k) => k.is_current === true);
    return typeof mine?.expires_at === "string" ? { ...grant, expires_at: mine.expires_at } : grant;
  } catch {
    return grant; // a login never fails over its expiry date
  }
}

function saveGrant(ctx: Ctx, a: ResolvedAuth, grant: DeviceGrant): LoginResult {
  saveProfile(
    a.profile,
    {
      api_url: a.apiUrl, api_key: grant.api_key, key_id: grant.key_id, key_name: grant.key_name, expires_at: grant.expires_at, team: grant.team,
      user_email: grant.user.email, scopes: grant.scopes, created_at: new Date().toISOString(),
    },
    ctx.env,
  );
  return {
    logged_in: true, profile: a.profile, user: grant.user.email || null, team: grant.team, scopes: grant.scopes,
    key: maskKey(grant.api_key), key_name: grant.key_name ?? null, expires_at: grant.expires_at ?? null, config_path: configPath(ctx.env),
  };
}

function finished(ctx: Ctx, mode: "login" | "signup", r: LoginResult): number {
  if (ctx.machine) {
    printJson(ctx, r);
    return EXIT.ok;
  }
  const t = ctx.term;
  const done = [
    c.green(t, mode === "signup" ? "Welcome to Stacklens!" : "You're in."),
    `${r.user ?? ""}${r.team?.name ? ` · team ${r.team.name}` : ""}`,
    c.dim(t, `Key ${r.key} · permissions: ${(r.scopes ?? []).join(", ") || "read"}`),
    ...(suggestFirstQuery ? ["", `Try: ${c.cyan(t, "stacklens search hubspot")}`] : []),
  ];
  ctx.err(pingEnabled(t) ? besideText(render(t, "excited"), done).join("\n") : done.join("\n"));
  return EXIT.ok;
}

/**
 * `login --complete [ - | <device_code> ]`: wait for the person's approval and save the key.
 * The code comes from the pending file (normal), stdin (`-`), or argv (works, warns).
 */
async function complete(ctx: Ctx, mode: "login" | "signup", given: string | undefined, timeoutFlag: unknown): Promise<number> {
  const pending = readPending(ctx.env);
  let deviceCode: string;
  if (given === "-") deviceCode = (await ctx.readStdin()).trim();
  else if (given) {
    deviceCode = given;
    ctx.err(c.yellow(ctx.term, "Warning: the device code is on the command line, where shell history and `ps` keep it. `stacklens login --complete` reads the pending sign-in itself; or pass the code on stdin with `--complete -`."));
  } else {
    if (!pending) {
      throw new CliError("No sign-in is waiting to be completed.", EXIT.auth, "Start one: stacklens login --json", undefined, undefined, "no_pending_login");
    }
    deviceCode = pending.device_code;
  }
  if (!deviceCode) throw usageError("--complete - read nothing from stdin.");
  const fromPending = Boolean(pending && pending.device_code === deviceCode);
  // `signup --json` then `login --complete`: starting over must sign up again, not sign in.
  const started = fromPending && pending!.mode === "signup" ? "signup" : mode;
  const remaining = fromPending ? Math.floor((Date.parse(pending!.expires_at) - Date.now()) / 1000) : Infinity;
  if (remaining <= 0) {
    deletePending(ctx.env);
    throw new CliError("The sign-in expired before it was approved.", EXIT.auth, `Start a new one: stacklens ${started} --json`, undefined, undefined, "expired_token");
  }
  const asked = timeoutFlag === undefined ? 900 : Number(timeoutFlag);
  if (!Number.isFinite(asked) || asked <= 0) throw usageError("--timeout takes seconds, e.g. --timeout 900.");
  const apiUrl = fromPending ? pending!.api_url : ctx.auth().apiUrl;
  const code: DeviceCode = { device_code: deviceCode, user_code: "", verification_uri: "", expires_in: Math.min(asked, remaining), interval: pending?.interval ?? 5 };
  const s = spinner(ctx.term, "Waiting for approval in the browser…");
  let grant: DeviceGrant;
  try {
    grant = await pollForGrant(apiUrl, code, { fetchImpl: ctx.fetchImpl, immediate: true, command: started, onPoll: (st, i) => ctx.debug(`${st} → next poll in ${i}s`) });
  } catch (e) {
    // Denied or expired is final for this code; a timeout of OUR wait is not (the code may still live).
    if (fromPending && e instanceof CliError && (e.cliCode === "access_denied" || e.cliCode === "expired_token")) deletePending(ctx.env);
    throw e;
  } finally {
    s.stop();
  }
  if (fromPending) deletePending(ctx.env);
  const a = { ...ctx.auth(), apiUrl };
  return finished(ctx, mode === "login" && fromPending ? pending!.mode : mode, saveGrant(ctx, a, await withExpiry(ctx, apiUrl, grant)));
}

/** `init` runs the first query itself right after sign-in: the "Try:" line would announce the very next step (Mac QA 0.1.7). */
let suggestFirstQuery = true;

export async function login(ctx: Ctx, mode: "login" | "signup", rest: string[], opts: { fromInit?: boolean } = {}): Promise<number> {
  suggestFirstQuery = !opts.fromInit;
  try {
    return await loginFlow(ctx, mode, rest);
  } finally {
    suggestFirstQuery = true;
  }
}

async function loginFlow(ctx: Ctx, mode: "login" | "signup", rest: string[]): Promise<number> {
  const p = parseFlags(rest, LOGIN_SPECS);
  const a = ctx.auth();
  const email = typeof p.flags.email === "string" ? p.flags.email.trim() : undefined;
  if (email !== undefined && !validEmail(email)) throw usageError(`"${email}" is not an email address.`, "Example: --email ann@acme.com");
  if (ctx.env.STACKLENS_API_KEY) ctx.err(c.yellow(ctx.term, "Note: STACKLENS_API_KEY is set and wins over a saved login."));

  // ── finish a machine-mode sign-in ──
  if (p.flags.complete === true) return complete(ctx, mode, p.positionals[0], p.flags.timeout);

  // ── an existing key from stdin ──
  if (p.flags["with-key"]) {
    const key = await readSecret(ctx);
    if (!KEY_RE.test(key)) throw usageError("That does not look like a Stacklens API key (sl_… or sk_live_…).");
    const facts = await validateKey(ctx, a.apiUrl, key, "--with-key (stdin)");
    saveProfile(a.profile, { api_url: a.apiUrl, api_key: key, team: facts.team, scopes: facts.scopes, key_name: facts.key_name, created_at: new Date().toISOString() }, ctx.env);
    const r: LoginResult = {
      logged_in: true, profile: a.profile, user: null, team: facts.team, scopes: facts.scopes ?? null,
      key: maskKey(key), key_name: facts.key_name ?? null, config_path: configPath(ctx.env),
    };
    if (printsJson(ctx)) printJson(ctx, r);
    else ctx.err(c.green(ctx.term, `Logged in${facts.team.name ? ` to ${facts.team.name}` : ""} with ${r.key} (profile ${a.profile}).`));
    return EXIT.ok;
  }

  // ── device flow ──
  const code = await requestDeviceCode(a.apiUrl, mode, { fetchImpl: ctx.fetchImpl });
  const link = deviceLink(code, mode, email);

  if (!ctx.interactive) {
    // An agent cannot open a browser for the person; it shows them the link and comes back.
    rememberPending(ctx, a.apiUrl, code, mode);
    printJson(ctx, pendingLogin(code, mode, link));
    return EXIT.ok;
  }

  // The terminal flow keeps its device_code in memory and never writes the pending file; one left by an
  // earlier unfinished `login --json` would only confuse a later `--complete`, so it goes now. Not at the
  // end: by then the file may belong to an agent that ran `login --json` meanwhile.
  deletePending(ctx.env);
  const t = ctx.term;
  // As typed on the page, so it copies in one piece (Mac QA 0.1.7: "A B C D - E F G H" did not).
  const big = code.user_code;
  const lines = [
    mode === "signup" ? c.bold(t, "Create your Stacklens account") : c.bold(t, "Sign in to Stacklens"),
    "",
    `Your code:  ${c.bold(t, c.brand(t, big))}`,
    "",
    `Open:  ${c.cyan(t, link)}`,
    c.dim(t, "The link works on any device: your phone is fine."),
  ];
  ctx.err(pingEnabled(t) ? besideText(render(t, "exploring"), lines).join("\n") : lines.join("\n"));
  ctx.err("");
  const browserOk = canOpenBrowser(ctx.env) && p.flags["no-browser"] !== true;
  let rl: ReturnType<typeof createInterface> | undefined;
  let offCtrlC: (() => void) | undefined;
  let entered = false;
  if (browserOk) {
    rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.on("SIGINT", interrupted);
    // Lines typed after the Enter, while the sign-in still waits, belong to the next question (init's "[Y/n]"): this
    // reader stays open until polling ends and used to swallow them (Mac QA 0.1.12, F2: "⏎n⏎" connected the agents).
    rl.on("line", keepTypedAhead);
    offCtrlC = exitOnCtrlC();
    // The interface stays open after Enter: closing it let a Ctrl+C typed right after Enter fall between readline
    // and the process (Mac QA 0.1.7: the process hung, or later ended with 0 instead of 130). It closes when polling ends.
    rl.question(c.dim(t, "Press Enter to open the browser… "), () => {
      entered = true;
      openBrowser(link, ctx.env);
      ctx.err(c.dim(t, "Waiting for approval (Ctrl+C to cancel)…"));
    });
  } else ctx.err(c.dim(t, "Waiting for approval (Ctrl+C to cancel)…"));
  // Ctrl+C reaches the process as a signal whenever no readline holds the terminal (no browser, a dead stdin).
  process.on("SIGINT", interrupted);
  // The terminal may refuse to be read (TASK-4058: Bun on macOS cannot watch /dev/tty with kqueue, emitted an 'error'
  // nobody listened to, and the sign-in died on screen). Then the Enter shortcut is gone; the link on screen still works.
  const stdinFailed = () => {
    if (!rl) return;
    markStdinBroken(); // later questions (init's) must not read the dead stream again
    rl.close();
    rl = undefined;
    offCtrlC?.();
    ctx.err("");
    // The Enter the person is about to press would never arrive here (Mac QA 0.1.9: it waited in the terminal and
    // answered init's next question instead), so the browser opens without it.
    if (!entered) {
      entered = true;
      openBrowser(link, ctx.env);
      ctx.err(c.dim(t, "Opening the browser: this terminal cannot pass the Enter key here."));
    }
    ctx.err(c.dim(t, "Waiting for approval (Ctrl+C to cancel)…"));
  };
  // Bun emits the read error on the readline interface itself ("EINVAL: invalid argument, kqueue"), Node on stdin.
  if (rl) {
    rl.on("error", stdinFailed);
    process.stdin.on("error", stdinFailed);
  }
  const s = browserOk ? { update() {}, stop(f?: string) { if (f) ctx.err(f); } } : spinner(t, "Waiting for you to approve in the browser…");
  let grant: DeviceGrant;
  try {
    let told = false;
    grant = await pollForGrant(a.apiUrl, code, {
      fetchImpl: ctx.fetchImpl,
      command: mode,
      human: !ctx.machine,
      onPoll: (st, i) => {
        ctx.debug(`${st} → next poll in ${i}s`);
        // Said once: the wait is the server's, not a hang. Approving in the browser meanwhile still works.
        if (st === "rate_limited" && !told && !ctx.machine) {
          told = true;
          // "Press Enter to open the browser… " has no line end yet: the notice starts its own line (Mac QA 0.1.11, 4f.4).
          if (rl && !entered) process.stderr.write("\n");
          ctx.err(c.dim(t, `The server asks to slow down. Checking again in ${i} s; approving in the browser still works.`));
        }
      },
    });
  } finally {
    process.off("SIGINT", interrupted);
    process.stdin.off("error", stdinFailed);
    offCtrlC?.();
    // Approved while "Press Enter…" still waits: end that line, or "You're in." is glued to it (QA 10.12).
    if (rl) {
      rl.close();
      if (!entered) {
        process.stderr.write("\n");
        expectStaleEnter();
      }
    }
    s.stop();
  }
  return finished(ctx, mode, saveGrant(ctx, a, await withExpiry(ctx, a.apiUrl, grant)));
}

// ─── logout / whoami / auth ──────────────────────────────────────────────────────────────────

export async function logout(ctx: Ctx, rest: string[]): Promise<number> {
  parseFlags(rest, GLOBAL_FLAGS);
  const a = ctx.auth();
  // The key this login saved ends on the server first (TASK-4068; Mac QA 0.1.7: "logout" left it working wherever a
  // copy sat). A key from STACKLENS_API_KEY or --api-key is not ours to end: only the profile's own key is revoked.
  const saved = typeof a.stored.api_key === "string" && a.stored.api_key ? a.stored.api_key : null;
  let revoke: { outcome: RevokeOutcome | "not_saved"; detail?: string } = { outcome: "not_saved" };
  if (saved) revoke = await revokeOwnKey(a.apiUrl, saved, ctx.fetchImpl);
  const ended = revoke.outcome === "revoked" || revoke.outcome === "gone";
  const had = deleteProfile(a.profile, ctx.env);
  const cfg = readConfig(ctx.env);
  if (cfg.current_profile === a.profile) {
    delete cfg.current_profile;
    writeConfig(cfg, ctx.env);
  }
  const named = a.stored.key_name ? ` and revoke "${a.stored.key_name}"` : "";
  const why: Record<string, string> = {
    default_key: "It is your team's default key, which is regenerated in the app, not revoked.",
    unsupported: "This server cannot revoke a key from the terminal yet.",
    // "Could not be reached (the server answered 501)" said two opposite things (Mac QA 0.1.12, С6).
    unreachable: /^the server answered (\d+)/.test(revoke.detail ?? "")
      ? `The server did not revoke the key (it answered ${/(\d+)/.exec(revoke.detail!)![1]}), so the key may still work.`
      : `The server could not be reached${revoke.detail ? ` (${revoke.detail})` : ""}, so the key may still work.`,
  };
  const r = {
    logged_out: had,
    profile: a.profile,
    key_id: a.stored.key_id ?? null,
    key_revoked: ended,
    revoke: revoke.outcome,
    revoke_url: revokeUrl(a.apiUrl),
    next_step: ended || !saved ? null : `${why[revoke.outcome] ?? ""} To revoke it, open ${revokeUrl(a.apiUrl)}${named}.`.trim(),
    env_key_still_set: Boolean(ctx.env.STACKLENS_API_KEY),
  };
  // The key may still work when the server did not answer: a script must not read that as a clean sign-out
  // (Mac QA 0.1.10: "revoke: unreachable", exit 0). The machine copy is gone either way.
  const code = revoke.outcome === "unreachable" ? EXIT.network : EXIT.ok;
  if (printsJson(ctx)) {
    printJson(ctx, r);
    return code;
  }
  // `-o table` named in a pipe: the record as a table on stdout (Mac QA 0.1.8: it printed JSON).
  if (ctx.g.output === "table") ctx.out(renderRecord(r as Record<string, unknown>, ctx.term));
  if (!had) ctx.err(`No saved login in profile ${a.profile}.`);
  else if (ended) ctx.err(`Signed out. The key is revoked and removed from this machine (profile ${a.profile}).`);
  else ctx.err(`Removed the key from this machine (profile ${a.profile}).`);
  if (r.next_step) ctx.err(c.dim(ctx.term, r.next_step));
  if (r.env_key_still_set) ctx.err(c.yellow(ctx.term, "STACKLENS_API_KEY is still set in your environment."));
  return code;
}

export async function whoami(ctx: Ctx): Promise<number> {
  const a = ctx.auth();
  if (!a.apiKey) throw new CliError("Not logged in.", EXIT.auth, "Run `stacklens login` (agents: `stacklens login --json`).", undefined, undefined, "not_authenticated");
  let payload: unknown;
  try {
    payload = (await callTool({ url: `${a.apiUrl}/api/mcp`, apiKey: a.apiKey, fetchImpl: ctx.fetchImpl, debug: ctx.debug }, "stacklens_diagnose_access", { what: "account" })).payload;
  } catch (e) {
    throw refusedKey(e, sourceOf(a, ctx.env));
  }
  const sh = shape(payload);
  const body = sh.body as Record<string, unknown>;
  sh.body = { user: a.stored.user_email ?? null, profile: a.profile, key: maskKey(a.apiKey), key_source: a.keySource, server: a.apiUrl, ...body };
  sh.rows = null;
  emit(ctx, sh);
  return EXIT.ok;
}

export async function authStatus(ctx: Ctx, rest: string[]): Promise<number> {
  const p = parseFlags(rest, [...GLOBAL_FLAGS, { name: "check", kind: "bool" }]);
  const a = ctx.auth();
  const source = sourceOf(a, ctx.env);
  const status: Record<string, unknown> = {
    logged_in: Boolean(a.apiKey),
    key_source: a.keySource,
    source,
    config_path: configPath(ctx.env),
    profile: a.profile,
    server: a.apiUrl,
    key: a.apiKey ? maskKey(a.apiKey) : null,
    key_name: a.keySource === "profile" ? a.stored.key_name ?? null : null,
    user: a.keySource === "profile" ? a.stored.user_email ?? null : null,
    team: a.keySource === "profile" ? a.stored.team ?? null : null,
    scopes: a.keySource === "profile" ? a.stored.scopes ?? null : null,
    expires_at: a.keySource === "profile" ? a.stored.expires_at ?? null : null,
    profiles: Object.keys(readConfig(ctx.env).profiles),
  };
  if (!a.apiKey) {
    status.next_step = "stacklens login --json";
  } else if (p.flags.check) {
    const facts = await validateKey(ctx, a.apiUrl, a.apiKey, source);
    // The account answer may name the team without its id (or as a bare string): never let it
    // blank the id the grant saved.
    const saved = a.keySource === "profile" ? a.stored.team : undefined;
    const team = { id: facts.team.id || saved?.id || "", name: facts.team.name || saved?.name || "" };
    Object.assign(status, {
      valid: true, team, scopes: facts.scopes ?? status.scopes, key_name: facts.key_name ?? status.key_name,
      ...(facts.expires_at ? { expires_at: facts.expires_at } : {}),
    });
  }
  if (printsJson(ctx)) printJson(ctx, status);
  else {
    const t = ctx.term;
    const team = status.team as { name?: string } | null;
    ctx.out(
      [
        a.apiKey ? `${c.green(t, "●")} Logged in${status.user ? ` as ${status.user}` : ""}${team?.name ? ` · team ${team.name}` : ""}` : `${c.yellow(t, "○")} Not logged in: run ${c.cyan(t, "stacklens login")}`,
        ...(a.apiKey
          ? [
              `  key        ${status.key}${status.key_name ? ` (${status.key_name})` : ""}`,
              `  from       ${source}`,
              `  scopes     ${(status.scopes as string[] | null)?.join(", ") ?? "unknown (add --check)"}`,
              ...(status.expires_at ? [`  expires    ${status.expires_at}`] : []),
              `  server     ${a.apiUrl}`,
              ...(p.flags.check ? [`  check      ${c.green(t, "the server accepts this key")}`] : []),
            ]
          : []),
      ].join("\n"),
    );
  }
  return a.apiKey ? EXIT.ok : EXIT.auth;
}

export function authList(ctx: Ctx): number {
  const cfg = readConfig(ctx.env);
  const current = cfg.current_profile ?? "default";
  const rows = Object.entries(cfg.profiles).map(([name, pr]) => ({
    profile: name,
    current: name === (ctx.g.profile ?? ctx.env.STACKLENS_PROFILE ?? current),
    team: pr.team?.name ?? null,
    user: pr.user_email ?? null,
    key: pr.api_key ? maskKey(pr.api_key) : null,
    key_name: pr.key_name ?? null,
    server: pr.api_url ?? null,
    created_at: pr.created_at ?? null,
  }));
  emit(ctx, { rows, body: { data: rows, total: rows.length }, meta: {} });
  if (ctx.env.STACKLENS_API_KEY && !ctx.machine) ctx.err(c.yellow(ctx.term, "STACKLENS_API_KEY is set: it wins over every saved login."));
  return EXIT.ok;
}

export function authSwitch(ctx: Ctx, name: string | undefined): number {
  const cfg = readConfig(ctx.env);
  const names = Object.keys(cfg.profiles);
  if (!name) throw usageError("Usage: stacklens auth switch <profile>", names.length ? `Saved: ${names.join(", ")}` : "No saved logins yet: run `stacklens login`.");
  if (!cfg.profiles[name]) {
    const guess = didYouMean(name, names);
    throw usageError(`No saved login called "${name}".`, guess ? `Did you mean ${guess}?` : names.length ? `Saved: ${names.join(", ")}` : "Run `stacklens login --profile " + name + "`.");
  }
  cfg.current_profile = name;
  writeConfig(cfg, ctx.env);
  if (printsJson(ctx)) printJson(ctx, { current_profile: name, env_key_wins: Boolean(ctx.env.STACKLENS_API_KEY) });
  else ctx.err(c.green(ctx.term, `Now using profile ${name}${cfg.profiles[name]!.team?.name ? ` (team ${cfg.profiles[name]!.team!.name})` : ""}.`));
  if (ctx.env.STACKLENS_API_KEY && !ctx.machine) ctx.err(c.yellow(ctx.term, "STACKLENS_API_KEY is set and still wins."));
  return EXIT.ok;
}

export function authToken(ctx: Ctx): number {
  const a = ctx.auth();
  if (!a.apiKey) throw new CliError("Not logged in.", EXIT.auth, "Run `stacklens login`.", undefined, undefined, "not_authenticated");
  if (ctx.term.isTTY) ctx.err(c.dim(ctx.term, "This is a secret. Don't paste it into chats or commit it."));
  ctx.out(a.apiKey);
  return EXIT.ok;
}
