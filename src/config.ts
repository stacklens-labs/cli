/**
 * Credentials and settings: ~/.config/stacklens/config.json, file 0600, directory 0700.
 * Env wins over the file: STACKLENS_API_KEY, STACKLENS_API_URL, STACKLENS_PROFILE.
 * STACKLENS_CONFIG_DIR moves the directory (tests, CI, several identities on one machine).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_API_URL = "https://app.stacklens.ai";

export interface Profile {
  api_url?: string;
  api_key?: string;
  key_id?: string;
  key_name?: string;
  expires_at?: string;
  team?: { id: string; name: string };
  user_email?: string;
  scopes?: string[];
  created_at?: string;
}

export interface ConfigFile {
  current_profile?: string;
  profiles: Record<string, Profile>;
  /** Last update check, ISO; see update-check.ts. */
  update_checked_at?: string;
  latest_version?: string;
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STACKLENS_CONFIG_DIR) return env.STACKLENS_CONFIG_DIR;
  if (process.platform === "win32" && env.APPDATA) return join(env.APPDATA, "stacklens");
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "stacklens");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.json");
}

export function cacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STACKLENS_CACHE_DIR) return env.STACKLENS_CACHE_DIR;
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "stacklens", "cache");
  return join(env.XDG_CACHE_HOME || join(homedir(), ".cache"), "stacklens");
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): ConfigFile {
  const p = configPath(env);
  if (!existsSync(p)) return { profiles: {} };
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<ConfigFile>;
    return { ...raw, profiles: raw.profiles ?? {} };
  } catch {
    return { profiles: {} };
  }
}

/** Atomic write: temp file created 0600, then rename. The directory is forced to 0700. */
export function writeConfig(cfg: ConfigFile, env: NodeJS.ProcessEnv = process.env): void {
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const p = configPath(env);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}

// ─── a sign-in in progress (machine mode) ────────────────────────────────────────────────────

/**
 * The device_code is a bearer secret until it expires (≤ 15 min): whoever polls with it first gets
 * the key. So machine-mode `login` never prints it; it lives here (0600, atomic) until
 * `login --complete` succeeds, is denied, or expires. A new `login` overwrites it.
 */
export interface PendingLogin {
  device_code: string;
  user_code: string;
  mode: "login" | "signup";
  api_url: string;
  expires_at: string;
  interval?: number;
}

export function pendingPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "pending-login.json");
}

export function writePending(p: PendingLogin, env: NodeJS.ProcessEnv = process.env): void {
  const dir = configDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const path = pendingPath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(p) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function readPending(env: NodeJS.ProcessEnv = process.env): PendingLogin | null {
  const path = pendingPath(env);
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, "utf8")) as PendingLogin;
    return typeof p.device_code === "string" && p.device_code ? p : null;
  } catch {
    return null;
  }
}

export function deletePending(env: NodeJS.ProcessEnv = process.env): void {
  try {
    rmSync(pendingPath(env), { force: true });
  } catch {
    /* nothing to delete */
  }
}

export interface PermIssue {
  path: string;
  mode: string;
  want: string;
}

/** Group/other-readable credentials are reported by `doctor` and fixed on next write. */
export function permissionIssues(env: NodeJS.ProcessEnv = process.env): PermIssue[] {
  if (process.platform === "win32") return [];
  const out: PermIssue[] = [];
  const check = (path: string, want: number) => {
    if (!existsSync(path)) return;
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) out.push({ path, mode: mode.toString(8), want: want.toString(8) });
  };
  check(configDir(env), 0o700);
  check(configPath(env), 0o600);
  check(pendingPath(env), 0o600);
  return out;
}

export function profileName(flag: string | undefined, cfg: ConfigFile, env: NodeJS.ProcessEnv = process.env): string {
  return flag || env.STACKLENS_PROFILE || cfg.current_profile || "default";
}

export interface ResolvedAuth {
  apiUrl: string;
  apiKey?: string;
  /** Where the key came from — shown by `auth status` / `doctor`. */
  keySource: "env" | "profile" | "none";
  profile: string;
  stored: Profile;
}

export function resolveAuth(profileFlag: string | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedAuth {
  const cfg = readConfig(env);
  const profile = profileName(profileFlag, cfg, env);
  const stored = cfg.profiles[profile] ?? {};
  const apiUrl = (env.STACKLENS_API_URL || stored.api_url || DEFAULT_API_URL).replace(/\/+$/, "");
  if (env.STACKLENS_API_KEY) return { apiUrl, apiKey: env.STACKLENS_API_KEY.trim(), keySource: "env", profile, stored };
  if (stored.api_key) return { apiUrl, apiKey: stored.api_key, keySource: "profile", profile, stored };
  return { apiUrl, keySource: "none", profile, stored };
}

export function saveProfile(name: string, p: Profile, env: NodeJS.ProcessEnv = process.env): void {
  const cfg = readConfig(env);
  cfg.profiles[name] = p;
  if (!cfg.current_profile) cfg.current_profile = name;
  writeConfig(cfg, env);
}

export function deleteProfile(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const cfg = readConfig(env);
  if (!cfg.profiles[name]) return false;
  delete cfg.profiles[name];
  writeConfig(cfg, env);
  return true;
}

/** Names the place a refused key came from, so the person knows which one to fix. */
export function keySourceLabel(a: Pick<ResolvedAuth, "keySource" | "profile">, env: NodeJS.ProcessEnv = process.env): string {
  if (a.keySource === "env") return "STACKLENS_API_KEY (environment)";
  if (a.keySource === "profile") return `profile "${a.profile}" in ${configPath(env)}`;
  return "nowhere (not logged in)";
}

/** `sl_live_abcd…wxyz` — never print a whole key. */
export function maskKey(key: string): string {
  if (key.length <= 12) return key.slice(0, 3) + "…";
  return `${key.slice(0, 8)}…${key.slice(-4)}`;
}
