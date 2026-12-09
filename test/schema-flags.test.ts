import { describe, expect, it } from "vitest";
import { GLOBAL_NAMES } from "../src/args.js";
import { checkArgs, convertProp, schemaFlags } from "../src/schema-flags.js";
import { SNAPSHOT } from "../src/mcp.js";
import { run, tmpEnv } from "./helpers.js";

const tool = (n: string) => SNAPSHOT.tools.find((t) => t.name === n)!;

describe("schema → flags", () => {
  const flags = schemaFlags(tool("stacklens_search_companies").inputSchema, [], GLOBAL_NAMES);
  const f = (prop: string) => flags.find((x) => x.prop === prop)!;
  it("maps types to flag kinds", () => {
    expect(f("employees_min").flag).toBe("employees-min");
    expect(f("employees_min").spec.kind).toBe("value");
    expect(f("has_github").spec.kind).toBe("bool");
    expect(f("uses").spec.kind).toBe("multi");
  });
  it("converts numbers and rejects non-numbers", () => {
    expect(convertProp("200", f("employees_min"))).toBe(200);
    expect(() => convertProp("lots", f("employees_min"))).toThrowError(/needs a number/);
  });
  it("validates enums with a suggestion", () => {
    expect(convertProp("ENTERPRISE", f("size_tier"))).toBe("enterprise");
    expect(() => convertProp("enterprize", f("size_tier"))).toThrowError(/must be one of/);
  });
  it("builds arrays from repeats", () => {
    expect(convertProp(["software:a", "technology:b"], f("uses"))).toEqual(["software:a", "technology:b"]);
  });
  it("object props take JSON or k=v pairs", () => {
    const filt = schemaFlags(tool("stacklens_quote_technographics").inputSchema).find((x) => x.prop === "filters")!;
    expect(convertProp(["country=Germany,France", "employees_min=50"], filt)).toEqual({ country: ["Germany", "France"], employees_min: 50 });
    expect(convertProp(['{"country":["DE"]}'], filt)).toEqual({ country: ["DE"] });
  });
  it("a prop named like a global flag is renamed, not shadowed", () => {
    const s = schemaFlags(tool("stacklens_search").inputSchema, [], GLOBAL_NAMES);
    expect(s.find((x) => x.prop === "limit")!.flag).toBe("arg-limit");
  });
  it("checkArgs names missing required arguments and unknown ones", () => {
    const sch = tool("stacklens_get_product").inputSchema;
    expect(() => checkArgs(sch, { slug: "x" })).toThrowError(/Missing argument: --catalog-type/);
    expect(() => checkArgs(sch, { slug: "x", catalog_type: "software", colour: 1 })).toThrowError(/no argument "colour"/);
  });
});

describe("command → arguments (no network)", () => {
  it("positionals, fixed args and flags combine; required checked before any call", async () => {
    const r = await run(["products", "companies", "software", "hubspot-crm", "--country", "Germany", "--dry-run"], { env: tmpEnv() });
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.out);
    expect(plan.tool).toBe("stacklens_companies_using_product");
    expect(plan.arguments).toEqual({ catalog_type: "software", slug: "hubspot-crm", country: "Germany" });
  });
  it("missing positional → exit 2 naming it, no network", async () => {
    const r = await run(["products", "get", "software"]);
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "usage_error", exit_code: 2, message: expect.stringMatching(/Missing argument: <slug>/) });
  });
  it("enum positional validated client-side", async () => {
    const r = await run(["products", "get", "sofware", "x"]);
    expect(r.code).toBe(2);
    expect(JSON.stringify(JSON.parse(r.out).error)).toMatch(/Did you mean software/);
  });
  it("technographics scope words become objects", async () => {
    const r = await run(["technographics", "quote", "software:hubspot-crm", "vendor:hubspot", "--dry-run"]);
    expect(JSON.parse(r.out).arguments.scopes).toEqual([{ catalog_type: "software", slug: "hubspot-crm" }, { catalog_type: "vendor", slug: "hubspot" }]);
  });
  it("--input merges, flags win; --limit maps to page_size", async () => {
    const r = await run(["companies", "search", "--input", '{"country":"France","q":"acme"}', "--country", "Germany", "--limit", "5", "--dry-run"]);
    expect(JSON.parse(r.out).arguments).toEqual({ country: "Germany", q: "acme", page_size: 5 });
  });
  it("manage_* commands fix the action", async () => {
    const r = await run(["detectors", "pause", "d-1", "--dry-run"]);
    expect(JSON.parse(r.out).arguments).toEqual({ detector_id: "d-1", action: "pause" });
  });
  it("tools call takes --arg k=v", async () => {
    const r = await run(["tools", "call", "stacklens_get_company", "--arg", "company_slug=stripe", "--dry-run"]);
    expect(JSON.parse(r.out)).toMatchObject({ tool: "stacklens_get_company", arguments: { company_slug: "stripe" } });
  });
  it("unknown tool → exit 5", async () => {
    const r = await run(["tools", "call", "stacklens_nope"]);
    expect(r.code).toBe(5);
  });
});
