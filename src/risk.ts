/**
 * What a call can cost — ONE table. The server enforces scopes and charges; this table only decides
 * when the CLI stops to ask (TTY) or refuses (no TTY, no --yes → exit 4).
 *
 *   read     free, changes nothing
 *   write    changes your data, free and reversible (no question asked)
 *   confirm  irreversible, or reaches people/systems outside (deletes, emails, webhooks, roles)
 *   spend    charges credits NOW (unlock, buy) — priced first when the tool can price
 *   standing spends credits LATER by itself (detectors, auto-growing tables)
 *
 * Server `annotations` (when the server publishes them) can only RAISE a level: a tool marked
 * `destructiveHint: true` that this table calls `write` is treated as `confirm` — except tools whose
 * level depends on `action`, where a per-tool hint cannot tell `list` from `delete`. An unknown tool
 * (newer server) is `confirm` unless the server says `readOnlyHint: true`.
 */
import type { ToolAnnotations, ToolMeta } from "./mcp.js";

export type Risk = "read" | "write" | "confirm" | "spend" | "standing";

const ORDER: Record<Risk, number> = { read: 0, write: 1, confirm: 2, standing: 3, spend: 4 };

type Rule = Risk | ((args: Record<string, unknown>) => Risk);

const action = (args: Record<string, unknown>) => String(args.action ?? "");

export const RISK_TABLE: Record<string, Rule> = {
  stacklens_search: "read",
  stacklens_search_companies: "read",
  stacklens_companies_using_product: "read",
  stacklens_vendor_coverage: "read",
  stacklens_adopter_filter_values: "read",
  stacklens_company_technographics: "read",
  stacklens_unlocked_technographics: "read",
  stacklens_unlocked_filter_values: "read",
  stacklens_company_job_evidence: "read",
  stacklens_company_jobs: "read",
  stacklens_get_company: "read",
  stacklens_find_product: "read",
  stacklens_resolve: "read",
  stacklens_catalog_vocabulary: "read",
  stacklens_vendor_products: "read",
  stacklens_spend_breakdown: "read",
  stacklens_credit_balance: "read",
  stacklens_get_org: "read",
  stacklens_diagnose_access: "read",
  stacklens_explain_detector_rules: "read",
  stacklens_list_detectors: "read",
  stacklens_detector_scope: "read",
  stacklens_preview_detector_rule: "read",
  stacklens_get_detections: "read",
  stacklens_list_tables: "read",
  stacklens_read_table: "read",
  stacklens_detector_companies: "read",
  stacklens_company_filter_values: "read",
  stacklens_detector_filter_values: "read",
  stacklens_detector_progress: "read",
  stacklens_get_download: "read",
  stacklens_list_company_lists: "read",
  stacklens_get_webhook: "read",
  stacklens_get_product: "read",
  stacklens_search_docs: "read",
  stacklens_get_doc: "read",

  // `dry_run: true` prices and charges nothing.
  stacklens_unlock_company: (a) => (a.dry_run === true ? "read" : "spend"),
  stacklens_quote_technographics: "read",
  stacklens_buy_technographics: "spend",

  // Each released finding costs a credit, in the background.
  stacklens_create_detector: "standing",
  stacklens_create_catalogue_watch: "standing",
  stacklens_manage_detectors: (a) =>
    ["resume", "unarchive", "revise", "rescope", "set_cap"].includes(action(a)) ? "standing" : action(a) === "archive" ? "confirm" : "write",
  stacklens_review_detection: "write",

  // Free, but the rows count against the daily row budget; the file lands in Downloads.
  stacklens_export_detections: "write",
  stacklens_export_company_list: "write",
  stacklens_export_rows: "write",

  stacklens_manage_tables: (a) =>
    action(a) === "set_growth" && a.list_growth === "auto" ? "standing" : ["archive", "remove_companies"].includes(action(a)) ? "confirm" : "write",
  stacklens_manage_company_lists: (a) =>
    ["delete", "delete_many", "remove", "replace", "archive", "archive_many", "forget_aliases", "decline_all", "reject_rows"].includes(action(a)) &&
    a.dry_run !== true
      ? "confirm"
      : "write",
  stacklens_manage_projects: (a) => (action(a) === "archive" ? "confirm" : action(a) === "list" ? "read" : "write"),
  stacklens_manage_notifications: (a) => (action(a) === "mark_read" ? "write" : "read"),
  // create/update/test send to an outside URL; delete is final.
  stacklens_manage_webhooks: (a) =>
    ["list", "deliveries", "list_events"].includes(action(a)) ? "read" : ["create", "update", "delete", "test"].includes(action(a)) ? "confirm" : "write",
  // invite sends real email; set_role/remove_member change a person's access.
  stacklens_manage_team: (a) =>
    ["list", "list_members", "list_invitations"].includes(action(a)) ? "read" : ["invite", "set_role", "remove_member"].includes(action(a)) ? "confirm" : "write",
};

/**
 * The server is the source of truth (lead, 09.12): `_meta["ai.stacklens/spends"]` decides whether a
 * call can cost credits, `destructiveHint` whether it needs a "this deletes" confirmation. The table
 * above stays for two jobs the per-tool flags cannot do: telling `list` from `delete` inside an
 * action-dependent tool, and telling "charges now" (priced first) from "charges later" (needs a cap).
 * With no `_meta` (an older server) the table alone decides.
 */
export function riskOf(tool: string, args: Record<string, unknown>, ann?: ToolAnnotations, meta?: ToolMeta): Risk {
  const rule = RISK_TABLE[tool];
  const spends = meta?.["ai.stacklens/spends"];
  let r: Risk;
  if (rule === undefined) {
    // A tool newer than this CLI: only the server's flags can classify it.
    r = spends === true ? "spend" : ann?.readOnlyHint ? "read" : ann?.destructiveHint || spends === undefined ? "confirm" : "write";
    return r;
  }
  r = typeof rule === "function" ? rule(args) : rule;
  if (typeof rule !== "function") {
    // A whole-tool rule: the server's flags may RAISE it.
    if (spends === true && ORDER[r] < ORDER.standing && !ann?.readOnlyHint) r = "spend";
    if (ann?.destructiveHint && ORDER[r] < ORDER.confirm) r = "confirm";
  }
  // The server says this tool never charges: a spend level here is stale; still ask, never price.
  if (spends === false && (r === "spend" || r === "standing")) r = "confirm";
  return r;
}

export function needsConsent(r: Risk): boolean {
  return ORDER[r] >= ORDER.confirm;
}

export const RISK_LABEL: Record<Risk, string> = {
  read: "free",
  write: "changes data",
  confirm: "asks first",
  spend: "spends credits",
  standing: "spends credits over time",
};
