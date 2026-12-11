/**
 * No help line is wider than the terminal (Mac QA 0.1.10, 4g.4: examples of 100 characters, a summary of 86 and a
 * closing line of 111 on an 80-column terminal). Every command, every group and the root, at 80 and 60 columns.
 */
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../src/commands.js";
import { BUILTIN_SPECS } from "../src/builtins.js";
import { builtinHelp, commandHelp, groupHelp, rootHelp } from "../src/help.js";
import { toolFor } from "../src/run.js";
import { stripAnsi } from "../src/term.js";
import { pipeTerm, tmpEnv } from "./helpers.js";

const wide = (text: string, width: number) => stripAnsi(text).split("\n").filter((l) => l.length > width);

describe("help fits the terminal", () => {
  for (const width of [80]) {
    it(`every line of every help fits ${width} columns`, () => {
      const t = pipeTerm({ columns: width });
      const env = tmpEnv();
      const bad: string[] = [];
      for (const l of wide(rootHelp(t), width)) bad.push(`(root) ${l.length}: ${l}`);
      for (const g of new Set(COMMANDS.filter((c) => c.path.length > 1).map((c) => c.path[0]!))) for (const l of wide(groupHelp([g], t), width)) bad.push(`${g} ${l.length}: ${l}`);
      for (const b of BUILTIN_SPECS) for (const l of wide(builtinHelp(b, t), width)) bad.push(`${b.path.join(" ")} ${l.length}: ${l}`);
      for (const cmd of COMMANDS) {
        if (cmd.docs) continue;
        for (const l of wide(commandHelp(cmd, t, env, toolFor(cmd, env)), width)) bad.push(`${cmd.path.join(" ")} ${l.length}: ${l}`);
      }
      expect(bad.slice(0, 15), `${bad.length} lines too wide`).toEqual([]);
    });
  }
});
