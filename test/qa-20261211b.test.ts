/**
 * Mac QA round 4 (stacklens 0.1.9, 11.12.2026, TASK-4084): each test names the finding it pins. The terminal flows
 * themselves (`init < /dev/tty`, Ctrl+C at the code) need a real terminal and the Bun build: scripts/tty-flows.py in CI.
 */
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../src/commands.js";
import { commandHelp, helpText, withoutActionPrefix } from "../src/help.js";
import { ask, exitOnCtrlC, markStdinBroken, setDrainer, setSyncReader } from "../src/prompt.js";
import { toolFor } from "../src/run.js";
import { stripAnsi } from "../src/term.js";
import { fakeFetch, pipeTerm, run, tmpEnv, ttyTerm, type Call } from "./helpers.js";

afterEach(() => {
  setSyncReader(undefined);
  setDrainer(undefined);
  vi.restoreAllMocks();
});

const help = (path: string, columns = 100) => {
  const cmd = COMMANDS.find((c) => c.path.join(" ") === path)!;
  return stripAnsi(commandHelp(cmd, pipeTerm({ columns }), tmpEnv(), toolFor(cmd, tmpEnv())));
};

describe("0.1.9 Mac QA round (TASK-4084)", () => {
  it("A: a key typed before a fallback question is thrown away, so it cannot answer that question", async () => {
    const order: string[] = [];
    setDrainer(() => { order.push("drain"); });
    setSyncReader(() => (order.push("read"), "n"));
    markStdinBroken();
    expect(await ask("Connect Stacklens to them? [Y/n] ")).toEqual({ kind: "answer", text: "n" });
    expect(order).toEqual(["drain", "read"]);
  });

  it("B: Ctrl+C as a byte ends the program with 130, whatever readline made of it", () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const input = new PassThrough();
    const off = exitOnCtrlC(input);
    input.emit("data", Buffer.from("x"));
    expect(exit).not.toHaveBeenCalled();
    expect(() => input.emit("data", Buffer.from([0x03]))).toThrow("exit 130");
    off();
    exit.mockClear();
    input.emit("data", Buffer.from([0x03]));
    expect(exit).not.toHaveBeenCalled();
  });

  it("C: help keeps the data's own field names; only arguments become flags", () => {
    const flags = { status: "status", name: "name", needs_check: "needs-check", fields: "fields-x", kind: "kind", arg_input: "arg-input" };
    expect(helpText("each row's `status` (`matched`)", flags)).toBe("each row's `status` (`matched`)");
    expect(helpText("hints which narrow a `name` match to one company", flags)).toContain("a `name` match");
    expect(helpText("`key` (the value), `fields` (the columns you sent) and `needs_check`, the app's 'Check match'", { needs_check: "needs-check" })).toContain(
      "and `needs_check`, the app's",
    );
    expect(helpText("Every row says `key` (the value it matched by) and `status`, its state", flags)).toContain("and `status`, its state");
    expect(helpText("Read rows with `needs_check: true`", flags)).toBe("Read rows with `needs_check: true`");
    expect(helpText("(`needs_check` with `desc` puts them first)", flags)).toBe("(`needs_check` with `desc` puts them first)");
    // Arguments still read as flags
    expect(helpText("Filter with `status`.", flags)).toBe("Filter with `--status`.");
    expect(helpText("Filter with `kind`, `arg_input`.", flags)).toBe("Filter with `--kind`, `--arg-input`.");
    expect(stripAnsi(help("lists list"))).not.toMatch(/row's `--|`--needs-check`, the app's|`--needs-check`: true/);
    expect(stripAnsi(help("lists manage"))).not.toContain("--name` match");
  });

  it("C: a one-action command does not say which action its flags are for, and its example uses one", () => {
    expect(withoutActionPrefix("For `set_cap`. The most findings")).toBe("The most findings");
    expect(withoutActionPrefix("For `revise`, alongside `rule`: new filters")).toBe("Alongside `rule`: new filters");
    expect(withoutActionPrefix("For `create`, `add`: rows")).toBe("Rows");
    expect(withoutActionPrefix("The id.")).toBe("The id.");
    const cap = help("detectors set-cap");
    expect(cap).not.toMatch(/For `set_cap`|For set_cap/);
    expect(cap).toMatch(/Example\n {2}stacklens detectors set-cap <detector_id> --daily-cap/);
  });

  it("E: no help line runs past 80 columns because of the global flags line", () => {
    const h = help("detectors set-cap", 80);
    const g = h.slice(h.indexOf("Global flags"));
    for (const line of g.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  it("E: answering no is not an error", async () => {
    const r = await run(["tables", "archive", "0a30ba66-355c-4d97-bc76-9db23cd9a527"], {
      env: tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" }), term: ttyTerm(), fetchImpl: fakeFetch({}), confirm: async () => false,
    });
    expect(r.err).toContain("Cancelled. Nothing was changed.");
    expect(r.err).not.toContain("Error:");
    expect(r.code).toBe(4);
  });

  it("E: a key without the permission is refused before the question, as unlock is", async () => {
    const calls: Call[] = [];
    const asked: string[] = [];
    const r = await run(["tables", "archive", "0a30ba66-355c-4d97-bc76-9db23cd9a527"], {
      env: tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" }),
      term: ttyTerm(),
      fetchImpl: fakeFetch({ stacklens_diagnose_access: { key: { scopes: ["read"] } } }, calls),
      confirm: async (q) => (asked.push(q), true),
    });
    expect(asked).toEqual([]);
    expect(r.err).toContain('does not carry the "tables" permission');
    expect(r.err).toContain("Nothing was changed.");
    expect(calls.some((c) => c.tool === "stacklens_manage_tables")).toBe(false);
    expect(r.code).toBe(4);
  });

  it("D: doctor fails with a non-zero exit and blames the address, not the login, when the server is not Stacklens", async () => {
    const notUs = (async () => new Response("not found", { status: 404 })) as typeof fetch;
    const r = await run(["doctor"], { env: tmpEnv({ STACKLENS_API_KEY: "sl_envenvenvenvenvenv" }), term: pipeTerm(), fetchImpl: notUs });
    expect(r.code).not.toBe(0);
    const auth = (JSON.parse(r.out).checks as Array<{ name: string; fix?: string }>).find((x) => x.name === "auth")!;
    expect(auth.fix).toContain("STACKLENS_API_URL");
    expect(auth.fix).not.toContain("stacklens login");
  });
});
