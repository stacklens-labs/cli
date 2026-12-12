/**
 * Mac QA round 6 (stacklens 0.1.11, 12.12.2026, TASK-4084). The Enter that answered init's question after an early
 * approval is pinned in a real terminal: scripts/tty-flows.py, flow "init-enter-after-approval".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCurrentCommand } from "../src/commands.js";
import { nextStepOnly } from "../src/main.js";
import { headerLines, renderRecord, renderTable, summarize, withCommands } from "../src/output.js";
import { stripAnsi } from "../src/term.js";
import { askYesNo, expectStaleEnter, markStdinBroken, setDrainer, setSyncReader } from "../src/prompt.js";
import { run, tmpEnv, ttyTerm } from "./helpers.js";

afterEach(() => {
  setCurrentCommand(undefined);
  setDrainer(undefined);
  setSyncReader(undefined);
  expectStaleEnter(false);
  vi.restoreAllMocks();
});
const key = () => tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
const answer = (status: number, body = "", type = "text/html") =>
  (async () => new Response(body, { status, headers: { "content-type": type } })) as unknown as typeof fetch;

describe("0.1.11 Mac QA round (TASK-4084)", () => {
  it("4h.8: a 405 from a foreign address names the address, not 'Server answered 405' with 'Retry later'", async () => {
    const r = await run(["companies", "get", "stripe", "--json"], { env: key(), fetchImpl: answer(405) });
    const e = JSON.parse(r.out).error;
    expect(e.message).toContain("does not answer like the Stacklens API (405)");
    expect(e.next_step).toContain("STACKLENS_API_URL");
  });

  it("a 200 that is not JSON is a foreign server too; a 503 stays 'Retry later'", async () => {
    const ok = JSON.parse((await run(["companies", "get", "stripe", "--json"], { env: key(), fetchImpl: answer(200, "<html></html>") })).out).error;
    expect(ok.message).toContain("does not answer like the Stacklens API (200)");
    const down = JSON.parse((await run(["companies", "get", "stripe", "--json"], { env: key(), fetchImpl: answer(503) })).out).error;
    expect(down.message).toBe("Server answered 503.");
    expect(down.next_step).toMatch(/Retry later/);
  });

  it("next_step is something to do, never the request id alone", () => {
    expect(nextStepOnly("Request id: req_1")).toBeUndefined();
    expect(nextStepOnly("Find the slug with `stacklens companies search <name>`.\nRequest id: req_1")).toBe("Find the slug with `stacklens companies search <name>`.");
  });

  it("a {tool, args} hint in JSON carries the command that does it", () => {
    const out = withCommands({ data: [], next: { tool: "stacklens_list_tables", args: {} } }) as { next: Record<string, unknown> };
    expect(out.next.command).toBe("stacklens tables list");
    expect(out.next.tool).toBe("stacklens_list_tables");
  });

  it("4f.8: a narrowed header wraps at '_' instead of losing its end", () => {
    expect(headerLines("funding_last_round_amount", 13)).toEqual(["funding_last_", "round_amount"]);
    expect(headerLines("name", 10)).toEqual(["name"]);
    const t = { ...ttyTerm(), columns: 40 };
    const table = stripAnsi(renderTable([{ revenue_fiscal_year: 2024, funding_last_round_amount: 5 }], t, ["revenue_fiscal_year", "funding_last_round_amount"]));
    expect(table).not.toContain("…");
    expect(table).toContain("revenue_");
  });

  it("webhook error with a web page is named, not printed as markup; empty values are left out", () => {
    expect(summarize("<!doctype html><html><head><title>Not Found</title></head><body>x</body></html>")).toBe('an HTML page "Not Found"');
    expect(summarize("HTTP 404: <html><body>nope</body></html>")).toBe("HTTP 404: an HTML page");
    expect(summarize({ enabled: true, limit: null, available_on: "app" })).toBe("enabled=yes available_on=app");
  });

  it("a record leaves out the agent's `semantics` notes", () => {
    const s = stripAnsi(renderRecord({ id: "l1", name: "Targets", semantics: { rows: "long explanation" } }, ttyTerm()));
    expect(s).toContain("Targets");
    expect(s).not.toContain("semantics");
  });

  it("4g.2: after an early approval the first bare Enter is not 'yes'; the answer typed after it is kept", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const order: string[] = [];
    const answers = ["", "n"];
    setDrainer(() => { order.push("drain"); });
    setSyncReader(() => (order.push("read"), answers.shift() ?? null));
    markStdinBroken();
    expectStaleEnter();
    expect(await askYesNo("Connect Stacklens to them?", true)).toBe(false);
    // Drained once, before the question first appeared: the "n" typed after "Please answer y or n." survives.
    expect(order).toEqual(["drain", "read", "read"]);
  });

  it("without an early approval a bare Enter still takes the default", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setDrainer(() => {});
    setSyncReader(() => "");
    markStdinBroken();
    expect(await askYesNo("Connect Stacklens to them?", true)).toBe(true);
  });
});
