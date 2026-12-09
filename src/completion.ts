/**
 * Shell completion. The scripts call back into `stacklens __complete <words…>`, so completion always
 * matches the installed version (commands, flags, enum values) without regenerating the script.
 */
import { GLOBAL_FLAGS } from "./args.js";
import { COMMANDS, findCommand } from "./commands.js";
import { BUILTINS } from "./help.js";
import { commandFlags } from "./run.js";
import { usageError } from "./errors.js";
import { catalogue } from "./mcp.js";
import { CLIENTS } from "./integrations.js";

const BUILTIN_TREE: Record<string, string[]> = {
  auth: ["status", "token"],
  tools: ["list", "describe", "call"],
  mcp: ["install"],
  skill: ["install"],
  completion: ["bash", "zsh", "fish"],
};

export function complete(words: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const done = words.slice(0, -1);
  const cur = words[words.length - 1] ?? "";
  const filter = (xs: Iterable<string>) => [...new Set(xs)].filter((x) => x.startsWith(cur)).sort();

  if (done[0] && BUILTIN_TREE[done[0]]) {
    if (done.length === 1) return filter(BUILTIN_TREE[done[0]]!);
    if (done[0] === "mcp" && done[1] === "install" && done.length === 2) return filter(CLIENTS);
    if (done[0] === "tools" && (done[1] === "describe" || done[1] === "call") && done.length === 2) return filter(catalogue(env).map((t) => t.name));
    return [];
  }
  const plain = done.filter((w) => !w.startsWith("-"));
  const found = findCommand(plain);
  if (cur.startsWith("-")) {
    const specs = found ? commandFlags(found.cmd, env).specs : GLOBAL_FLAGS;
    return filter(specs.map((s) => `--${s.name}`));
  }
  const prev = done[done.length - 1];
  if (found && prev?.startsWith("--")) {
    const p = commandFlags(found.cmd, env).props.find((x) => `--${x.flag}` === prev);
    const en = p?.schema.enum ?? p?.schema.items?.enum;
    if (en) return filter(en.map(String));
    if (p && p.spec.kind !== "bool") return [];
  }
  const next = COMMANDS.filter((c) => c.path.length > plain.length && plain.every((w, i) => c.path[i] === w)).map((c) => c.path[plain.length]!);
  if (plain.length === 0) next.push(...BUILTINS.map(([b]) => b.split(" ")[0]!), "help");
  return filter(next);
}

export function completionScript(shell: string): string {
  switch (shell) {
    case "bash":
      return `# stacklens bash completion — add to ~/.bashrc:  eval "$(stacklens completion bash)"
_stacklens() {
  local IFS=$'\\n'
  COMPREPLY=( $(stacklens __complete "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null) )
}
complete -o default -F _stacklens stacklens
`;
    case "zsh":
      return `# stacklens zsh completion — add to ~/.zshrc:  eval "$(stacklens completion zsh)"
_stacklens() {
  local -a items
  items=("\${(@f)$(stacklens __complete "\${(@)words[2,CURRENT]}" 2>/dev/null)}")
  compadd -a items
}
compdef _stacklens stacklens
`;
    case "fish":
      return `# stacklens fish completion — save as ~/.config/fish/completions/stacklens.fish
complete -c stacklens -f -a '(stacklens __complete (commandline -opc)[2..-1] (commandline -ct) 2>/dev/null)'
`;
    default:
      throw usageError(`Unknown shell "${shell}".`, "One of: bash, zsh, fish.");
  }
}
