#!/usr/bin/env node
/**
 * Regenerates src/generated/tools.json — the schema snapshot the CLI uses for offline help,
 * completion and client-side validation. Source: the live `tools/list` of the product MCP door
 * (it answers without a key), plus the docs MCP door. Usage:
 *
 *   node scripts/snapshot-tools.mjs [--base https://app.stacklens.ai] [--docs https://docs.stacklens.ai/mcp]
 *
 * STACKLENS_API_KEY is sent when present (same list either way today). The snapshot is written only
 * when both doors answered, so a network failure never leaves a half file behind.
 */
import { writeFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "src", "generated", "tools.json");
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
const base = (opt("--base", process.env.STACKLENS_API_URL || "https://app.stacklens.ai")).replace(/\/+$/, "");
const docs = opt("--docs", "https://docs.stacklens.ai/mcp");

async function list(url, key) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  const body = await res.json();
  if (!body?.result?.tools) throw new Error(`${url}: no result.tools`);
  return body.result.tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    inputSchema: t.inputSchema ?? { type: "object", properties: {} },
    ...(t.annotations ? { annotations: t.annotations } : {}),
    ...(t._meta ? { _meta: t._meta } : {}),
  }));
}

const product = await list(`${base}/api/mcp`, process.env.STACKLENS_API_KEY);
const docsTools = await list(docs);
const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
const snapshot = {
  generated_at: new Date().toISOString(),
  source: `${base}/api/mcp`,
  cli_version: pkg.version,
  tools: product,
  docs_tools: docsTools,
};
writeFileSync(out, JSON.stringify(snapshot, null, 1) + "\n");
console.log(`wrote ${out}: ${product.length} product tools, ${docsTools.length} docs tools`);
