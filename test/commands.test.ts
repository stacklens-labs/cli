import { describe, expect, it } from "vitest";
import { allPaths, COMMANDS, curatedTools, RAW_ONLY } from "../src/commands.js";
import { SNAPSHOT } from "../src/mcp.js";
import { RISK_TABLE } from "../src/risk.js";
import { commandFlags, flagSchema } from "../src/run.js";

describe("command coverage guard", () => {
  it("every product tool in the snapshot has a curated command or a RAW_ONLY reason", () => {
    const curated = curatedTools();
    const homeless = SNAPSHOT.tools.map((t) => t.name).filter((n) => !curated.has(n) && !RAW_ONLY[n]);
    expect(homeless).toEqual([]);
  });
  it("every docs tool has a docs command", () => {
    const docs = new Set(COMMANDS.filter((c) => c.docs).map((c) => c.tool));
    expect(SNAPSHOT.docs_tools.map((t) => t.name).filter((n) => !docs.has(n))).toEqual([]);
  });
  it("RAW_ONLY entries are real, not also curated, and give a reason", () => {
    const names = new Set(SNAPSHOT.tools.map((t) => t.name));
    for (const [n, why] of Object.entries(RAW_ONLY)) {
      expect(names.has(n), n).toBe(true);
      expect(curatedTools().has(n), n).toBe(false);
      expect(why.length).toBeGreaterThan(10);
    }
  });
  it("every tool has a cost class in the risk table (no silent default)", () => {
    expect(SNAPSHOT.tools.map((t) => t.name).filter((n) => !(n in RISK_TABLE))).toEqual([]);
  });
  it("every command names a tool that exists, positionals and fixed args that exist, enum values that are valid", () => {
    for (const c of COMMANDS) {
      const schema = flagSchema(c, {});
      const props = schema.properties ?? {};
      for (const p of c.positionals ?? []) expect(Object.keys(props), `${c.path.join(" ")} <${p.name}>`).toContain(p.prop);
      for (const [k, v] of Object.entries(c.fixed ?? {})) {
        expect(Object.keys(props), `${c.path.join(" ")} fixed ${k}`).toContain(k);
        if (props[k]!.enum) expect(props[k]!.enum, `${c.path.join(" ")} ${k}=${v}`).toContain(v);
      }
    }
  });
  it("no two commands share a path, and no command's flags collide", () => {
    const seen = new Set<string>();
    for (const c of COMMANDS) {
      for (const p of allPaths(c)) {
        const key = p.join(" ");
        expect(seen.has(key), `duplicate path ${key}`).toBe(false);
        seen.add(key);
      }
      const names = commandFlags(c, {}).specs.flatMap((s) => [s.name, ...(s.aliases ?? [])].map((n) => `${n}`));
      const dup = names.filter((n, i) => names.indexOf(n) !== i);
      expect(dup, c.path.join(" ")).toEqual([]);
    }
  });
});

describe("risk", () => {
  it("annotations raise a whole-tool rule but never an action-dependent one", async () => {
    const { riskOf } = await import("../src/risk.js");
    expect(riskOf("stacklens_export_rows", {}, { destructiveHint: true })).toBe("confirm");
    expect(riskOf("stacklens_manage_webhooks", { action: "list" }, { destructiveHint: true })).toBe("read");
    expect(riskOf("stacklens_manage_webhooks", { action: "delete" })).toBe("confirm");
    expect(riskOf("stacklens_unlock_company", { dry_run: true })).toBe("read");
    expect(riskOf("stacklens_unlock_company", {})).toBe("spend");
    expect(riskOf("stacklens_brand_new", {})).toBe("confirm");
    expect(riskOf("stacklens_brand_new", {}, { readOnlyHint: true })).toBe("read");
  });
});
