import { describe, expect, it } from "vitest";
import { GLOBAL_FLAGS, didYouMean, parseFlags, splitCommand } from "../src/args.js";

const specs = [...GLOBAL_FLAGS, { name: "country", kind: "multi" as const, aliases: ["country"] }, { name: "has-github", kind: "bool" as const, aliases: ["has_github"] }, { name: "employees-min", kind: "value" as const, aliases: ["employees_min"] }];

describe("splitCommand", () => {
  const isPrefix = (w: string[]) => ["companies search", "companies", "companies get"].some((p) => p.startsWith(w.join(" ")));
  it("collects command words and skips global flags with their values anywhere", () => {
    const r = splitCommand(["-o", "json", "companies", "--profile", "work", "search", "acme", "--country", "DE"], isPrefix);
    expect(r.words).toEqual(["companies", "search"]);
    expect(r.rest).toEqual(["-o", "json", "--profile", "work", "acme", "--country", "DE"]);
  });
  it("stops at the first word that is not a command", () => {
    expect(splitCommand(["companies", "get", "search"], isPrefix).words).toEqual(["companies", "get"]);
  });
});

describe("parseFlags", () => {
  it("parses values, inline =, repeats, bools and --no-", () => {
    const p = parseFlags(["acme", "--country", "DE", "--country=FR", "--has-github", "--employees_min", "50", "-o", "csv", "--no-color"], specs);
    expect(p.positionals).toEqual(["acme"]);
    expect(p.flags).toMatchObject({ country: ["DE", "FR"], "has-github": true, "employees-min": "50", output: "csv", "no-color": true });
  });
  it("--no-<bool> sets false", () => {
    expect(parseFlags(["--no-has-github"], specs).flags["has-github"]).toBe(false);
  });
  it("everything after -- is positional, negative numbers too", () => {
    expect(parseFlags(["--", "--country"], specs).positionals).toEqual(["--country"]);
    expect(parseFlags(["-5"], specs).positionals).toEqual(["-5"]);
  });
  it("unknown flag is a usage error with a suggestion", () => {
    expect(() => parseFlags(["--contry", "DE"], specs)).toThrowError(/Unknown flag --contry/);
    try {
      parseFlags(["--contry", "DE"], specs);
    } catch (e) {
      expect((e as { hint: string }).hint).toBe("Did you mean --country?");
      expect((e as { exitCode: number }).exitCode).toBe(2);
    }
  });
  it("a value flag at the end without a value is an error", () => {
    expect(() => parseFlags(["--country"], specs)).toThrowError(/needs a value/);
  });
});

describe("didYouMean", () => {
  it("finds close options and ignores far ones", () => {
    expect(didYouMean("serch", ["search", "get"])).toBe("search");
    expect(didYouMean("zzzzzz", ["search", "get"])).toBeUndefined();
  });
});
