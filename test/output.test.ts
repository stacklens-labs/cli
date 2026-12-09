import { describe, expect, it } from "vitest";
import { formatOutput, renderTable, shape, toCsv, toYaml } from "../src/output.js";
import { pipeTerm, ttyTerm } from "./helpers.js";
import { stripAnsi, displayWidth } from "../src/term.js";

const payload = {
  data: [
    { name: "Stripe", company_slug: "stripe", hq_country: "United States", employee_count: 8000, tags: ["payments", "api"], hq: { city: "SF", country: "US" } },
    { name: "Notion", company_slug: "notion-so", hq_country: "United States", employee_count: 900, tags: [], hq: null },
  ],
  total: 2, page: 1, has_more: false,
  usage: { credits_charged: 0, credits_balance: 18300, operation: null },
  request_id: "req_1",
  rate_limit: { limit: 120, remaining: 119 },
};

describe("shape", () => {
  it("lifts usage, request_id and rate_limit into meta", () => {
    const s = shape(payload);
    expect(s.meta).toMatchObject({ credits_charged: 0, credits_balance: 18300, request_id: "req_1" });
    expect(s.rows).toHaveLength(2);
    expect(s.body).not.toHaveProperty("usage");
  });
});

describe("formats", () => {
  const s = shape(payload);
  it("json carries _meta even when the call was free", () => {
    const j = JSON.parse(formatOutput(s, { format: "json", term: pipeTerm() }));
    expect(j._meta.credits_balance).toBe(18300);
    expect(j.data[0].name).toBe("Stripe");
  });
  it("--select keeps only the paths, nested too, and keeps _meta", () => {
    const j = JSON.parse(formatOutput(s, { format: "json", select: ["name", "hq.city"], term: pipeTerm() }));
    expect(j.data[0]).toEqual({ name: "Stripe", "hq.city": "SF" });
    expect(j._meta).toBeDefined();
  });
  it("jsonl ends with the _meta line", () => {
    const lines = formatOutput(s, { format: "jsonl", term: pipeTerm() }).split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[2]!)._meta.request_id).toBe("req_1");
  });
  it("csv escapes and defuses spreadsheet formulas", () => {
    const csv = toCsv([{ a: 'say "hi", ok', b: "=HYPERLINK(1)", c: { x: 1 } }]);
    expect(csv.split("\n")[1]).toBe(`"say ""hi"", ok","'=HYPERLINK(1)","{""x"":1}"`);
  });
  it("yaml quotes what YAML would misread", () => {
    expect(toYaml({ a: "yes", b: "12", c: "plain", d: [1, "x: y"] })).toBe('a: "yes"\nb: "12"\nc: plain\nd:\n  - 1\n  - "x: y"');
  });
  it("table fits the terminal width and names dropped columns", () => {
    const t = ttyTerm({ columns: 40 });
    const out = renderTable(s.rows!, t);
    for (const line of out.split("\n").slice(0, 3)) expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(40);
    expect(out).toMatch(/more column/);
  });
  it("table summarises nested values and says when there are more rows", () => {
    const big = shape({ ...payload, total: 500 });
    const out = formatOutput(big, { format: "table", term: ttyTerm({ columns: 200 }) });
    expect(out).toMatch(/payments, api/);
    expect(out).toMatch(/Showing 2 of 500/);
  });
  it("a single record renders as key/value", () => {
    const out = formatOutput(shape({ data: { name: "Stripe", id: 1 } }), { format: "table", term: pipeTerm() });
    expect(out).toMatch(/^name\s+Stripe/m);
  });
});
