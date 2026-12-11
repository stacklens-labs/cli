/**
 * Exit codes and error mapping. The table is the contract scripts branch on — changing a number is a
 * breaking change. README.md → «Exit codes» mirrors it; `test/errors.test.ts` keeps them equal.
 */
export const EXIT = {
  ok: 0,
  internal: 1,
  usage: 2,
  auth: 3,
  refused: 4,
  unknownTool: 5,
  network: 6,
  server: 7,
  budget: 8,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode,
    /** One line telling the person what to do next. */
    readonly hint?: string,
    /** The API's own code, when the server named one. */
    readonly apiCode?: string,
    readonly details?: unknown,
    /** A CLI-side code more precise than the exit class (`confirmation_required`). */
    readonly cliCode?: string,
    /** Extra fields for the JSON error (price, request_id …). */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const usageError = (msg: string, hint?: string) => new CliError(msg, EXIT.usage, hint);

/** Machine-readable code of a CLI-side failure (an API failure keeps the API's own code). */
const EXIT_CODE_NAME: Record<ExitCode, string> = {
  0: "ok",
  1: "internal_error",
  2: "usage_error",
  3: "not_authenticated",
  4: "refused",
  5: "unknown_tool",
  6: "network_error",
  7: "server_error",
  8: "budget_exceeded",
};

export function errorCode(e: CliError): string {
  return e.apiCode ?? e.cliCode ?? EXIT_CODE_NAME[e.exitCode];
}

/** The JSON an agent reads on stdout: `{"error": {code, message, next_step, exit_code}}`. */
export function errorJson(e: CliError): { error: Record<string, unknown> } {
  return {
    error: {
      code: errorCode(e),
      message: e.message,
      next_step: e.hint ?? null,
      exit_code: e.exitCode,
      ...(e.extra ?? {}),
    },
  };
}

/**
 * API error code → exit code + next step. Codes are the API's `error.code` values; a code
 * not listed here still maps by its `type` (auth → 3, billing → 4, rate_limit/internal → 7, else 2).
 */
const API_CODE_HINTS: Record<string, { exit: ExitCode; hint: string }> = {
  invalid_key: { exit: EXIT.auth, hint: "Run `stacklens login` to get a new key." },
  key_expired: { exit: EXIT.auth, hint: "The key expired (keys from `stacklens login` last 90 days). Run: stacklens login" },
  // A permission, not a sign-in problem: the key works, it was approved without this scope.
  scope_not_granted: {
    exit: EXIT.refused,
    hint: "This key lacks that permission. Approve a new key with it (tick it on the approval page): stacklens login",
  },
  auth_unavailable: { exit: EXIT.server, hint: "Authentication is briefly unavailable. Your key is fine, retry in a moment." },
  insufficient_credits: { exit: EXIT.refused, hint: "Not enough credits. Check `stacklens credits balance` or top up in the app." },
  plan_required: { exit: EXIT.refused, hint: "Your plan does not include this. See https://stacklens.ai/pricing." },
  viewer_cannot_spend: { exit: EXIT.refused, hint: "Viewers cannot spend credits. Ask an admin of your team." },
  not_an_admin: { exit: EXIT.refused, hint: "Only a team admin can do that." },
  rate_limited: { exit: EXIT.server, hint: "Too many requests. Wait a few seconds and retry." },
  daily_cap_reached: { exit: EXIT.refused, hint: "Today's limit is reached. It resets at 00:00 UTC." },
  api_key_daily_cap_reached: { exit: EXIT.refused, hint: "This key's daily cap is reached. It resets at 00:00 UTC." },
  // The server's message already says the budget is used up and when it resets; the hint adds only what to do
  // (Mac QA 0.1.7: the same sentence twice).
  row_budget_exhausted: { exit: EXIT.refused, hint: "Ask for fewer rows with --limit, or come back after the reset." },
  unlock_velocity_exceeded: { exit: EXIT.refused, hint: "Unlocking too fast. Slow down and retry later." },
  quote_expired: { exit: EXIT.refused, hint: "The price quote expired. Run the command again for a fresh quote." },
  purchase_in_progress: { exit: EXIT.refused, hint: "The same purchase is already running. Wait for it to finish." },
  nothing_to_unlock: { exit: EXIT.refused, hint: "Everything selected is already yours." },
  company_not_found: { exit: EXIT.usage, hint: "Find the slug with `stacklens companies search <name>`." },
  product_not_found: { exit: EXIT.usage, hint: "Find the slug with `stacklens products find <name>`." },
  detector_not_found: { exit: EXIT.usage, hint: "List detectors with `stacklens detectors list`." },
  table_not_found: { exit: EXIT.usage, hint: "List tables with `stacklens tables list`." },
  webhook_not_found: { exit: EXIT.usage, hint: "List webhooks with `stacklens webhooks list`." },
  download_not_found: { exit: EXIT.usage, hint: "List downloads with `stacklens downloads list`." },
  team_not_found: { exit: EXIT.usage, hint: "List teams with `stacklens team list`." },
  invalid_parameter: { exit: EXIT.usage, hint: "Check the flags with `--help`." },
  query_too_broad: { exit: EXIT.usage, hint: "Narrow the query with more filters." },
  result_window_too_deep: { exit: EXIT.usage, hint: "Too deep. Narrow the filters instead of paging further." },
  internal_error: { exit: EXIT.server, hint: "Something broke on our side. Retry; if it repeats, send the request id to support." },
  search_unavailable: { exit: EXIT.server, hint: "Search is briefly unavailable. Retry in a moment." },
};

const TYPE_EXIT: Record<string, ExitCode> = {
  auth: EXIT.auth,
  billing: EXIT.refused,
  rate_limit: EXIT.server,
  internal: EXIT.server,
  not_found: EXIT.usage,
  invalid_request: EXIT.usage,
};

export interface ApiErrorBody {
  code?: string;
  type?: string;
  message?: string;
  link?: string;
}

/**
 * A refused filter value names its field in the message; point at the lookup that lists the
 * canonical values instead of a generic "check --help".
 */
const LOOKUPS: Array<[RegExp, string]> = [
  [/\b(country|city|location|hq_country|hq_city)\b/i, "stacklens catalog locations --q <part of the name>"],
  [/\bindustr(y|ies)\b/i, "stacklens catalog industries --q <part of the name>"],
  [/\b(category|categories|category_l\d)\b/i, "stacklens catalog categories --q <part of the name>"],
  [/\b(job_function|function|functions)\b/i, "stacklens catalog job-functions"],
  [/\b(slug|product|catalog_type|uses|not_uses)\b/i, "stacklens products find <name>"],
  [/\b(company_slug|company)\b/i, "stacklens companies search <name>"],
];

export function lookupHint(message: string): string | undefined {
  for (const [re, cmd] of LOOKUPS) if (re.test(message)) return `Look up valid values: ${cmd}`;
  return undefined;
}

/** The approval page's own words for a permission: `login` has no flag for it, the page has a checkbox (Mac QA 0.1.7). */
const SCOPE_CHECKBOX: Record<string, string> = { unlock: "Unlock companies", signals: "Manage detectors", tables: "Manage tables", export: "Create exports", autospend: "Turn on automatic spending" };
export function scopeHint(scope: string): string {
  // The approval page never offers `admin` (team and member changes stay in the app): a key with it comes from the
  // app's API keys page. Mac QA 0.1.8: the hint sent people to a checkbox that is not there.
  if (scope === "admin") {
    return 'Keys approved by `stacklens login` never carry "Manage teams and members". Create a key with it in the app (API keys), then run: stacklens login --with-key';
  }
  const box = SCOPE_CHECKBOX[scope];
  return `Run \`stacklens login\` again and, on the approval page, tick ${box ? `"${box}"` : `the "${scope}" permission`}.`;
}

export function apiError(err: ApiErrorBody, requestId?: string): CliError {
  const code = err.code ?? "unknown_error";
  const known = API_CODE_HINTS[code];
  const exit = known?.exit ?? (err.type ? TYPE_EXIT[err.type] : undefined) ?? EXIT.server;
  const lookup = code === "invalid_parameter" || code === "query_too_broad" ? lookupHint(err.message ?? "") : undefined;
  // The server names the missing scope ("does not carry the \"admin\" scope"): the hint names its checkbox.
  const scope = code === "scope_not_granted" ? /"([a-z_]+)" (?:scope|permission)/.exec(err.message ?? "")?.[1] : undefined;
  const hint = [lookup ?? (scope ? scopeHint(scope) : known?.hint), requestId ? `Request id: ${requestId}` : undefined].filter(Boolean).join("\n");
  // The server's own advice ("Create a key with that scope, or use a read-only tool.") is what the hint now says
  // precisely: two lines of the same advice (Mac QA 0.1.8).
  const message = scope ? (err.message ?? code).replace(/\s*Create a key with that scope[^.]*\.\s*$/, "") : err.message ?? code;
  return new CliError(message, exit, hint || err.link, code, err, undefined, requestId ? { request_id: requestId } : undefined);
}

export function knownApiCodes(): string[] {
  return Object.keys(API_CODE_HINTS);
}

/**
 * Rewrites "the key was refused" so it says WHICH key (environment, profile or --with-key) and the
 * likely reason: keys approved through `stacklens login` expire after 90 days, and any key can be
 * revoked in the app.
 */
export function refusedKey(e: unknown, source: string): unknown {
  if (!(e instanceof CliError) || e.exitCode !== EXIT.auth) return e;
  if (e.apiCode && !["invalid_key", "key_expired", "key_revoked", "unauthorized"].includes(e.apiCode)) return e;
  return new CliError(
    `The API key from ${source} was refused${e.apiCode ? ` (${e.apiCode})` : ""}. It may have expired or been revoked.`,
    EXIT.auth,
    source.startsWith("STACKLENS_API_KEY")
      ? "Get a new key: stacklens login (then unset or update STACKLENS_API_KEY)"
      : "Get a new key: stacklens login",
    e.apiCode ?? "invalid_key",
    e.details,
    undefined,
    { key_source: source },
  );
}
