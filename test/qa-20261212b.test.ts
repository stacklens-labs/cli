/**
 * Mac QA round 7 (stacklens 0.1.12, 12.12.2026, TASK-4084). Keys typed ahead are pinned in a real terminal too:
 * scripts/tty-flows.py, flows "init-typeahead-x-then-n" and "init-typeahead-n-during-sign-in".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCurrentCommand } from "../src/commands.js";
import { commandForRestPath, csvCell, renderTable, unknownSelected, withNextCommand } from "../src/output.js";
import { reopenLine, tableWriteLine } from "../src/run.js";
import { stripAnsi } from "../src/term.js";
import { ask, askYesNo, expectStaleEnter, forgetTypedAhead, keepTypedAhead, markStdinBroken, setDrainer, setSyncReader } from "../src/prompt.js";
import { fakeFetch, pipeTerm, run, tmpEnv } from "./helpers.js";

afterEach(() => {
  setCurrentCommand(undefined);
  setDrainer(undefined);
  setSyncReader(undefined);
  expectStaleEnter(false);
  forgetTypedAhead();
  vi.restoreAllMocks();
});
const key = () => tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });

describe("0.1.12 Mac QA round (TASK-4084)", () => {
  it("F2: a line kept by an earlier reader answers the next question before the keyboard is read", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const reads: string[] = [];
    setDrainer(() => {});
    setSyncReader(() => (reads.push("read"), "y"));
    markStdinBroken();
    keepTypedAhead("x");
    keepTypedAhead("n");
    // "x" is not an answer, "n" is: two kept lines, no keyboard read at all.
    expect(await askYesNo("Connect Stacklens to them?", true)).toBe(false);
    expect(reads).toEqual([]);
  });

  it("F2: what the terminal held before the question is gathered, not thrown away", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    setDrainer(() => "n\n");
    setSyncReader(() => {
      throw new Error("the typed-ahead n answers first");
    });
    markStdinBroken();
    expect(await ask("Connect Stacklens to them? [Y/n] ")).toEqual({ kind: "answer", text: "n" });
  });

  it("F2: a re-asked question takes the next kept line, and a kept line is echoed after its question", async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => (written.push(String(s)), true)) as never);
    setDrainer(() => {});
    markStdinBroken();
    keepTypedAhead("n");
    expect(await ask("Q? ", { drain: false })).toEqual({ kind: "answer", text: "n" });
    expect(written.join("")).toContain("Q? n\n");
  });

  it("F3: a `next` that is a REST path gets the CLI command beside it, the path kept", () => {
    expect(commandForRestPath("/v1/company-lists/6ef0a70c")).toBe("stacklens lists get 6ef0a70c");
    expect(commandForRestPath("/v1/companies/stripe")).toBe("stacklens companies get stripe");
    expect(commandForRestPath("/v1/tables?project_id=p1")).toBe("stacklens tables list --project-id p1");
    expect(commandForRestPath("/v1/nothing-here/1")).toBeUndefined();
    expect(withNextCommand({ id: "a", next: "/v1/company-lists/a" })).toEqual({ id: "a", next: "/v1/company-lists/a", next_command: "stacklens lists get a" });
  });

  it("F3: `lists create --json` carries next_command", async () => {
    const r = await run(["lists", "create", "zz", "--rows", "[]", "--json"], {
      env: key(),
      fetchImpl: fakeFetch({ stacklens_manage_company_lists: { data: { id: "L1", name: "zz" }, next: "/v1/company-lists/L1" } }),
    });
    const j = JSON.parse(r.out);
    expect(j.next).toBe("/v1/company-lists/L1");
    expect(j.next_command).toBe("stacklens lists get L1");
  });

  it("С2: a --select field that no row has is named on stderr", async () => {
    const r = await run(["companies", "search", "--select", "name,year_founded"], {
      env: key(),
      fetchImpl: fakeFetch({ stacklens_search_companies: { data: [{ name: "Stripe", employee_count: 8000 }], total: 1 } }),
    });
    expect(r.err).toContain('No result has "year_founded"');
    expect(unknownSelected({ body: {}, rows: [{ name: "a", x: null }], meta: {} }, ["name", "x"])).toEqual([]);
  });

  it("С3: the company leads a detections table", () => {
    const rows = [{ detector_name: "Tenders", rule_version: 3, matched_text: "kubernetes", found_in: "title", source: "ted", node_id: "n1", company: { id: "c1", name: "Siemens" } }];
    const head = stripAnsi(renderTable(rows, pipeTerm({ columns: 60 }))).split("\n")[0]!;
    expect(head.trim().startsWith("company")).toBe(true);
  });

  it("С7: a table move and archive say what changed", () => {
    expect(tableWriteLine("stacklens_manage_tables", { action: "move" }, { data: [{ id: "t", name: "R2", project_id: "p9" }] })).toBe('"R2" is now in project p9.');
    expect(tableWriteLine("stacklens_manage_tables", { action: "move" }, { data: [{ id: "t", name: "R2", project_id: null }] })).toBe('"R2" is now outside any project.');
    expect(tableWriteLine("stacklens_manage_tables", { action: "archive", table_id: "t" }, { data: [{ id: "t", name: "R2" }] })).toContain("stacklens tables unarchive t");
    expect(tableWriteLine("stacklens_manage_tables", { action: "add_companies" }, { data: [{ id: "t" }] })).toBeUndefined();
  });

  it("С4: a quote with reopened companies says what reopening is", () => {
    const line = reopenLine({ data: { dry_run: true, would_unlock_ids: ["stripe"], would_reopen_ids: ["stripe"], would_charge_credits: 0 } });
    expect(line).toContain("Reopens stripe");
    expect(reopenLine({ data: { dry_run: true, would_reopen_ids: [] } })).toBeUndefined();
  });

  it("С8: a CSV cell names a web page instead of printing its markup", () => {
    expect(csvCell("405: <!doctype html><html><head><title>Example Domain</title></head></html>")).toBe('"405: an HTML page ""Example Domain"""');
    expect(csvCell("plain text")).toBe("plain text");
  });

  it("С5: a misspelt command with --help is named, not answered with the whole help and 0", async () => {
    const r = await run(["serch", "--help"], { env: key() });
    expect(r.code).toBe(2);
    expect(r.out + r.err).toContain("Did you mean `stacklens search --help`");
    const q = await run(["companies search", "--help"], { env: key() });
    expect(q.out + q.err).toContain("stacklens companies search --help` (without the quotes)");
  });
});

