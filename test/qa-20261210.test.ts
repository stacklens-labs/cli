/**
 * Findings of the macOS QA run of 0.1.2 (10.12.2026, TASK-4060), one test per finding that code can hold.
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS, commandForHint, humanizeToolNames } from "../src/commands.js";
import { netReason } from "../src/mcp.js";
import { dropRepeatedHint } from "../src/main.js";
import { COUNTRY_BY_CODE, countryNames } from "../src/countries.js";
import { addKeyToProfile, shellProfile } from "../src/integrations.js";
import { columnsOf, formatOutput, shape, summarize } from "../src/output.js";
import { stripAnsi } from "../src/term.js";
import { fakeFetch, pipeTerm, run, tmpEnv, ttyTerm, type Call } from "./helpers.js";

describe("country codes become the names the API filters by", () => {
  it("--country DE is Germany; codes inside filters too; other keys and unknown codes are left alone", () => {
    expect(countryNames({ country: "DE", q: "DE", employees_min: 200 })).toEqual({ country: "Germany", q: "DE", employees_min: 200 });
    expect(countryNames({ filters: { company_hq_country: ["fr", "Germany"], industry: "IT" } })).toEqual({
      filters: { company_hq_country: ["France", "Germany"], industry: "IT" },
    });
    expect(countryNames({ filters: { job_postings: { country_en: ["US"] } } })).toEqual({ filters: { job_postings: { country_en: ["United States"] } } });
    expect(countryNames({ country: "XX" })).toEqual({ country: "XX" });
  });
  it("uses the corpus spelling, not the ISO one", () => {
    expect(COUNTRY_BY_CODE.CZ).toBe("Czech Republic");
    expect(COUNTRY_BY_CODE.TR).toBe("Turkey");
    expect(COUNTRY_BY_CODE.GB).toBe("United Kingdom");
    expect(COUNTRY_BY_CODE.UK).toBe("United Kingdom");
    expect(COUNTRY_BY_CODE.KR).toBe("South Korea");
  });
});

const grouped = {
  data: {
    companies: {
      total: 1059,
      data: [
        { type: "company", company_slug: "hubspot", name: "HubSpot", hq_country: "United States", next: { tool: "stacklens_get_company", args: { company_slug: "hubspot" } }, actions: { jobs: { tool: "stacklens_company_jobs", args: { company_slug: "hubspot" } } } },
      ],
    },
    software: { total: 343, data: [{ type: "software", catalog_type: "software", slug: "hubspot-crm", name: "HubSpot CRM", master_id: 594773 }] },
  },
  types: ["company", "software"],
};

describe("a grouped answer (search) shows its rows", () => {
  it("table: one titled table per group with the names in it, not 'companies total=1059'", () => {
    const out = stripAnsi(formatOutput(shape(grouped), { format: "table", term: ttyTerm({ columns: 100 }) }));
    expect(out).toContain("Companies 1 of 1,059");
    expect(out).toContain("HubSpot");
    expect(out).toContain("Software 1 of 343");
    expect(out).toContain("HubSpot CRM");
    expect(out).not.toContain("total=");
  });
  it("csv: every group's rows, no JSON cells from agent hints", () => {
    const csv = formatOutput(shape(grouped), { format: "csv", term: pipeTerm() });
    const lines = csv.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).not.toMatch(/\bnext\b|\bactions\b/);
    expect(csv).not.toContain("{");
    expect(csv).toContain("HubSpot CRM");
  });
});

describe("tables", () => {
  it("ids keep their digits, empty columns go, a locked company says why instead of '--page N'", () => {
    const body = {
      data: [
        { product_name: "Python", master_id: 594773, label: null, has_vacancy: null },
        { product_name: "SQL", master_id: 12345, label: null, has_vacancy: null },
      ],
      total: 10, locked: true, locked_note: "Unlock the company to see all 10 rows.",
    };
    const out = stripAnsi(formatOutput(shape(body), { format: "table", term: ttyTerm({ columns: 100 }) }));
    expect(out).toContain("594773");
    expect(out).not.toContain("594,773");
    expect(out.split("\n")[0]).not.toMatch(/label|has_vacancy/);
    expect(out).toContain("Unlock the company to see all 10 rows.");
    expect(out).not.toContain("--page N");
  });
  it("the list of columns that did not fit stays one short line", () => {
    const row = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a_rather_long_column_name_${i}`, "value"]));
    const out = stripAnsi(formatOutput(shape({ data: [{ name: "x", ...row }] , total: 1 }), { format: "table", term: ttyTerm({ columns: 80 }) }));
    const last = out.split("\n").find((l) => /more columns/.test(l))!;
    expect(last.length).toBeLessThanOrEqual(80);
  });
  it("a percent-encoded slug reads as text in a table", () => {
    const out = stripAnsi(formatOutput(shape({ data: [{ name: "Яндекс", company_slug: "%D1%8F%D0%BD%D0%B4%D0%B5%D0%BA%D1%81" }] }), { format: "table", term: ttyTerm({ columns: 80 }) }));
    expect(out).toContain("яндекс");
  });
});

describe("--select on one record reaches into data", () => {
  it("json: --select name gives the name, under the name the person typed", () => {
    const s = shape({ data: { name: "Stripe", hq_country: "United States" }, usage: { credits_charged: 0, credits_balance: 5 } });
    const j = JSON.parse(formatOutput(s, { format: "json", select: ["name"], term: pipeTerm() }));
    expect(j.name).toBe("Stripe");
    expect(j._meta.credits_balance).toBe(5);
  });
});

describe("agent hints and messages read as commands", () => {
  it("{tool, args} → the command a person types", () => {
    expect(commandForHint({ tool: "stacklens_get_company", args: { company_slug: "hubspot" } })).toBe("stacklens companies get hubspot");
    expect(commandForHint({ tool: "stacklens_get_product", args: { catalog_type: "vendor", slug: "hubspot" } })).toBe("stacklens products get vendor hubspot");
    expect(commandForHint({ tool: "stacklens_unlock_company", args: { company_slug: "acme" } })).toBe("stacklens companies unlock acme");
    expect(commandForHint({ tool: "stacklens_no_such_tool", args: {} })).toBeUndefined();
  });
  it("tool names in server messages become commands", () => {
    expect(humanizeToolNames('No technology with slug "x". Find the slug with `stacklens_search`.')).toBe('No technology with slug "x". Find the slug with `stacklens search`.');
    expect(humanizeToolNames("it cannot run stacklens_quote_technographics.")).toBe("it cannot run `stacklens technographics quote`.");
  });
});

describe("the key line for agents in the shell profile", () => {
  const home = () => mkdtempSync(join(tmpdir(), "sl-prof-"));
  it("zsh: ~/.zshrc, a command and never the key, written once", () => {
    const h = home();
    const env = { HOME: h, SHELL: "/bin/zsh" };
    writeFileSync(join(h, ".zshrc"), "export PATH=\"$HOME/.local/bin:$PATH\"");
    expect(addKeyToProfile(env)).toEqual({ file: join(h, ".zshrc"), already: false });
    expect(addKeyToProfile(env)).toEqual({ file: join(h, ".zshrc"), already: true });
    const text = readFileSync(join(h, ".zshrc"), "utf8");
    expect(text.match(/STACKLENS_API_KEY=/g)).toHaveLength(1);
    expect(text).toContain('export STACKLENS_API_KEY="$(stacklens auth token 2>/dev/null)"');
    expect(text).not.toMatch(/sk_live_|sl_/);
    expect(text.startsWith('export PATH="$HOME/.local/bin:$PATH"\n')).toBe(true);
  });
  it("fish gets fish syntax; an unknown shell gets ~/.profile", () => {
    const h = home();
    expect(shellProfile({ HOME: h, SHELL: "/usr/bin/fish" })?.line).toMatch(/^command -q stacklens; and set -gx STACKLENS_API_KEY/);
    expect(shellProfile({ HOME: h, SHELL: "/bin/dash" })?.file).toBe(join(h, ".profile"));
    expect(existsSync(join(h, ".profile"))).toBe(false);
  });
});

describe("a terminal that cannot be read", () => {
  afterEach(() => vi.resetModules());
  it("after the first failure every question takes its default at once, and says so", async () => {
    const p = await import("../src/prompt.js");
    p.markStdinBroken();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const said: string[] = [];
    try {
      expect(await p.askYesNo("  Connect?", true, () => void said.push("default"))).toBe(true);
      // A caller that writes files answers for itself: "no" (Mac QA 0.1.7).
      expect(await p.askYesNo("  Connect?", true, () => false)).toBe(false);
      expect(await p.askYesNo("Spend 10 credits?", false)).toBe(false);
    } finally {
      write.mockRestore();
    }
    expect(said).toEqual(["default"]);
  });
});

describe("through the real command path", () => {
  it("`companies search --country DE` sends Germany", async () => {
    const calls: Call[] = [];
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const r = await run(["companies", "search", "--country", "DE", "--json"], { env, fetchImpl: fakeFetch({ stacklens_search_companies: { data: [], total: 0 } }, calls) });
    expect(r.code).toBe(0);
    expect(calls.find((c) => c.tool === "stacklens_search_companies")?.args).toMatchObject({ country: "Germany" });
  });
  it("a terminal error names the command, not the MCP tool", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({ stacklens_get_product: { error: { code: "product_not_found", type: "not_found", message: "No software with slug \"x\". Find it with `stacklens_find_product`." } } });
    const r = await run(["products", "get", "software", "x"], { env, fetchImpl: f, term: ttyTerm() });
    expect(r.code).not.toBe(0);
    expect(stripAnsi(r.err)).toContain("`stacklens products find`");
    expect(r.err).not.toContain("stacklens_find_product");
  });
  it("init --yes --json also puts the key line in the shell profile", async () => {
    const h = mkdtempSync(join(tmpdir(), "sl-init-")); // never the real home: init writes agent configs and the profile
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv", SHELL: "/bin/zsh", HOME: h, USERPROFILE: h });
    const r = await run(["init", "--agent", "cursor", "--yes", "--json", "--skip-auth"], { env, fetchImpl: fakeFetch({}) });
    const j = JSON.parse(r.out);
    expect(j.env_profile).toMatchObject({ added: true });
    expect(j.env_profile.file).toBe(join(h, ".zshrc"));
    expect(readFileSync(j.env_profile.file, "utf8")).toContain("STACKLENS_API_KEY=");
  });
});

describe("0.1.3 QA round (TASK-4062)", () => {
  it("a 404 whose body is not a JSON-RPC error says the status, not an empty Error", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = (async () => new Response(JSON.stringify({ error: "not_in_stub" }), { status: 404, headers: { "content-type": "application/json" } })) as typeof fetch;
    const r = await run(["search", "hubspot", "--json"], { env, fetchImpl: f });
    const j = JSON.parse(r.out);
    expect(j.error.message).toContain("does not answer like the Stacklens API (404)"); // 0.1.11: the address, not "Server answered 404."
  });
  it("JSON errors name commands too: an agent of the CLI runs commands, not MCP tools", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({ stacklens_get_company: { error: { code: "scope_not_granted", type: "auth", message: 'This API key does not carry the "unlock" scope, so it cannot run stacklens_unlock_company.' } } });
    const r = await run(["companies", "get", "stripe", "--json"], { env, fetchImpl: f });
    const j = JSON.parse(r.out);
    expect(j.error.message).toContain("`stacklens companies unlock`");
    expect(j.error.message).not.toContain("stacklens_unlock_company");
  });
  it("the request id is its own line, not glued to the hint", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({ stacklens_search_companies: { error: { code: "invalid_parameter", type: "invalid_request", message: 'No software with slug "x" (uses).' }, request_id: "req_1" } });
    const r = await run(["companies", "search", "--uses", "software:x"], { env, fetchImpl: f, term: ttyTerm() });
    const lines = stripAnsi(r.err).split("\n");
    expect(lines.some((l) => /^Request id: req_1$/.test(l.trim()))).toBe(true);
  });
  it("auth --help, mcp --help and skill --help list their own commands", async () => {
    for (const g of ["auth", "mcp", "skill"]) {
      const r = await run([g, "--help"]);
      expect(r.out, g).toContain(`stacklens ${g} `);
      expect(r.out.split("\n").every((l) => !l.trim() || l.includes(`stacklens ${g}`)), g).toBe(true);
    }
  });
  it("a long locked note wraps to the terminal width", () => {
    const note = "Only the top 10 technologies by score are shown. " .repeat(6).trim();
    const out = stripAnsi(formatOutput(shape({ data: [{ product_name: "Python" }], total: 99, locked: true, locked_note: note }), { format: "table", term: ttyTerm({ columns: 60 }) }));
    expect(out.split("\n").every((l) => l.length <= 60)).toBe(true);
    expect(out.replace(/\s+/g, " ")).toContain(note);
  });
  it("an unknown country warns; a lower-case name is fixed silently", async () => {
    const calls: Call[] = [];
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({ stacklens_search_companies: { data: [], total: 0 } }, calls);
    const a = await run(["companies", "search", "--country", "Narnia", "--json"], { env, fetchImpl: f });
    expect(a.err).toContain('"Narnia" is not a country name');
    JSON.parse(a.out);
    const b = await run(["companies", "search", "--country", "germany", "--json"], { env, fetchImpl: f });
    expect(b.err).not.toContain("Warning");
    expect(calls.at(-1)?.args).toMatchObject({ country: "Germany" });
  });
});

describe("0.1.4 QA round (TASK-4063)", () => {
  it("docs read and docs method help examples are real pages and methods", async () => {
    const calls: Call[] = [];
    const f = fakeFetch({ get_page: { path: "/api/errors" }, get_api_method: { name: "GET /v1/catalog/categories" } }, calls);
    for (const [cmd, want] of [["read", "/api/errors"], ["method", "GET /v1/catalog/categories"]] as const) {
      const h = await run(["docs", cmd, "--help"]);
      expect(h.out, cmd).toContain(want);
      expect(h.out).not.toContain("/api/overview");
      expect(h.out).not.toContain("Q1 targets");
      // 0.1.6: the help names the CLI command, never the agent's tool name (QA 0.1.5 leftover).
      expect(h.out.replace(/tool: \w+/, "")).not.toMatch(/\b(list_api_methods|get_api_method|list_pages|get_page|search_docs)\b/);
    }
    const r = await run(["docs", "method", "GET /v1/catalog/categories", "--json"], { fetchImpl: f });
    expect(r.code).toBe(0);
    expect(calls.at(-1)?.args).toMatchObject({ name: "GET /v1/catalog/categories" });
  });
  it("docs tool names become commands", () => {
    expect(humanizeToolNames("Call list_pages for every page and its path, or search_docs to find it.")).toBe(
      "Call `stacklens docs pages` for every page and its path, or `stacklens docs search` to find it.",
    );
  });
  it("the locked note names the command, not the MCP tool", () => {
    const out = stripAnsi(formatOutput(shape({ data: [{ product_name: "Python" }], total: 99, locked: true, locked_note: "`stacklens_unlock_company` reveals it." }), { format: "table", term: ttyTerm() }));
    expect(out).toContain("`stacklens companies unlock` reveals it.");
  });
  it("buy without the unlock permission says it cannot buy, not that it cannot quote", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({ stacklens_quote_technographics: { error: { code: "scope_not_granted", type: "auth", message: 'This API key does not carry the "unlock" scope, so it cannot run stacklens_quote_technographics.' } } });
    const r = await run(["technographics", "buy", "software:hubspot-crm", "--no-input", "--json"], { env, fetchImpl: f });
    const j = JSON.parse(r.out);
    expect(j.error.message).toContain("cannot buy technographics");
    expect(j.error.message).not.toContain("quote");
    expect(r.code).toBe(4);
  });
  it("--all keeps the rows it fetched when a later page is refused, and the exit code says so", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({
      stacklens_search_companies: (a: Record<string, unknown>) =>
        a.page === 2
          ? { error: { code: "row_budget_exhausted", type: "rate_limit", message: "Daily row budget is used up." } }
          : { data: [{ name: "A" }, { name: "B" }], total: 9, has_more: true, page: 1 },
    });
    const r = await run(["companies", "search", "--country", "Germany", "--all", "--json"], { env, fetchImpl: f });
    const j = JSON.parse(r.out);
    expect(j.data.map((x: { name: string }) => x.name)).toEqual(["A", "B"]);
    expect(j._meta.incomplete.code).toBe("row_budget_exhausted");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Stopped after 2 rows");
  });
});

describe("0.1.6 Mac QA round (TASK-4067)", () => {
  it("no --help names an agent tool outside its `tool:` line, and no flag text is cut mid-word", async () => {
    const bad: string[] = [];
    for (const cmd of COMMANDS) {
      const h = await run([...cmd.path, "--help"]);
      for (const line of stripAnsi(h.out).split("\n")) {
        if (/tool: \w+/.test(line)) continue;
        if (/\bstacklens_[a-z_]+\b/.test(line)) bad.push(`${cmd.path.join(" ")}: ${line.trim().slice(0, 90)}`);
        if (/\S …$|\w…$/.test(line.trim()) && !/<[^>]*…>/.test(line)) bad.push(`${cmd.path.join(" ")} cut: ${line.trim().slice(-40)}`);
        if (/\*\*/.test(line)) bad.push(`${cmd.path.join(" ")} markdown: ${line.trim().slice(0, 60)}`);
      }
    }
    expect(bad).toEqual([]);
  });
  it("a quote table leads with the price; rows without a slug lead with their id", () => {
    expect(columnsOf([{ quote_token: "q", matching_company_count: 5, unique_company_count: 5, truncated: false, credits_required: 5, balance_after: 9 }]).slice(0, 2)).toEqual(["credits_required", "unique_company_count"]);
    expect(columnsOf([{ name: "d", status: "paused", id: "ceeb277a", data_sources: ["job_postings"] }]).slice(0, 2)).toEqual(["name", "id"]);
    expect(columnsOf([{ name: "Acme", slug: "acme", id: 7 }]).indexOf("id")).toBeGreaterThan(1);
  });
  it("a hint that repeats the message's command is dropped; the request id stays", () => {
    expect(dropRepeatedHint("No company \"x\". Find it with `stacklens companies search`.", "Find the slug with `stacklens companies search <name>`.\nRequest id: r1")).toBe("Request id: r1");
    expect(dropRepeatedHint("No company \"x\".", "Find the slug with `stacklens companies search <name>`.")).toBe("Find the slug with `stacklens companies search <name>`.");
  });
  it("a fraction in a table cell is rounded; JSON is not touched", () => {
    expect(summarize(0.9958183856812262)).toBe("0.9958");
    expect(summarize(12345)).toBe("12,345");
  });
  it("a refused connection reads as words, not the runtime's text", () => {
    expect(netReason(new Error("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"))).toBe("the connection was refused");
    expect(netReason(Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }))).toBe("the address does not resolve");
  });
});

describe("0.1.7 Mac QA round (TASK-4068)", () => {
  it("NO_COLOR takes away colour, not the table; an empty NO_COLOR is ignored", async () => {
    const { detectTerm } = await import("../src/term.js");
    const tty = { isTTY: true, columns: 80 };
    const on = detectTerm({ env: { NO_COLOR: "1" }, stdout: tty, stderr: tty, stdin: tty });
    expect(on).toMatchObject({ pretty: true, color: false });
    const empty = detectTerm({ env: { NO_COLOR: "" }, stdout: tty, stderr: tty, stdin: tty });
    expect(empty).toMatchObject({ pretty: true, color: true });
    expect(detectTerm({ env: { TERM: "dumb" }, stdout: tty, stderr: tty, stdin: tty }).pretty).toBe(false);
  });
  it("help text: no Markdown bold, argument names spelled as this command's flags", async () => {
    const { helpText } = await import("../src/help.js");
    expect(helpText("**Start here** with employees_min, `uses` and name.", { employees_min: "employees-min", uses: "uses", name: "name" })).toBe(
      "Start here with `--employees-min`, `--uses` and name.",
    );
  });
  it("the more-columns note keeps its way out on a narrow terminal", async () => {
    const { renderTable } = await import("../src/output.js");
    const row = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`column_number_${i}`, "value value"]));
    const out = renderTable([row], { ...pipeTerm(), columns: 60 } as never);
    expect(out.replace(/\n/g, " ")).toMatch(/See them with --select or -o json\./);
  });
  it("numbers from 1 000 get separators, years do not", async () => {
    const { summarize } = await import("../src/output.js");
    expect([1285, 7122, 999, 1998, 2026, 909229].map((n) => summarize(n))).toEqual(["1,285", "7,122", "999", "1998", "2026", "909,229"]);
  });
  it("the sign-in code is shown as typed, so it copies in one piece", () => {
    const src = readFileSync(join(__dirname, "../src/login.ts"), "utf8");
    expect(src).toMatch(/const big = code\.user_code;/);
  });
  it("the scope hint names the approval page's checkbox", async () => {
    const { scopeHint } = await import("../src/run.js");
    expect(scopeHint("unlock")).toBe('Run `stacklens login` again and, on the approval page, tick "Unlock companies".');
  });
});

describe("0.1.7 Mac QA round 2 (TASK-4068)", () => {
  it("a format named with -o wins over machine mode for commands that print their own summary", async () => {
    const { printsJson } = await import("../src/context.js");
    expect(printsJson({ machine: true, g: {} as never })).toBe(true);
    expect(printsJson({ machine: true, g: { output: "json" } as never })).toBe(true);
    expect(printsJson({ machine: true, g: { output: "table" } as never })).toBe(false);
    expect(printsJson({ machine: false, g: {} as never })).toBe(false);
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const table = await run(["auth", "status", "-o", "table"], { env });
    expect(table.out.trim().startsWith("{")).toBe(false);
    expect(table.out).toContain("from");
    const json = await run(["auth", "status"], { env });
    expect(JSON.parse(json.out).key).toBeTruthy();
  });
  it("docs hits that share a title are told apart by their heading, which comes second", () => {
    const rows = [
      { path: "/api/rate-limits", anchor: "", title: "Rate limits", heading: "Rate limits", portal: "api" },
      { path: "/api/rate-limits", anchor: "rows-per-day", title: "Rate limits", heading: "Rows per day", portal: "api" },
    ];
    expect(columnsOf(rows).slice(0, 2)).toEqual(["title", "heading"]);
  });
  it("an object cell names its keys without braces", () => {
    expect(summarize({ job_postings: { country_en: ["Germany"], function: ["eng"] , seniority: ["senior"], extra: 1 } })).toBe("job_postings");
    expect(summarize({ a: { x: 1 }, b: { y: 2 }, c: { z: 3 }, d: { w: 4 } })).toBe("a, b, c, …");
  });
  it("a used-up row budget is said once, and the hint says what to do", async () => {
    const env = tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
    const f = fakeFetch({
      stacklens_search_companies: () => ({
        error: { code: "row_budget_exhausted", type: "rate_limit", message: "Daily row budget of 900 is used up. It resets at 00:00 UTC." },
      }),
    });
    const r = await run(["companies", "search", "--country", "Germany"], { env, fetchImpl: f, term: ttyTerm() });
    expect(stripAnsi(r.err).match(/used up/g)?.length).toBe(1);
    expect(r.err).toContain("--limit");
  });
  it("a hint whose argument is a scope object is written as its word, never [object Object] (dev e2e)", () => {
    expect(commandForHint({ tool: "stacklens_quote_technographics", args: { scopes: [{ catalog_type: "vendor", slug: "hubspot" }] } })).toBe(
      "stacklens technographics quote vendor:hubspot",
    );
    const any = commandForHint({ tool: "stacklens_quote_technographics", args: { scopes: [{ weird: 1 }] } });
    expect(any ?? "").not.toContain("[object Object]");
  });
  it("every rule example in help is a versioned rule the server accepts (dev e2e: `{\"any\":…}` was refused)", () => {
    for (const c of COMMANDS) for (const e of c.examples ?? []) {
      const m = e.match(/--rule '([^']+)'/);
      if (m) expect(JSON.parse(m[1]!)).toMatchObject({ version: 1, root: expect.any(Object) });
    }
  });
  it("Ctrl+C while the sign-in waits, or at a question, always ends with 130 and a line break", () => {
    const login = readFileSync(join(__dirname, "../src/login.ts"), "utf8");
    expect(login).toMatch(/process\.on\("SIGINT", interrupted\)/);
    expect(login).toMatch(/process\.off\("SIGINT", interrupted\)/);
    // The interface is not closed in the Enter callback: that left a window where Ctrl+C was lost.
    expect(login).not.toMatch(/openBrowser\(link, ctx\.env\);\s*rl\?\.close\(\)/);
    const prompt = readFileSync(join(__dirname, "../src/prompt.ts"), "utf8");
    expect(prompt).toMatch(/process\.on\("SIGINT", interrupted\)/);
    expect(prompt).toMatch(/process\.off\("SIGINT", interrupted\)/);
  });
});
