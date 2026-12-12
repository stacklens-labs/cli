/**
 * Client for the product MCP door (`POST {base}/api/mcp`, JSON-RPC 2.0, stateless) and the docs door
 * (`https://docs.stacklens.ai/mcp`, no key). Every product tool calls the same `/v1` handler the REST
 * API does, so limits, masks and charges are the server's — the CLI only shapes input and output.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, EXIT, apiError, type ApiErrorBody } from "./errors.js";
import { cacheDir } from "./config.js";
import { CLIENT_INFO, VERSION, userAgent } from "./version.js";
import snapshot from "./generated/tools.json";

export interface JsonSchema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Server-published facts about a tool (`tools/list` → `_meta`). */
export interface ToolMeta {
  "ai.stacklens/scope"?: string;
  "ai.stacklens/risk"?: "none" | "low" | "medium" | "high";
  /** Can this tool charge credits? The CLI's spend gate reads THIS first (risk.ts). */
  "ai.stacklens/spends"?: boolean;
  [k: string]: unknown;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  annotations?: ToolAnnotations;
  _meta?: ToolMeta;
}

export const DOCS_MCP_URL = "https://docs.stacklens.ai/mcp";

interface Snapshot {
  generated_at: string;
  tools: ToolDef[];
  docs_tools: ToolDef[];
}

export const SNAPSHOT = snapshot as unknown as Snapshot;

export type FetchLike = typeof fetch;

export interface RpcOptions {
  url: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  debug?: (line: string) => void;
}

let rpcId = 0;

export async function rpc(o: RpcOptions, method: string, params?: unknown): Promise<unknown> {
  const f = o.fetchImpl ?? fetch;
  const body = JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params !== undefined ? { params } : {}) });
  o.debug?.(`→ POST ${o.url} ${method} ${body.length}B`);
  let res: Response;
  try {
    res = await f(o.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": userAgent(),
        ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}),
      },
      body,
      signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
    });
  } catch (e) {
    const err = e as Error;
    const timeout = err.name === "TimeoutError" || err.name === "AbortError";
    throw new CliError(
      timeout ? `No answer from ${new URL(o.url).host} in time.` : `Cannot reach ${new URL(o.url).host}: ${netReason(err)}`,
      EXIT.network,
      "Check your connection, or run `stacklens doctor`.",
    );
  }
  o.debug?.(`← ${res.status} ${res.headers.get("request-id") ?? ""}`);
  const text = await res.text();
  let json: { result?: unknown; error?: { code: number; message: string } } | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON below */
  }
  if (res.status === 401) throw new CliError("The API key was refused.", EXIT.auth, "Run `stacklens login`.");
  // A non-2xx without a JSON-RPC error (a proxy page, `{}` from something that is not our server) is the status
  // itself; passing it on as a result ended in an empty "Error:" (QA 10.12).
  const rpcError = json && json.error && typeof json.error === "object" && typeof json.error.message === "string" ? json.error : null;
  // A 4xx without a JSON-RPC error, or a success that is not JSON, means the address is not a Stacklens API: our server
  // answers every POST to /api/mcp with JSON. Mac QA 0.1.10 saw "Server answered 404.", QA 0.1.11 the same for 405
  // (example.com refuses POST): neither said what to do, and "Retry later" was wrong. 408 and 429 are waits, not
  // a foreign server; a 5xx may be our own server down behind the proxy, so it keeps "Retry later".
  const foreign = !rpcError && ((res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) || (res.ok && !json));
  if (foreign) {
    throw new CliError(`${new URL(o.url).origin} does not answer like the Stacklens API (${res.status}).`, EXIT.server, "Check STACKLENS_API_URL if you set it, or run `stacklens doctor`.");
  }
  if (!res.ok && !rpcError) throw new CliError(`Server answered ${res.status}.`, EXIT.server, "Retry later, or run `stacklens doctor`.");
  if (!json) throw new CliError("Server sent something that is not JSON.", EXIT.server);
  if (json.error && !rpcError) throw new CliError(`Server answered ${res.status} with an error the CLI cannot read.`, EXIT.server, "Retry later, or run `stacklens doctor`.");
  if (rpcError) {
    const unknown = /unknown tool/i.test(rpcError.message);
    throw new CliError(rpcError.message || `Server answered ${res.status}.`, unknown ? EXIT.unknownTool : EXIT.server, unknown ? "List tools with `stacklens tools list`." : undefined);
  }
  return json.result;
}

export interface CallResult {
  /** Parsed JSON payload of the tool (the `/v1` body: data, usage, request_id, rate_limit …). */
  payload: Record<string, unknown> | unknown[] | string | number | boolean | null;
}

/** tools/call → parsed payload, or a CliError carrying the API's code. */
export async function callTool(o: RpcOptions, name: string, args: Record<string, unknown>): Promise<CallResult> {
  const result = (await rpc(o, "tools/call", { name, arguments: args })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
  let payload: CallResult["payload"] = text;
  try {
    payload = JSON.parse(text);
  } catch {
    /* plain text tool answer (docs pages) */
  }
  if (result?.isError) {
    const p = payload as { error?: ApiErrorBody; request_id?: string } | string;
    if (typeof p === "object" && p && p.error) {
      const err = apiError(p.error, p.request_id);
      if (/unknown tool/i.test(err.message)) throw new CliError(err.message, EXIT.unknownTool, "List tools with `stacklens tools list`.");
      throw err;
    }
    throw new CliError(typeof p === "string" && p ? p : "The tool failed.", EXIT.server);
  }
  return { payload };
}

/** MCP handshake; the door is stateless, so this only identifies the client and reads the server's name. */
export async function initialize(o: RpcOptions): Promise<{ serverInfo?: { name?: string; version?: string }; protocolVersion?: string }> {
  return (await rpc(o, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: CLIENT_INFO })) as {
    serverInfo?: { name?: string; version?: string };
    protocolVersion?: string;
  };
}

export async function listTools(o: RpcOptions): Promise<ToolDef[]> {
  const r = (await rpc(o, "tools/list")) as { tools?: ToolDef[] };
  return r?.tools ?? [];
}

// ─── catalogue: bundled snapshot, overlaid by the runtime cache ──────────────────────────────────

function cacheFile(env: NodeJS.ProcessEnv): string {
  return join(cacheDir(env), `tools-${VERSION}.json`);
}

export function readCachedTools(env: NodeJS.ProcessEnv = process.env): { fetched_at: string; tools: ToolDef[] } | null {
  const p = cacheFile(env);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

export function writeCachedTools(tools: ToolDef[], env: NodeJS.ProcessEnv = process.env): void {
  try {
    mkdirSync(cacheDir(env), { recursive: true, mode: 0o700 });
    writeFileSync(cacheFile(env), JSON.stringify({ fetched_at: new Date().toISOString(), tools }));
  } catch {
    /* a cache that cannot be written is not an error */
  }
}

/** The tool catalogue this run uses: cache when present (newer server), else the bundled snapshot. */
export function catalogue(env: NodeJS.ProcessEnv = process.env): ToolDef[] {
  const cached = readCachedTools(env);
  return cached?.tools?.length ? cached.tools : SNAPSHOT.tools;
}

export async function refreshCatalogue(o: RpcOptions, env: NodeJS.ProcessEnv = process.env): Promise<ToolDef[]> {
  const tools = await listTools(o);
  if (tools.length) writeCachedTools(tools, env);
  return tools;
}

export function findTool(name: string, env: NodeJS.ProcessEnv = process.env): ToolDef | undefined {
  return catalogue(env).find((t) => t.name === name);
}

export function findDocsTool(name: string): ToolDef | undefined {
  return SNAPSHOT.docs_tools.find((t) => t.name === name);
}

export { VERSION };

/**
 * Why a connection failed, in words, not the runtime's own text: the standalone build (Bun) says "ECONNREFUSED:
 * Unable to connect. Is the computer able to access the url?", node says "fetch failed" (QA 0.1.6).
 */
export function netReason(err: unknown): string {
  const e = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
  const text = `${e?.code ?? ""} ${e?.cause?.code ?? ""} ${e?.message ?? ""} ${e?.cause?.message ?? ""}`;
  if (/ECONNREFUSED|Unable to connect/i.test(text)) return "the connection was refused";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS/i.test(text)) return "the address does not resolve";
  if (/certificate|CERT_|SSL|TLS/i.test(text)) return "the TLS certificate was not accepted";
  if (/ECONNRESET|socket hang up|closed/i.test(text)) return "the connection was dropped";
  return e?.message || "the request failed";
}

