import { describe, expect, it } from "vitest";
import { saveProfile } from "../src/config.js";
import { fakeFetch, run, tmpEnv, ttyTerm, type Call } from "./helpers.js";

function loggedIn() {
  const env = tmpEnv();
  saveProfile("default", { api_key: "sl_testtesttesttesttest", api_url: "http://fake", scopes: ["read", "unlock", "signals"] }, env);
  return env;
}

const unlockTool = (args: Record<string, unknown>) =>
  args.dry_run
    ? { data: { would_unlock_ids: args.companies, would_charge_credits: (args.companies as string[]).length, balance_after: 98, insufficient: false }, usage: { credits_charged: 0, credits_balance: 100 } }
    : { data: { unlocked_ids: args.companies }, usage: { credits_charged: (args.companies as string[]).length, credits_balance: 98 } };

describe("spending", () => {
  it("no TTY and no --yes: prices, then refuses with exit 4 naming --yes; nothing is charged", async () => {
    const calls: Call[] = [];
    const r = await run(["companies", "unlock", "stripe", "notion-so"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls) });
    expect(r.code).toBe(4);
    const e = JSON.parse(r.out).error;
    expect(e).toMatchObject({ code: "confirmation_required", exit_code: 4, consent_flags: ["--yes", "--max-credits"], price: { credits: 2, companies: 2 } });
    expect(e.next_step).toMatch(/--max-credits 2/);
    expect(r.err).toBe("");
    expect(calls.filter((c) => c.tool === "stacklens_unlock_company").map((c) => c.args?.dry_run)).toEqual([true]);
  });
  it("no TTY: --max-credits N alone is consent when the price is within N", async () => {
    const calls: Call[] = [];
    const r = await run(["companies", "unlock", "stripe", "notion-so", "--max-credits", "2"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls) });
    expect(r.code).toBe(0);
    expect(calls.map((c) => c.args?.dry_run)).toEqual([true, undefined]);
    expect(JSON.parse(r.out)._meta).toMatchObject({ credits_charged: 2 });
  });
  it("no TTY: an irreversible action is NOT consented by --max-credits", async () => {
    const r = await run(["webhooks", "delete", "wh_1", "--max-credits", "100"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_manage_webhooks: { data: {} } }) });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out).error.consent_flags).toEqual(["--yes"]);
  });
  it("technographics buy without consent returns the quote, and --quote-token --yes buys exactly it", async () => {
    const calls: Call[] = [];
    const f = fakeFetch({
      stacklens_quote_technographics: { data: [{ quote_token: "qt_7", credits_required: 40, unique_company_count: 40, balance: 100, balance_after: 60 }] },
      stacklens_buy_technographics: { data: [{ unlocked: 40 }], usage: { credits_charged: 40, credits_balance: 60 } },
    }, calls);
    const r1 = await run(["technographics", "buy", "software:hubspot-crm"], { env: loggedIn(), fetchImpl: f });
    expect(r1.code).toBe(4);
    const e = JSON.parse(r1.out).error;
    expect(e.quote).toMatchObject({ quote_token: "qt_7", credits_required: 40, balance_after: 60 });
    expect(e.next_step).toContain("--quote-token qt_7 --yes");
    const r2 = await run(["technographics", "buy", "--quote-token", "qt_7", "--yes", "--idempotency-key", "k1"], { env: loggedIn(), fetchImpl: f });
    expect(r2.code).toBe(0);
    expect(calls.at(-1)).toMatchObject({ tool: "stacklens_buy_technographics", args: { quote_token: "qt_7", idempotency_key: "k1" } });
  });
  it("a brought quote token cannot be consented by --max-credits (its price is unknown to the CLI)", async () => {
    const calls: Call[] = [];
    const r = await run(["technographics", "buy", "--quote-token", "qt_7", "--max-credits", "50"], { env: loggedIn(), fetchImpl: fakeFetch({}, calls) });
    expect(r.code).toBe(4);
    expect(calls).toHaveLength(0);
  });
  it("--yes spends; the JSON carries _meta with the charge", async () => {
    const calls: Call[] = [];
    const r = await run(["companies", "unlock", "stripe", "notion-so", "--yes", "-q"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls) });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)._meta).toMatchObject({ credits_charged: 2, credits_balance: 98 });
    expect(calls.map((c) => c.args?.dry_run)).toEqual([true, undefined]);
    expect(calls[0]!.auth).toBe("Bearer sl_testtesttesttesttest");
  });
  it("--max-credits below the price → exit 8 before any spend", async () => {
    const calls: Call[] = [];
    const r = await run(["companies", "unlock", "a", "b", "c", "--yes", "--max-credits", "2"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls) });
    expect(r.code).toBe(8);
    expect(calls).toHaveLength(1);
  });
  it("TTY: the question is asked; declining is exit 4 and nothing is spent", async () => {
    const calls: Call[] = [];
    const questions: string[] = [];
    const r = await run(["companies", "unlock", "stripe"], {
      env: loggedIn(), term: ttyTerm(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls),
      confirm: async (q) => { questions.push(q); return false; },
    });
    expect(r.code).toBe(4);
    expect(questions[0]).toMatch(/Unlock 1 company for 1 credit/);
    expect(calls).toHaveLength(1);
  });
  it("TTY: a spend prints the credits line on stderr", async () => {
    const r = await run(["companies", "unlock", "stripe"], {
      env: loggedIn(), term: ttyTerm(), fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }), confirm: async () => true,
    });
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/Spent 1 credit · 98 left/);
  });
  it("technographics buy: quote first, then buy with the token and an idempotency key", async () => {
    const calls: Call[] = [];
    const f = fakeFetch({
      stacklens_quote_technographics: { data: [{ quote_token: "qt_1", credits_required: 40, unique_company_count: 40, balance: 100, balance_after: 60, insufficient: false }] },
      stacklens_buy_technographics: { data: [{ unlocked: 40 }], usage: { credits_charged: 40, credits_balance: 60 } },
    }, calls);
    const r = await run(["technographics", "buy", "software:hubspot-crm", "--filters", "country=Germany", "--yes", "--max-credits", "50"], { env: loggedIn(), fetchImpl: f });
    expect(r.code).toBe(0);
    expect(calls.map((c) => c.tool)).toEqual(["stacklens_quote_technographics", "stacklens_buy_technographics"]);
    expect(calls[0]!.args).toEqual({ scopes: [{ catalog_type: "software", slug: "hubspot-crm" }], filters: { country: "Germany" } });
    expect(calls[1]!.args).toMatchObject({ quote_token: "qt_1" });
    expect(String(calls[1]!.args!.idempotency_key)).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("technographics buy over budget → exit 8, never buys", async () => {
    const calls: Call[] = [];
    const f = fakeFetch({ stacklens_quote_technographics: { data: [{ quote_token: "qt_1", credits_required: 400 }] } }, calls);
    const r = await run(["technographics", "buy", "software:x", "--yes", "--max-credits", "50"], { env: loggedIn(), fetchImpl: f });
    expect(r.code).toBe(8);
    expect(calls.map((c) => c.tool)).toEqual(["stacklens_quote_technographics"]);
  });
  it("a detector with --max-credits must carry a total cap", async () => {
    const r = await run(["detectors", "create", "--name", "x", "--run-mode", "live", "--rule", '{"any":["x"]}', "--yes", "--max-credits", "100"], { env: loggedIn(), fetchImpl: fakeFetch({}) });
    expect(r.code).toBe(8);
    expect(JSON.parse(r.out).error.next_step).toMatch(/--total-cap 100/);
  });
  it("irreversible actions need --yes without a TTY", async () => {
    const r = await run(["webhooks", "delete", "wh_1"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_manage_webhooks: { data: {} } }) });
    expect(r.code).toBe(4);
  });
  it("--dry-run on a spend makes no network call at all", async () => {
    const r = await run(["companies", "unlock", "stripe", "--dry-run"], { env: loggedIn() });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ dry_run: true, risk: "spend" });
  });
  it("reads are free and need no confirmation", async () => {
    const r = await run(["companies", "get", "stripe"], { env: loggedIn(), fetchImpl: fakeFetch({ stacklens_get_company: { data: { name: "Stripe" } } }) });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).data.name).toBe("Stripe");
  });
  it("API errors map to exit codes and a next step", async () => {
    const r = await run(["companies", "get", "nope"], {
      env: loggedIn(), fetchImpl: fakeFetch({ stacklens_get_company: { error: { code: "company_not_found", type: "not_found", message: "No company nope." }, request_id: "req_9" } }),
    });
    expect(r.code).toBe(2);
    const e = JSON.parse(r.out).error;
    expect(e).toMatchObject({ code: "company_not_found", message: "No company nope.", request_id: "req_9", exit_code: 2 });
    expect(e.next_step).toMatch(/companies search/);
    expect(e.next_step).not.toMatch(/Request id/);
    expect(e.request_id).toBe("req_9"); // the id has its own field (Mac QA 0.1.11)
  });
  it("in a terminal the same error is text on stderr, stdout stays empty", async () => {
    const r = await run(["companies", "get", "nope"], {
      env: loggedIn(), term: ttyTerm(), fetchImpl: fakeFetch({ stacklens_get_company: { error: { code: "company_not_found", type: "not_found", message: "No company nope." } } }),
    });
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.err).toMatch(/Error: No company nope/);
  });
  it("not logged in → exit 3 before any call", async () => {
    const r = await run(["companies", "get", "stripe"]);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "not_authenticated", exit_code: 3 });
  });
  it("a refused key names where it came from (environment vs profile)", async () => {
    const refuse = (async () => new Response("{}", { status: 401 })) as typeof fetch;
    const env = { ...tmpEnv(), STACKLENS_API_KEY: "sl_envenvenvenvenvenv" };
    const r1 = await run(["companies", "get", "stripe"], { env, fetchImpl: refuse });
    expect(r1.code).toBe(3);
    expect(JSON.parse(r1.out).error.message).toMatch(/STACKLENS_API_KEY \(environment\)/);
    const r2 = await run(["companies", "get", "stripe"], { env: loggedIn(), fetchImpl: refuse });
    expect(JSON.parse(r2.out).error.message).toMatch(/profile "default" in .*config\.json/);
  });
  it("a refused key may have expired: exit 3, next step `stacklens login`", async () => {
    const r = await run(["companies", "get", "stripe"], { env: loggedIn(), fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch });
    expect(r.code).toBe(3);
    const e = JSON.parse(r.out).error;
    expect(e.message).toMatch(/may have expired or been revoked/);
    expect(e.next_step).toMatch(/stacklens login/);
  });
  it("a spend with a read-only key: exit 4, approve a new key with the unlock permission", async () => {
    const f = fakeFetch({
      stacklens_unlock_company: (a: Record<string, unknown>) =>
        a.dry_run ? unlockTool(a) : { error: { code: "scope_not_granted", type: "auth", message: "This key lacks the unlock scope." } },
    });
    const r = await run(["companies", "unlock", "stripe", "--yes"], { env: loggedIn(), fetchImpl: f });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "scope_not_granted", next_step: expect.stringMatching(/stacklens login.*tick "Unlock companies"/) });
  });
  it("a server validation error points at the lookup command", async () => {
    const r = await run(["companies", "search", "--country", "Germny"], {
      env: loggedIn(), fetchImpl: fakeFetch({ stacklens_search_companies: { error: { code: "invalid_parameter", type: "invalid_request", message: "Unknown country 'Germny'." } } }),
    });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).error.next_step).toMatch(/stacklens catalog locations --q/);
  });
});

describe("pagination", () => {
  it("--all follows pages up to --max-rows and reports progress", async () => {
    const calls: Call[] = [];
    const f = fakeFetch({
      stacklens_search_companies: (a: Record<string, unknown>) => ({ data: Array.from({ length: 2 }, (_, i) => ({ name: `c${a.page}-${i}` })), total: 10, has_more: (a.page as number) < 5, page: a.page }),
    }, calls);
    const r = await run(["companies", "search", "x", "--all", "--max-rows", "5"], { env: loggedIn(), fetchImpl: f });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.data).toHaveLength(5);
    expect(j._meta).toMatchObject({ pages: 3, truncated_at: 5 });
    expect(calls.map((c) => c.args?.page)).toEqual([1, 2, 3]);
  });
  it("--all follows next_cursor for cursor tools", async () => {
    const f = fakeFetch({
      stacklens_get_download: (a: Record<string, unknown>) => (a.cursor ? { data: [{ id: 2 }], has_more: false, next_cursor: null } : { data: [{ id: 1 }], has_more: true, next_cursor: "c2" }),
    });
    const r = await run(["downloads", "list", "--all"], { env: loggedIn(), fetchImpl: f });
    expect(JSON.parse(r.out).data.map((d: { id: number }) => d.id)).toEqual([1, 2]);
  });
});

describe("a read-only key is refused before the price (TASK-4067)", () => {
  const readOnly = () => {
    const env = tmpEnv();
    saveProfile("default", { api_key: "sl_testtesttesttesttest", api_url: "http://fake", scopes: ["read"] }, env);
    return env;
  };
  it("companies unlock: exit 4 scope_not_granted, no dry run, no question", async () => {
    const calls: Call[] = [];
    const asked: string[] = [];
    const r = await run(["companies", "unlock", "stripe"], {
      env: readOnly(), term: ttyTerm(), confirm: async (q) => (asked.push(q), true),
      fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls),
    });
    expect(r.code).toBe(4);
    expect(asked).toEqual([]);
    expect(calls.filter((c) => c.tool === "stacklens_unlock_company")).toHaveLength(0);
    expect(r.err).toMatch(/does not carry the "unlock" permission/);
    expect(r.err).toMatch(/stacklens login/);
  });
  it("technographics buy: refused before the quote", async () => {
    const calls: Call[] = [];
    const r = await run(["technographics", "buy", "software:hubspot-crm", "--json"], { env: readOnly(), fetchImpl: fakeFetch({}, calls) });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out).error).toMatchObject({ code: "scope_not_granted", required_scope: "unlock" });
    expect(calls.filter((c) => c.method === "tools/call")).toHaveLength(0);
  });
  it("an env key is asked once; a read answer refuses, no answer keeps the old path", async () => {
    const env = { ...tmpEnv(), STACKLENS_API_KEY: "sl_envenvenvenvenvenv", STACKLENS_API_URL: "http://fake" };
    const calls: Call[] = [];
    const r = await run(["companies", "unlock", "stripe", "--json"], {
      env, fetchImpl: fakeFetch({ stacklens_diagnose_access: { data: { key: { scopes: ["read"] } } }, stacklens_unlock_company: unlockTool }, calls),
    });
    expect(r.code).toBe(4);
    expect(JSON.parse(r.out).error.code).toBe("scope_not_granted");
    expect(calls.filter((c) => c.method === "tools/call").map((c) => c.tool)).toEqual(["stacklens_diagnose_access"]);
    const calls2: Call[] = [];
    const r2 = await run(["companies", "unlock", "stripe", "--json"], { env, fetchImpl: fakeFetch({ stacklens_unlock_company: unlockTool }, calls2) });
    expect(JSON.parse(r2.out).error.code).toBe("confirmation_required");
  });
});


describe("login --with-key reads the key's scopes where the server puts them (TASK-4067)", () => {
  it("data.key.scopes → saved and printed", async () => {
    const r = await run(["login", "--with-key", "--json"], {
      env: tmpEnv(), stdin: "sl_testtesttesttesttest\n",
      fetchImpl: fakeFetch({ stacklens_diagnose_access: (a: Record<string, unknown>) => (a.what === "account" ? { data: { team: { id: "t", name: "T" }, key: { scopes: ["read"] } } } : { error: { code: "scope_not_granted", message: "admin" } }) }),
    });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).scopes).toEqual(["read"]);
  });
});
