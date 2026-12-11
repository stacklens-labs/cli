/**
 * Findings of the third macOS QA run (0.1.8, 11.12.2026, TASK-4084), one test per finding that code can hold.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pollForGrant } from "../src/auth.js";
import { COMMANDS, humanizeToolNames, setCurrentCommand } from "../src/commands.js";
import { apiError, scopeHint } from "../src/errors.js";
import { appliesTo, commandHelp, helpText } from "../src/help.js";
import { csvCell, renderTable } from "../src/output.js";
import { ask, markStdinBroken, setSyncReader } from "../src/prompt.js";
import { confirmReason, serverPreviews, toolFor } from "../src/run.js";
import { stripAnsi } from "../src/term.js";
import { fakeFetch, pipeTerm, run, tmpEnv, ttyTerm, type Call } from "./helpers.js";

const key = () => tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
const file = (name: string, text: string) => {
  const p = join(mkdtempSync(join(process.env.TEST_TMP ?? tmpdir(), "slqa-")), name);
  writeFileSync(p, text);
  return p;
};

afterEach(() => {
  setCurrentCommand(undefined);
  setSyncReader(undefined);
});

describe("0.1.8 Mac QA round (TASK-4084)", () => {
  it("F1: `lists create --dry-run` sends nothing; the server previews only the actions that honour dry_run", async () => {
    expect(serverPreviews("stacklens_manage_company_lists", { action: "create" }, true)).toBe(false);
    expect(serverPreviews("stacklens_manage_company_lists", { action: "accept_all" }, true)).toBe(true);
    expect(serverPreviews("stacklens_unlock_company", {}, true)).toBe(false);
    expect(serverPreviews("stacklens_some_newer_tool", {}, true)).toBe(false);
    const calls: Call[] = [];
    const f = fakeFetch({ stacklens_manage_company_lists: () => ({ data: { id: "made-anyway" }, created: true }) }, calls);
    const r = await run(["lists", "create", "zz-qa-dry", "--rows", "stripe.com", "--dry-run"], { env: key(), fetchImpl: f });
    expect(calls.filter((c) => c.method === "tools/call")).toEqual([]);
    expect(JSON.parse(r.out)).toMatchObject({ dry_run: true, tool: "stacklens_manage_company_lists" });
  });

  it("F2: `--rows @file` is the list in the file: a JSON array, or one value per line", async () => {
    let sent: unknown;
    const f = fakeFetch({ stacklens_manage_company_lists: (a: Record<string, unknown>) => ((sent = a.rows), { data: { id: "l1" } }) });
    const arr = file("rows.json", '[{"website":"stripe.com"},{"website":"siemens.com"}]');
    await run(["lists", "create", "zz-qa", "--rows", `@${arr}`, "--primary-key", "website"], { env: key(), fetchImpl: f });
    expect(sent).toEqual([{ website: "stripe.com" }, { website: "siemens.com" }]);
    const lines = file("rows.txt", "stripe.com\n\nsiemens.com\r\n");
    await run(["lists", "create", "zz-qa", "--rows", `@${lines}`], { env: key(), fetchImpl: f });
    expect(sent).toEqual(["stripe.com", "siemens.com"]);
  });

  it("F3: a question names the command typed and the true reason; archive says how to undo it", async () => {
    const tableArchive = COMMANDS.find((c) => c.path.join(" ") === "tables archive")!;
    expect(confirmReason(tableArchive.tool, { action: "archive" })).toBe("You can undo it with `stacklens tables unarchive`.");
    expect(confirmReason("stacklens_manage_webhooks", { action: "test" })).toContain("test event");
    expect(confirmReason("stacklens_manage_webhooks", { action: "delete" })).toContain("cannot be turned back on");
    expect(confirmReason("stacklens_manage_team", { action: "invite" })).toContain("emails");
    expect(confirmReason("stacklens_newer_tool", { action: "frobnicate" })).toBe("");
    const questions: string[] = [];
    const r = await run(["tables", "archive", "0a30ba66-355c-4d97-bc76-9db23cd9a527"], {
      env: key(), term: ttyTerm(), fetchImpl: fakeFetch({}), confirm: async (q) => (questions.push(stripAnsi(q)), false),
    });
    expect(questions[0]).toBe(
      "This will run `stacklens tables archive 0a30ba66-355c-4d97-bc76-9db23cd9a527`. You can undo it with `stacklens tables unarchive`. Continue?",
    );
    expect(questions[0]).not.toMatch(/manage_tables|cannot be undone/);
    expect(r.code).not.toBe(0);
  });

  it("F4: a 429 while waiting for approval is waited out, not fatal; a wait longer than the code says how long", async () => {
    let t = 0;
    const answers = [
      new Response(JSON.stringify({ error: "Too many requests. Please try again later." }), { status: 429, headers: { "retry-after": "20" } }),
      Response.json({ error: "authorization_pending" }, { status: 400 }),
      Response.json({ api_key: "sl_new", key_id: "k1", scopes: ["read"], team: { id: "t", name: "T" }, user: { email: "a@b.c" } }),
    ];
    const states: string[] = [];
    const grant = await pollForGrant("https://x", { device_code: "d", user_code: "U", verification_uri: "", expires_in: 900, interval: 5 }, {
      fetchImpl: (async () => answers.shift()!) as typeof fetch,
      sleep: async (ms) => void (t += ms),
      now: () => t,
      onPoll: (s) => states.push(s),
    });
    expect(grant.api_key).toBe("sl_new");
    expect(states[0]).toBe("rate_limited");
    expect(t).toBeGreaterThanOrEqual(25_000);
    await expect(
      pollForGrant("https://x", { device_code: "d", user_code: "U", verification_uri: "", expires_in: 60, interval: 5 }, {
        fetchImpl: (async () => new Response("{}", { status: 429, headers: { "retry-after": "3600" } })) as typeof fetch,
        sleep: async () => {},
        now: () => 0,
        immediate: true,
        human: true,
      }),
    ).rejects.toMatchObject({ cliCode: "rate_limited", hint: "Try again in 60 minutes: stacklens login" });
  });

  it("F4: a person is never told the agent's `--json` / `--complete` steps", async () => {
    const expired = pollForGrant("https://x", { device_code: "d", user_code: "U", verification_uri: "", expires_in: 900, interval: 5 }, {
      fetchImpl: (async () => Response.json({ error: "expired_token" }, { status: 400 })) as typeof fetch,
      sleep: async () => {}, now: () => 0, immediate: true, human: true,
    });
    await expect(expired).rejects.toMatchObject({ hint: "Run `stacklens login` again." });
  });

  it("F5: `doctor -o table` and `logout -o table` in a pipe print no JSON", async () => {
    const env = key();
    const out = await run(["logout", "-o", "table"], { env, term: pipeTerm() });
    expect(out.out.trim().startsWith("{")).toBe(false);
    expect(out.out).toContain("logged_out");
    const doc = await run(["doctor", "-o", "table"], { env, term: pipeTerm(), fetchImpl: fakeFetch({}) });
    expect(doc.out.trim().startsWith("{")).toBe(false);
  });

  it("F6: an error names the command that ran, and `admin` points to a key from the app", () => {
    setCurrentCommand(COMMANDS.find((c) => c.path.join(" ") === "team members"));
    expect(humanizeToolNames("so it cannot run stacklens_manage_team.")).toBe("so it cannot run `stacklens team members`.");
    expect(scopeHint("admin")).toContain("stacklens login --with-key");
    expect(scopeHint("admin")).not.toContain("tick");
    const e = apiError({
      code: "scope_not_granted",
      type: "auth",
      message: 'This API key does not carry the "admin" scope, so it cannot run stacklens_manage_team. Create a key with that scope, or use a read-only tool.',
    });
    expect(e.message).not.toContain("Create a key with that scope");
    expect(e.hint).toBe(scopeHint("admin"));
  });

  it("F7: a one-action command lists only its own flags and not the tool's text about every action", () => {
    expect(appliesTo("For `rename`.", "pause")).toBe(false);
    expect(appliesTo("For `create`, `add`, `replace`: rows.", "add")).toBe(true);
    expect(appliesTo("Any action: the id.", "pause")).toBe(true);
    const pause = COMMANDS.find((c) => c.path.join(" ") === "detectors pause")!;
    const h = stripAnsi(commandHelp(pause, pipeTerm(), tmpEnv(), toolFor(pause, tmpEnv())));
    expect(h).not.toMatch(/--rule|--terms|--signals|set_cap|"`--/);
    const cap = COMMANDS.find((c) => c.path.join(" ") === "detectors set-cap")!;
    const capHelp = stripAnsi(commandHelp(cap, pipeTerm(), tmpEnv(), toolFor(cap, tmpEnv())));
    expect(capHelp).toContain("--daily-cap");
    expect(capHelp).not.toContain("--rule");
  });

  it("F8: help spells a flag, never a field of the data, and names the action's command", () => {
    const flags = { employees_min: "employees-min", name: "name", row_id: "row-id", company_list_id: "company-list-id", matched_by: "matched-by" };
    expect(helpText("Use `employees_min` and `name`.", flags)).toBe("Use `--employees-min` and `--name`.");
    expect(helpText("`slug` (our own id), `linkedin`, `website`, `name`: which key", flags)).toBe("`slug` (our own id), `linkedin`, `website`, `name`: which key");
    expect(helpText("`row_id` values from the list.", flags)).toBe("`row_id` values from the list.");
    expect(helpText('clearing takes `"company_list_id": null`.', flags)).toBe('clearing takes `"company_list_id": null`.');
    expect(helpText("the row's `matched_by`.", flags)).toBe("the row's `matched_by`.");
    expect(humanizeToolNames("pick one with stacklens_manage_company_lists action `resolve`")).toBe(
      "pick one with `stacklens lists manage --action resolve`",
    );
  });

  it("F9: columns named in --select are all shown, narrowed rather than dropped", () => {
    const cols = ["name", "revenue_fiscal_year", "funding_last_round_amount", "employee_count", "revenue_yoy_pct"];
    const rows = [{ name: "Deutsche Post DHL Group", revenue_fiscal_year: 2025, funding_last_round_amount: 1000000, employee_count: 594879, revenue_yoy_pct: -1.58 }];
    const out = stripAnsi(renderTable(rows, { ...pipeTerm(), columns: 80 }, cols));
    expect(out.split("\n")[0]).toContain("revenue_yoy");
    expect(out).not.toContain("more column");
    for (const l of out.split("\n")) expect(l.length).toBeLessThanOrEqual(80);
  });

  it("F10: a number in CSV is a number; only text a spreadsheet would run is defused", () => {
    expect(csvCell(-1.58)).toBe("-1.58");
    expect(csvCell("-1.58")).toBe("-1.58");
    expect(csvCell("+49")).toBe("+49");
    expect(csvCell("=HYPERLINK(1)")).toBe(`"'=HYPERLINK(1)"`);
    expect(csvCell("-cmd")).toBe(`"'-cmd"`);
  });

  it("F11: a terminal the event loop cannot read is read with read() instead of giving up", async () => {
    setSyncReader(() => "n");
    markStdinBroken();
    expect(await ask("Connect? [Y/n] ")).toEqual({ kind: "answer", text: "n" });
  });

  it("F12: more than five hidden columns end with “and N more.”, not “….”", () => {
    const row: Record<string, unknown> = { name: "x".repeat(30) };
    for (let i = 0; i < 9; i++) row[`column_${i}`] = "y".repeat(20);
    const out = stripAnsi(renderTable([row], { ...pipeTerm(), columns: 60 }));
    expect(out).toMatch(/and \d+ more\. See them/);
    expect(out).not.toContain("….");
  });
});
