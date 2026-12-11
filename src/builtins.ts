/**
 * The commands that are not one MCP tool: sign-in, setup, self-description. ONE table feeds the
 * text help, `--help --json`, `stacklens commands --json` and the root help — so what an agent
 * reads and what a person reads cannot drift apart. Flag names here are a stable contract (README).
 */
import { CLIENTS } from "./integrations.js";

export interface BuiltinFlag {
  name: string;
  type: "boolean" | "string" | "number";
  description: string;
  enum?: readonly string[];
  /** Repeatable. */
  multiple?: boolean;
}

export interface BuiltinSpec {
  path: string[];
  summary: string;
  positionals?: Array<{ name: string; description: string; optional?: boolean }>;
  flags?: BuiltinFlag[];
  /** The first one is runnable as is and is shown FIRST in help. */
  examples: string[];
  /** What stdout carries in machine mode. */
  output: string;
  /** Hidden from the root help (still in `commands --json`). */
  minor?: boolean;
}

const EMAIL: BuiltinFlag = { name: "email", type: "string", description: "Pre-fill this email on the sign-in page (it stays in the link, the server never receives it)" };

const LOGIN_FLAGS: BuiltinFlag[] = [
  EMAIL,
  { name: "complete", type: "boolean", description: "Finish a sign-in started in machine mode: wait for approval and save the key (the pending sign-in is kept on this machine; `--complete -` reads a device code from stdin)" },
  { name: "timeout", type: "number", description: "Seconds --complete waits for approval (default 900, the code's lifetime)" },
  { name: "with-key", type: "boolean", description: "Read an existing API key from stdin instead (never from argv)" },
  { name: "no-browser", type: "boolean", description: "Do not offer to open a browser" },
];

export const BUILTIN_SPECS: BuiltinSpec[] = [
  {
    path: ["init"],
    summary: "Set up everything: sign in, add Stacklens to your AI agents, install the skill, run a first query",
    flags: [
      { name: "agent", type: "string", multiple: true, enum: [...CLIENTS, "all"], description: "Agents to configure (default: the ones found on this machine)" },
      { name: "project", type: "boolean", description: "Write project files (.mcp.json …) in this directory instead of your user config" },
      { name: "skip-auth", type: "boolean", description: "Do not sign in" },
      { name: "skip-mcp", type: "boolean", description: "Do not touch agent MCP configs" },
      { name: "skip-skill", type: "boolean", description: "Do not install the skill file" },
      EMAIL,
    ],
    examples: ["stacklens init", "stacklens init --agent claude-code --yes --json", "stacklens init --json   # the plan only, changes nothing"],
    output: "The plan (with --json and no --yes), or what was done: {auth, mcp[], skill[], first_query}",
  },
  {
    path: ["login"],
    summary: "Sign in from this terminal: a code and a link you approve on any device",
    flags: LOGIN_FLAGS,
    examples: ["stacklens login", "stacklens login --json", "stacklens login --complete --json", "echo \"$KEY\" | stacklens login --with-key"],
    output: "Machine mode: {status, verification_uri_complete, user_code, expires_in, next_step}; with --complete: the saved login",
  },
  {
    path: ["signup"],
    summary: "Create an account (a person verifies the email), then sign in",
    flags: LOGIN_FLAGS.filter((f) => f.name !== "with-key"),
    examples: ["stacklens signup", "stacklens signup --email ann@acme.com --json"],
    output: "Same as login",
  },
  { path: ["logout"], summary: "Sign out: revoke this login's key and remove it from this machine", examples: ["stacklens logout"], output: "{logged_out, key_revoked, revoke, profile, revoke_url}" },
  { path: ["whoami"], summary: "Who this key belongs to (live check)", examples: ["stacklens whoami --json"], output: "Account, team, plan and the key's scopes" },
  {
    path: ["auth", "status"],
    summary: "Where the key comes from, which team, which permissions",
    flags: [{ name: "check", type: "boolean", description: "Also ask the server whether the key still works" }],
    examples: ["stacklens auth status --json", "stacklens auth status --check --json"],
    output: "{logged_in, key_source, source, profile, team, scopes, key, key_name, next_step}; exit 3 when not logged in",
  },
  { path: ["auth", "list"], summary: "Saved logins (profiles)", examples: ["stacklens auth list --json"], output: "Rows: {profile, current, team, user, key, server}" },
  {
    path: ["auth", "switch"],
    summary: "Make another saved login the default",
    positionals: [{ name: "profile", description: "A name from `stacklens auth list`" }],
    examples: ["stacklens auth switch work"],
    output: "{current_profile}",
  },
  { path: ["auth", "token"], summary: "Print the key (for an environment variable)", examples: ["export STACKLENS_API_KEY=\"$(stacklens auth token)\""], output: "The key, one line", minor: true },
  {
    path: ["doctor"],
    summary: "Check config permissions, sign-in, network, clock",
    flags: [{ name: "fix", type: "boolean", description: "Repair config file permissions" }],
    examples: ["stacklens doctor", "stacklens doctor --json"],
    output: "{ok, checks[]}",
  },
  {
    path: ["commands"],
    summary: "Every command with its flags, types, enums and examples",
    examples: ["stacklens commands --json"],
    output: "{version, global_flags, exit_codes, builtins[], commands[]}",
  },
  {
    path: ["tools", "list"],
    summary: "Every MCP tool and what it costs",
    flags: [{ name: "refresh", type: "boolean", description: "Fetch the server's newest list" }],
    examples: ["stacklens tools list --json"],
    output: "Rows: {name, cost, spends, command, summary}",
  },
  {
    path: ["tools", "describe"],
    summary: "One tool: input schema, annotations, _meta",
    positionals: [{ name: "tool", description: "Tool name, e.g. stacklens_search" }],
    examples: ["stacklens tools describe stacklens_search --json"],
    output: "{name, description, inputSchema, annotations, _meta, cost, command}",
  },
  {
    path: ["tools", "call"],
    summary: "Call any tool with raw arguments",
    positionals: [{ name: "tool", description: "Tool name" }],
    flags: [{ name: "arg", type: "string", multiple: true, description: "key=value (repeatable); or pass --input '{…}'" }],
    examples: ["stacklens tools call stacklens_search --arg q=hubspot --json", "stacklens tools call stacklens_search --input '{\"q\":\"hubspot\"}'"],
    output: "The tool's answer, with _meta",
  },
  {
    path: ["mcp", "install"],
    summary: "Add Stacklens to an AI agent (configs reference STACKLENS_API_KEY, never the key)",
    positionals: [{ name: "agent", description: CLIENTS.join(" | ") }],
    flags: [
      { name: "project", type: "boolean", description: "Write the project file in this directory" },
      { name: "print", type: "boolean", description: "Show what would be written, change nothing" },
    ],
    examples: ["stacklens mcp install claude-code", "stacklens mcp install cursor --project --print"],
    output: "{agent, file, note}",
  },
  {
    path: ["skill", "install"],
    summary: "Install the skill that teaches an agent to use this CLI",
    flags: [
      { name: "agent", type: "string", multiple: true, enum: ["claude-code", "codex", "all"], description: "Default: claude-code" },
      { name: "project", type: "boolean", description: "Into this directory instead of your home" },
    ],
    examples: ["stacklens skill install", "stacklens skill install --agent codex --project"],
    output: "{installed: [{agent, file}]}",
  },
  { path: ["skill", "show"], summary: "Print the skill (SKILL.md) for any agent", examples: ["stacklens skill show"], output: "The SKILL.md text" },
  {
    path: ["completion"],
    summary: "Shell completion",
    positionals: [{ name: "shell", description: "bash | zsh | fish" }],
    examples: ["eval \"$(stacklens completion bash)\""],
    output: "A completion script",
    minor: true,
  },
  { path: ["version"], summary: "Print the version", examples: ["stacklens version"], output: "The version", minor: true },
];

export function findBuiltin(words: string[]): BuiltinSpec | undefined {
  return BUILTIN_SPECS.find((b) => b.path.length === words.length && b.path.every((w, i) => w === words[i]))
    ?? BUILTIN_SPECS.find((b) => b.path.length === 1 && b.path[0] === words[0]);
}
