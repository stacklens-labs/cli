import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXIT, apiError } from "../src/errors.js";

describe("exit codes", () => {
  it("README documents exactly the EXIT table", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.split("## Exit codes")[1]!.split("\n## ")[0]!;
    const documented = [...section.matchAll(/^\|\s*(\d+)\s*\|/gm)].map((m) => Number(m[1]));
    expect(documented.sort((a, b) => a - b)).toEqual(Object.values(EXIT).sort((a, b) => a - b));
  });
  it("API codes map by code first, then by type", () => {
    expect(apiError({ code: "insufficient_credits", type: "billing", message: "x" }).exitCode).toBe(EXIT.refused);
    expect(apiError({ code: "invalid_key", type: "auth" }).exitCode).toBe(EXIT.auth);
    expect(apiError({ code: "brand_new_code", type: "rate_limit" }).exitCode).toBe(EXIT.server);
    expect(apiError({ code: "x" }).exitCode).toBe(EXIT.server);
  });
});
