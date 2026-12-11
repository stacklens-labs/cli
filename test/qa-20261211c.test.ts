/**
 * Mac QA round 5 (stacklens 0.1.10, 11.12.2026, TASK-4084). Ctrl+C at the code and help width are pinned elsewhere:
 * scripts/tty-flows.py (exit exactly 130 in a real terminal) and test/help-width.test.ts (every help line fits 80).
 */
import { afterEach, describe, expect, it } from "vitest";
import { setCurrentCommand } from "../src/commands.js";
import { confirmReason } from "../src/run.js";
import { stripAnsi } from "../src/term.js";
import { fakeFetch, run, tmpEnv, ttyTerm, type Call } from "./helpers.js";

afterEach(() => setCurrentCommand(undefined));
const key = () => tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" });
const LIST = "46914618-0000-4000-8000-000000000001";

describe("0.1.10 Mac QA round (TASK-4084)", () => {
  it("E: --action given as a flag lets the word fill the next slot, and the question shows what was typed", async () => {
    const asked: string[] = [];
    const calls: Call[] = [];
    const r = await run(["lists", "manage", "--action", "remove", LIST, "--row-ids", "r1,r2"], {
      env: key(), term: ttyTerm(), fetchImpl: fakeFetch({}, calls), confirm: async (q) => (asked.push(stripAnsi(q)), false),
    });
    expect(r.err).not.toContain("must be one of");
    expect(asked[0]).toContain(`stacklens lists manage ${LIST} --action remove --row-ids r1,r2`);
    expect(asked[0]).toContain("The rows are removed from the list for everyone on your team.");
    expect(asked[0]).not.toMatch(/--action remove.*--action remove/);
  });

  it("E: the word form shows the action once, with the rows it removes", async () => {
    const asked: string[] = [];
    await run(["lists", "manage", "remove", LIST, "--row-ids", "r1"], {
      env: key(), term: ttyTerm(), fetchImpl: fakeFetch({}), confirm: async (q) => (asked.push(stripAnsi(q)), false),
    });
    expect(asked[0]).toContain(`This will run \`stacklens lists manage remove ${LIST} --row-ids r1\`.`);
  });

  it("E: archiving a list says how to undo it; deleting a webhook says what it really does", () => {
    expect(confirmReason("stacklens_manage_company_lists", { action: "archive" })).toBe("You can undo it with `stacklens lists manage unarchive`.");
    expect(confirmReason("stacklens_manage_webhooks", { action: "delete" })).not.toContain("It cannot be undone.");
  });

  it("D: a new webhook's secret comes with a note that it is shown once", async () => {
    const r = await run(["webhooks", "create", "https://example.com/hook", "--yes"], {
      env: key(), term: ttyTerm(),
      fetchImpl: fakeFetch({ stacklens_manage_webhooks: { data: { id: "w1", url: "https://example.com/hook", secret: "whsec_x" } } }),
    });
    expect(r.err).toContain("shows it only this once");
  });

  it("G: --limit on a command without pages says why", async () => {
    const r = await run(["catalog", "categories", "--limit", "5"], { env: key(), fetchImpl: fakeFetch({}) });
    expect(r.err + r.out).toContain("returns all its rows at once");
  });
});

describe("0.1.10 Mac QA round, small things", () => {
  it("logout says exit 6 when the server could not revoke the key", async () => {
    const env = tmpEnv();
    const { writeConfig } = await import("../src/config.js");
    writeConfig({ profiles: { default: { api_key: "sl_savedsavedsavedsaved" } } } as never, env);
    const down = (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }) as unknown as typeof fetch;
    const r = await run(["logout"], { env, fetchImpl: down });
    expect(r.code).toBe(6);
    expect(r.out + r.err).toContain("may still work");
  });

  it("a 404 from the API address names the address, not 'Server answered 404.'", async () => {
    const nf = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    const r = await run(["companies", "get", "stripe"], { env: key(), fetchImpl: nf });
    expect(r.out + r.err).toContain("does not answer like the Stacklens API");
    expect(r.out + r.err).not.toContain("Server answered 404.");
  });
});
