/**
 * `stacklens mcp install <agent>`, `stacklens skill install|show`, and agent detection for `init`.
 *
 * Key handling (owner, 09.12): NO config file ever holds the key. Every client references the
 * STACKLENS_API_KEY environment variable in its own syntax (VS Code: a password input kept in its
 * secret store), in the user scope and the project scope alike. The key itself stays in the CLI's
 * 0600 credentials file; `stacklens auth token` prints it for the shell that starts the agent.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { CliError, EXIT, usageError } from "./errors.js";
import SKILL_MD from "../skill/SKILL.md?raw";

export const CLIENTS = ["claude-code", "cursor", "vscode", "windsurf", "codex", "gemini"] as const;
export type Client = (typeof CLIENTS)[number];

/** Older or shorter names people type. */
const CLIENT_ALIASES: Record<string, Client> = { claude: "claude-code", "claude-desktop-code": "claude-code", code: "vscode", "vs-code": "vscode", "gemini-cli": "gemini" };

/** How a person names each agent on screen. */
export const CLIENT_LABEL: Record<Client, string> = {
  "claude-code": "Claude Code", cursor: "Cursor", vscode: "VS Code", windsurf: "Windsurf", codex: "Codex", gemini: "Gemini CLI",
};

export function clientId(name: string): Client {
  const n = name.toLowerCase();
  if ((CLIENTS as readonly string[]).includes(n)) return n as Client;
  const a = CLIENT_ALIASES[n];
  if (a) return a;
  throw usageError(`Unknown agent "${name}".`, `One of: ${CLIENTS.join(", ")}, or all.`);
}

export const ENV_VAR = "STACKLENS_API_KEY";

/** The line a person adds to their shell profile so agents started from it see the key. */
export const ENV_EXPORT_LINE = `export ${ENV_VAR}="$(stacklens auth token)"`;

export interface InstallPlan {
  client: Client;
  /** File to merge into, or a command to run. */
  file?: string;
  command?: string[];
  /** What to write (JSON object merged at `mergePath`, or TOML text). */
  json?: Record<string, unknown>;
  mergePath?: string[];
  toml?: string;
  note?: string;
}

export function home(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME || env.USERPROFILE || homedir();
}

function vscodeUserDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "darwin") return join(home(env), "Library", "Application Support", "Code", "User");
  if (process.platform === "win32") return join(env.APPDATA ?? join(home(env), "AppData", "Roaming"), "Code", "User");
  return join(env.XDG_CONFIG_HOME ?? join(home(env), ".config"), "Code", "User");
}

const ENV_NOTE = `Agents read ${ENV_VAR} from the shell that starts them. Add to your shell profile: ${ENV_EXPORT_LINE}`;

export function installPlan(client: string, o: { url: string; project: boolean; cwd?: string; env?: NodeJS.ProcessEnv }): InstallPlan {
  const env = o.env ?? process.env;
  const cwd = o.cwd ?? process.cwd();
  const h = home(env);
  const mcpUrl = `${o.url}/api/mcp`;
  const id = clientId(client);
  switch (id) {
    case "claude-code": {
      const server = { type: "http", url: mcpUrl, headers: { Authorization: `Bearer \${${ENV_VAR}}` } };
      if (o.project) return { client: id, file: join(cwd, ".mcp.json"), mergePath: ["mcpServers", "stacklens"], json: server, note: ENV_NOTE };
      return { client: id, command: ["claude", "mcp", "add-json", "--scope", "user", "stacklens", JSON.stringify(server)], json: server, note: ENV_NOTE };
    }
    case "cursor":
      return {
        client: id, file: o.project ? join(cwd, ".cursor", "mcp.json") : join(h, ".cursor", "mcp.json"), mergePath: ["mcpServers", "stacklens"],
        json: { url: mcpUrl, headers: { Authorization: `Bearer \${env:${ENV_VAR}}` } }, note: ENV_NOTE,
      };
    case "vscode":
      return {
        client: id, file: o.project ? join(cwd, ".vscode", "mcp.json") : join(vscodeUserDir(env), "mcp.json"), mergePath: [],
        json: {
          inputs: [{ type: "promptString", id: "stacklens-api-key", description: "Stacklens API key (stacklens auth token)", password: true }],
          servers: { stacklens: { type: "http", url: mcpUrl, headers: { Authorization: "Bearer ${input:stacklens-api-key}" } } },
        },
        note: "VS Code asks for the key once (paste the output of `stacklens auth token`) and keeps it in its secret storage.",
      };
    case "windsurf":
      if (o.project) throw usageError("Windsurf has no project-level MCP file; drop --project.");
      return {
        client: id, file: join(h, ".codeium", "windsurf", "mcp_config.json"), mergePath: ["mcpServers", "stacklens"],
        json: { serverUrl: mcpUrl, headers: { Authorization: `Bearer \${env:${ENV_VAR}}` } }, note: ENV_NOTE,
      };
    case "codex":
      if (o.project) throw usageError("Codex reads ~/.codex/config.toml only; drop --project.");
      return {
        client: id, file: join(env.CODEX_HOME ?? join(h, ".codex"), "config.toml"),
        toml: `[mcp_servers.stacklens]\nurl = "${mcpUrl}"\nbearer_token_env_var = "${ENV_VAR}"\n`, note: ENV_NOTE,
      };
    case "gemini":
      return {
        client: id, file: o.project ? join(cwd, ".gemini", "settings.json") : join(h, ".gemini", "settings.json"), mergePath: ["mcpServers", "stacklens"],
        json: { httpUrl: mcpUrl, headers: { Authorization: `Bearer $${ENV_VAR}` } }, note: ENV_NOTE,
      };
  }
}

// ─── detection ─────────────────────────────────────────────────────────────────────────────────

function onPath(bin: string, env: NodeJS.ProcessEnv): boolean {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  return (env.PATH ?? "").split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, bin + e))));
}

/** A macOS app installed in /Applications or ~/Applications, which an app never opened leaves no config folder for (QA 10.12). */
function macApp(name: string, env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "darwin" || env.STACKLENS_NO_APP_SCAN === "1") return false;
  return [join("/Applications", `${name}.app`), join(home(env), "Applications", `${name}.app`)].some((p) => existsSync(p));
}

/** Which agents look installed: their binary on PATH or their config directory in the home. */
export function detectAgents(env: NodeJS.ProcessEnv = process.env): Array<{ agent: Client; installed: boolean; evidence: string | null }> {
  const h = home(env);
  const probes: Record<Client, Array<[string, () => boolean]>> = {
    "claude-code": [["claude on PATH", () => onPath("claude", env)], ["~/.claude", () => existsSync(join(h, ".claude"))]],
    cursor: [["cursor on PATH", () => onPath("cursor", env)], ["~/.cursor", () => existsSync(join(h, ".cursor"))], ["Cursor.app", () => macApp("Cursor", env)]],
    vscode: [["code on PATH", () => onPath("code", env)], ["VS Code user settings", () => existsSync(vscodeUserDir(env))], ["Visual Studio Code.app", () => macApp("Visual Studio Code", env)]],
    windsurf: [["windsurf on PATH", () => onPath("windsurf", env)], ["~/.codeium/windsurf", () => existsSync(join(h, ".codeium", "windsurf"))], ["Windsurf.app", () => macApp("Windsurf", env)]],
    // The Codex app reads the same ~/.codex/config.toml as the CLI (QA 0.1.6: Codex.app installed, "installed: false").
    codex: [["codex on PATH", () => onPath("codex", env)], ["~/.codex", () => existsSync(env.CODEX_HOME ?? join(h, ".codex"))], ["Codex.app", () => macApp("Codex", env)]],
    gemini: [["gemini on PATH", () => onPath("gemini", env)], ["~/.gemini", () => existsSync(join(h, ".gemini"))]],
  };
  return CLIENTS.map((agent) => {
    const hit = probes[agent].find(([, f]) => f());
    return { agent, installed: Boolean(hit), evidence: hit ? hit[0] : null };
  });
}

function deepMerge(target: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    if (Array.isArray(v) && Array.isArray(target[k])) {
      const existing = target[k] as Array<Record<string, unknown>>;
      for (const item of v as Array<Record<string, unknown>>) {
        if (!existing.some((e) => e && item && e.id !== undefined && e.id === item.id)) existing.push(item);
      }
    } else if (v && typeof v === "object" && !Array.isArray(v) && target[k] && typeof target[k] === "object" && !Array.isArray(target[k])) {
      deepMerge(target[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else target[k] = v;
  }
  return target;
}

/** Render what the plan would write (for --print and the init plan). It never contains a key. */
export function preview(p: InstallPlan): string {
  if (p.command) return p.command.map((a) => (/[\s"{}$]/.test(a) ? `'${a}'` : a)).join(" ");
  return `# ${p.file}\n${p.toml ?? JSON.stringify(nest(p), null, 2)}`;
}

function nest(p: InstallPlan): Record<string, unknown> {
  let obj: Record<string, unknown> = p.json ?? {};
  for (const k of [...(p.mergePath ?? [])].reverse()) obj = { [k]: obj };
  return obj;
}

export function applyInstall(p: InstallPlan): string {
  if (p.command) {
    const r = spawnSync(p.command[0]!, p.command.slice(1), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    if (r.error) throw new CliError(`Could not run \`${p.command[0]}\` (${(r.error as NodeJS.ErrnoException).code}).`, EXIT.internal, "Is Claude Code installed? Or use --project, or --print and add it yourself.");
    if (r.status !== 0) {
      const msg = (r.stderr || r.stdout).trim();
      if (/already exists/i.test(msg)) return "~/.claude.json (user scope, already configured)";
      throw new CliError(`\`claude mcp add-json\` failed: ${msg}`, EXIT.internal, "To replace it: claude mcp remove stacklens -s user");
    }
    return "~/.claude.json (user scope, through `claude mcp add`)";
  }
  const file = p.file!;
  mkdirSync(dirname(file), { recursive: true });
  if (p.toml) {
    const prev = existsSync(file) ? readFileSync(file, "utf8") : "";
    const without = prev.replace(/\n?\[mcp_servers\.stacklens\][^[]*/g, "\n").replace(/\n{3,}/g, "\n\n").trimEnd();
    writeFileSync(file, (without ? without + "\n\n" : "") + p.toml);
    return file;
  }
  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    if (raw.trim()) {
      try {
        current = JSON.parse(raw);
      } catch {
        throw new CliError(`${file} is not plain JSON (comments?). Not touching it.`, EXIT.internal, "Use --print and paste the block yourself.");
      }
    }
  }
  writeFileSync(file, JSON.stringify(deepMerge(current, nest(p)), null, 2) + "\n");
  return file;
}

// ─── skill ───────────────────────────────────────────────────────────────────────────────────

/** The one skill file (cli/skill/SKILL.md), also served at /.well-known/agent-skills/ by the app. */
export function skillText(): string {
  return SKILL_MD;
}

/** Agents that read SKILL.md files natively, and where. Others get the text via `skill show`. */
export const SKILL_AGENTS = ["claude-code", "codex"] as const;

export function skillPath(agent: (typeof SKILL_AGENTS)[number], project: boolean, o: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = o.env ?? process.env;
  const base = project ? (o.cwd ?? process.cwd()) : home(env);
  const dir = agent === "codex" ? (project ? join(base, ".codex") : env.CODEX_HOME ?? join(base, ".codex")) : join(base, ".claude");
  return join(dir, "skills", "stacklens", "SKILL.md");
}

export function installSkill(agent: (typeof SKILL_AGENTS)[number], project: boolean, o: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const p = skillPath(agent, project, o);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, skillText());
  return p;
}

// ─── the key for agents, in the shell profile ─────────────────────────────────────────────────

/**
 * The agent configs say `Bearer ${STACKLENS_API_KEY}` and never hold the key itself. `init` used to print the export
 * line and stop, so after a clean `init` every agent started without the key («Missing environment variables», QA
 * 10.12). Now the line goes into the shell profile, next to the PATH line the installer wrote. It holds a command, not
 * the key: profiles get synced and committed; the key stays in ~/.config/stacklens (0600).
 */
export function shellProfile(env: NodeJS.ProcessEnv = process.env): { file: string; line: string } | null {
  if (process.platform === "win32") return null;
  const h = home(env);
  const shell = (env.SHELL ?? "").split("/").pop() ?? "";
  if (shell === "fish") {
    return { file: join(h, ".config", "fish", "config.fish"), line: `command -q stacklens; and set -gx ${ENV_VAR} (stacklens auth token 2>/dev/null)` };
  }
  const line = `command -v stacklens >/dev/null 2>&1 && export ${ENV_VAR}="$(stacklens auth token 2>/dev/null)"`;
  if (shell === "zsh") return { file: join(h, ".zshrc"), line };
  if (shell === "bash") return { file: join(h, process.platform === "darwin" ? ".bash_profile" : ".bashrc"), line };
  return { file: join(h, ".profile"), line };
}

/** Adds the key line to the shell profile once. Returns the file, and whether it was already there. */
export function addKeyToProfile(env: NodeJS.ProcessEnv = process.env): { file: string; already: boolean } | null {
  const p = shellProfile(env);
  if (!p) return null;
  const cur = existsSync(p.file) ? readFileSync(p.file, "utf8") : "";
  if (cur.includes(`${ENV_VAR}=`) || cur.includes(`set -gx ${ENV_VAR}`)) return { file: p.file, already: true };
  mkdirSync(dirname(p.file), { recursive: true });
  appendFileSync(p.file, `${cur && !cur.endsWith("\n") ? "\n" : ""}\n# Added by stacklens init: AI agents read the Stacklens key from here\n${p.line}\n`);
  return { file: p.file, already: false };
}
