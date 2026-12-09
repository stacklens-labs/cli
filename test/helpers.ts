import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/main.js";
import type { Term } from "../src/term.js";

export function tmpEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(process.env.TEST_TMP ?? tmpdir(), "slcli-"));
  return {
    STACKLENS_CONFIG_DIR: join(dir, "config"),
    STACKLENS_CACHE_DIR: join(dir, "cache"),
    STACKLENS_NO_UPDATE_CHECK: "1",
    PATH: process.env.PATH,
    ...extra,
  };
}

export const pipeTerm = (over: Partial<Term> = {}): Term => ({
  isTTY: false, canPrompt: false, errTTY: false, color: false, truecolor: false, columns: 100, ci: false, quiet: false, pretty: false, ...over,
});

export const ttyTerm = (over: Partial<Term> = {}): Term => pipeTerm({ isTTY: true, errTTY: true, canPrompt: true, pretty: true, ...over });

export interface Call {
  url: string;
  method?: string;
  tool?: string;
  args?: Record<string, unknown>;
  auth?: string | null;
}

/** Fake MCP door: `tools` maps tool name → payload (or function of args). */
export function fakeFetch(tools: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>, calls: Call[] = []) {
  const f = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const headers = new Headers(init?.headers);
    const call: Call = { url, method: body.method, auth: headers.get("authorization") };
    if (body.method === "tools/call") {
      call.tool = body.params.name;
      call.args = body.params.arguments;
    }
    calls.push(call);
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
    if (body.method === "tools/call") {
      const h = tools[call.tool!];
      if (h === undefined) {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify({ error: { code: "no_such_method", type: "not_found", message: "Unknown tool" } }) }], isError: true } });
      }
      const payload = typeof h === "function" ? (h as (a: Record<string, unknown>) => unknown)(call.args ?? {}) : h;
      const isError = Boolean(payload && typeof payload === "object" && "error" in (payload as object));
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError } });
    }
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
  };
  return f as typeof fetch;
}

export async function run(
  argv: string[],
  o: { env?: NodeJS.ProcessEnv; term?: Term; fetchImpl?: typeof fetch; confirm?: (q: string) => Promise<boolean>; stdin?: string } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, {
    env: o.env ?? tmpEnv(),
    term: o.term ?? pipeTerm(),
    fetchImpl: o.fetchImpl ?? (async () => { throw new Error("network not expected"); }),
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    confirm: o.confirm ?? (async () => { throw new Error("prompt not expected"); }),
    readStdin: async () => {
      if (o.stdin === undefined) throw new Error("stdin not expected");
      return o.stdin;
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
