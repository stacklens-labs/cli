/** Replaced at build time by esbuild `define`; the fallback serves tests run from source. */
declare const __CLI_VERSION__: string | undefined;
export const VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev";

/**
 * Sent on EVERY request. The server's telemetry classifies `stacklens-cli/…` as client
 * `stacklens_cli`, so CLI users are distinguishable in analytics (owner requirement). Do not change
 * the shape without the server side (`lib/…` client classifier).
 */
export function userAgent(): string {
  return `stacklens-cli/${VERSION} (node ${process.version}; ${process.platform})`;
}

/** MCP `initialize` clientInfo. */
export const CLIENT_INFO = { name: "stacklens-cli", version: VERSION };
