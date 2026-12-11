/**
 * Device authorization (RFC 8628), the way `gh auth login` does it: the terminal shows a code and a
 * link, the person approves on ANY device (a phone works — headless servers too), the terminal
 * polls and receives an API key once. Sign-up uses the same flow (`mode: "signup"`), so the
 * captcha and every anti-abuse gate stay on the web page.
 *
 *   POST {base}/api/cli/device/code   {client, hostname, os, mode}
 *        → {device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval}
 *   POST {base}/api/cli/device/token  {device_code}
 *        → 400 {error: authorization_pending | slow_down | expired_token | access_denied}
 *        → 200 {api_key, key_id, team:{id,name}, scopes, user:{email}}
 */
import { netReason } from "./mcp.js";
import { hostname, platform } from "node:os";
import { CliError, EXIT } from "./errors.js";
import { VERSION, userAgent } from "./version.js";
import type { FetchLike } from "./mcp.js";

export interface DeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface DeviceGrant {
  api_key: string;
  key_id: string;
  /** `CLI · <hostname>` — the name the key has in the app's key list. */
  key_name?: string;
  /** Keys approved on /cli expire (90 days). */
  expires_at?: string;
  team: { id: string; name: string };
  scopes: string[];
  user: { email: string };
}

export interface DeviceDeps {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onPoll?: (state: "pending" | "slow_down", nextIntervalSec: number) => void;
  /** Ask once right away (`login --complete`: the person may have approved already). */
  immediate?: boolean;
  /** Which command started this flow: hints to start over name it (`signup` restarts as `signup`). */
  command?: "login" | "signup";
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function post(base: string, path: string, body: unknown, f: FetchLike): Promise<{ status: number; json: Record<string, unknown> | null }> {
  let res: Response;
  try {
    res = await f(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "user-agent": userAgent() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new CliError(`Cannot reach ${new URL(base).host}: ${netReason(e)}`, EXIT.network, "Check your connection, or run `stacklens doctor`.");
  }
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* handled by callers */
  }
  return { status: res.status, json };
}

/**
 * `DELETE /v1/me/keys/current`: the key ends itself on the server (TASK-4068; Mac QA 0.1.7: logout left it alive).
 * Never throws: logout removes the local copy whatever the server says, and reports what happened.
 *   revoked: the server revoked it now · gone: the server no longer accepts it (revoked before, or expired)
 *   default_key: the team's default key, replaced in the app instead · unsupported: a server without the method
 *   unreachable: no answer, the key may still work
 */
export type RevokeOutcome = "revoked" | "gone" | "default_key" | "unsupported" | "unreachable";
export async function revokeOwnKey(base: string, apiKey: string, f: FetchLike): Promise<{ outcome: RevokeOutcome; detail?: string }> {
  let res: Response;
  try {
    res = await f(`${base}/api/v1/me/keys/current`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json", "user-agent": userAgent() },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    return { outcome: "unreachable", detail: netReason(e) };
  }
  let code: unknown;
  try {
    code = ((await res.json()) as { error?: { code?: unknown } })?.error?.code;
  } catch {
    /* a body that is not JSON: judged by the status */
  }
  if (res.ok) return { outcome: "revoked" };
  if (res.status === 401 && (code === "invalid_key" || code === "key_expired")) return { outcome: "gone" };
  if (res.status === 409 && code === "still_in_use") return { outcome: "default_key" };
  if (res.status === 404 || res.status === 405) return { outcome: "unsupported" };
  return { outcome: "unreachable", detail: `the server answered ${res.status}` };
}

/** Sanitised device label the approval page shows ("CLI · <hostname>"). */
export function deviceInfo(): { hostname: string; os: string } {
  const h = hostname().replace(/[^\w.\-]/g, "").slice(0, 64) || "terminal";
  const p = platform();
  const os = p === "darwin" ? "macos" : p === "win32" ? "windows" : p === "linux" ? "linux" : "other";
  return { hostname: h, os };
}

export async function requestDeviceCode(base: string, mode: "login" | "signup", deps: DeviceDeps = {}): Promise<DeviceCode> {
  const f = deps.fetchImpl ?? fetch;
  const { status, json } = await post(base, "/api/cli/device/code", { client: `stacklens-cli/${VERSION}`, ...deviceInfo(), mode }, f);
  if (status === 429) throw new CliError("Too many sign-in attempts from this network.", EXIT.refused, "Wait a few minutes and try again.");
  if (status === 404) {
    throw new CliError(
      "This server does not offer terminal sign-in yet.",
      EXIT.server,
      "Create a key in the app (Workspace › API) and run `stacklens login --with-key`.",
    );
  }
  if (status !== 200 || !json || typeof json.device_code !== "string" || typeof json.user_code !== "string") {
    throw new CliError(`Could not start sign-in (server answered ${status}).`, EXIT.server, "Retry, or run `stacklens doctor`.");
  }
  return {
    device_code: json.device_code,
    user_code: json.user_code,
    verification_uri: String(json.verification_uri ?? `${base}/cli`),
    verification_uri_complete: typeof json.verification_uri_complete === "string" ? json.verification_uri_complete : undefined,
    expires_in: Number(json.expires_in ?? 900),
    interval: Math.max(1, Number(json.interval ?? 5)),
  };
}

/** Poll until approved, denied or expired. `slow_down` adds 5 s to the interval (RFC 8628 §3.5). */
export async function pollForGrant(base: string, code: DeviceCode, deps: DeviceDeps = {}): Promise<DeviceGrant> {
  const f = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? realSleep;
  const now = deps.now ?? Date.now;
  const deadline = now() + code.expires_in * 1000;
  let interval = code.interval;
  let skipSleep = deps.immediate === true;
  const cmd = `stacklens ${deps.command ?? "login"}`;
  for (;;) {
    if (skipSleep) skipSleep = false;
    else await sleep(interval * 1000);
    if (now() > deadline) throw new CliError("No approval in time.", EXIT.auth, `Wait again: stacklens login --complete, or start over: ${cmd} --json`, undefined, undefined, "approval_timeout");
    const { status, json } = await post(base, "/api/cli/device/token", { device_code: code.device_code }, f);
    if (status === 200 && json && typeof json.api_key === "string") {
      return {
        api_key: json.api_key,
        key_id: String(json.key_id ?? ""),
        ...(typeof json.key_name === "string" ? { key_name: json.key_name } : typeof json.name === "string" ? { key_name: json.name } : {}),
        ...(typeof json.expires_at === "string" ? { expires_at: json.expires_at } : {}),
        team: (json.team as DeviceGrant["team"]) ?? { id: "", name: "" },
        scopes: Array.isArray(json.scopes) ? (json.scopes as string[]) : [],
        user: (json.user as DeviceGrant["user"]) ?? { email: "" },
      };
    }
    const err = json && typeof json.error === "string" ? json.error : status === 429 ? "slow_down" : null;
    switch (err) {
      case "authorization_pending":
        deps.onPoll?.("pending", interval);
        continue;
      case "temporarily_unavailable": // 503 from the server: its store blinked, the code is still good
        deps.onPoll?.("pending", interval);
        continue;
      case "slow_down":
        interval += 5;
        deps.onPoll?.("slow_down", interval);
        continue;
      case "expired_token":
        throw new CliError("The code expired (or is unknown) before it was approved.", EXIT.auth, `Run \`${cmd}\` again (agents: \`${cmd} --json\`).`, undefined, undefined, "expired_token");
      case "access_denied":
        throw new CliError("Sign-in was denied in the browser.", EXIT.refused, `Run \`${cmd}\` again if that was a mistake.`, undefined, undefined, "access_denied");
      default:
        if (status >= 500) {
          deps.onPoll?.("pending", interval);
          continue; // transient; the deadline still bounds the loop
        }
        throw new CliError(`Sign-in failed (server answered ${status}${err ? `: ${err}` : ""}).`, EXIT.server, "Run `stacklens login` again.");
    }
  }
}
