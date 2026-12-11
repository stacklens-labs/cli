/**
 * The curated command map: "noun verb" → MCP tool. ONE file, so the coverage guard
 * (test/commands.test.ts) can prove every tool in the snapshot has a home here or a reason in
 * RAW_ONLY. Anything not curated is still reachable: `stacklens tools call <tool>`.
 *
 * Flags are generated from the tool's inputSchema; a command only names its positionals, the
 * arguments it fixes (`action` of the manage_* tools) and examples.
 */
export interface Positional {
  /** Shown in usage: `<slug>`. */
  name: string;
  /** Tool property it fills. */
  prop: string;
  /** Takes all remaining words (the prop is an array). */
  variadic?: boolean;
  optional?: boolean;
  /** Turn the word into the argument value (e.g. `software:hubspot` → {catalog_type, slug}). */
  transform?: "scope" | "args.table_id";
}

export type Flow = "unlock" | "buy" | "export";

export interface CommandDef {
  path: string[];
  aliases?: string[][];
  tool: string;
  summary: string;
  positionals?: Positional[];
  fixed?: Record<string, unknown>;
  /** Props not offered as flags (besides fixed + positionals). */
  hide?: string[];
  examples?: string[];
  flow?: Flow;
  /** Runs on the docs MCP door (no key). */
  docs?: boolean;
}

const slug = (prop = "company_slug"): Positional => ({ name: "slug", prop });
const ct: Positional = { name: "catalog_type", prop: "catalog_type" };
const pslug: Positional = { name: "slug", prop: "slug" };

export const COMMANDS: CommandDef[] = [
  // ── search & resolve ──────────────────────────────────────────────────────────────────────
  {
    path: ["search"], tool: "stacklens_search", summary: "Look up a name across companies, technologies, software and vendors",
    positionals: [{ name: "query", prop: "q" }],
    examples: ["stacklens search hubspot", "stacklens search snowflake --types software --types vendor"],
  },
  {
    path: ["resolve", "companies"], tool: "stacklens_resolve", summary: "Match domains, LinkedIn links or names to companies",
    positionals: [{ name: "company", prop: "companies", variadic: true }], hide: ["products"],
    examples: ["stacklens resolve companies stripe.com linkedin.com/company/notionhq \"Acme GmbH\""],
  },
  {
    path: ["resolve", "products"], tool: "stacklens_resolve", summary: "Match product names or sites to the catalogue",
    positionals: [{ name: "product", prop: "products", variadic: true }], hide: ["companies"],
    examples: ["stacklens resolve products hubspot.com Snowflake"],
  },

  // ── companies ──────────────────────────────────────────────────────────────────────────────
  {
    path: ["companies", "search"], aliases: [["companies", "list"]], tool: "stacklens_search_companies",
    summary: "Search companies with filters (country, size, stack …)",
    positionals: [{ name: "query", prop: "q", optional: true }],
    examples: [
      "stacklens companies search --country DE --employees-min 200 --uses software:salesforce-sales-cloud",
      "stacklens companies search fintech --all --max-rows 500 -o csv > fintech.csv",
    ],
  },
  {
    path: ["companies", "get"], aliases: [["companies", "show"]], tool: "stacklens_get_company", summary: "One company's profile",
    positionals: [slug()], hide: ["id"], examples: ["stacklens companies get stripe"],
  },
  {
    path: ["companies", "stack"], aliases: [["companies", "technographics"]], tool: "stacklens_company_technographics",
    summary: "What a company runs (technologies and software)", positionals: [slug()],
    examples: ["stacklens companies stack stripe --label High --label Verified"],
  },
  {
    path: ["companies", "jobs"], tool: "stacklens_company_jobs", summary: "A company's job postings", positionals: [slug()],
    examples: ["stacklens companies jobs stripe --months 3 --work-type remote"],
  },
  {
    path: ["companies", "evidence"], tool: "stacklens_company_job_evidence", summary: "The job postings behind one stack row",
    positionals: [slug(), ct, { name: "master_id", prop: "master_id" }],
    examples: ["stacklens companies evidence stripe software 1234"],
  },
  {
    path: ["companies", "filter-values"], tool: "stacklens_company_filter_values", summary: "Values a company filter can take under your query",
    positionals: [{ name: "column", prop: "column" }], examples: ["stacklens companies filter-values industry --filters country=DE"],
  },
  {
    path: ["companies", "quote"], tool: "stacklens_unlock_company", summary: "Price unlocking companies (free)",
    positionals: [{ name: "slug", prop: "companies", variadic: true }], fixed: { dry_run: true }, hide: ["company_slug", "company_slugs"],
    examples: ["stacklens companies quote stripe notion-so"],
  },
  {
    path: ["companies", "unlock"], tool: "stacklens_unlock_company", summary: "Reveal companies for credits (prices first, then asks)",
    positionals: [{ name: "slug", prop: "companies", variadic: true, optional: true }], hide: ["company_slug", "company_slugs", "dry_run"],
    flow: "unlock",
    examples: ["stacklens companies unlock stripe notion-so", "stacklens companies unlock --company-list-id <id> --yes --max-credits 200"],
  },

  // ── products / vendors / catalogue ─────────────────────────────────────────────────────────
  {
    path: ["products", "find"], aliases: [["products", "search"]], tool: "stacklens_find_product",
    summary: "Find technologies, software and vendors in the catalogue", positionals: [{ name: "query", prop: "q", optional: true }],
    examples: ["stacklens products find crm --catalog-type software", "stacklens products find --website hubspot.com"],
  },
  {
    path: ["products", "get"], aliases: [["products", "show"]], tool: "stacklens_get_product", summary: "One product's profile",
    positionals: [ct, pslug], examples: ["stacklens products get software hubspot-crm"],
  },
  {
    path: ["products", "companies"], aliases: [["products", "adopters"]], tool: "stacklens_companies_using_product",
    summary: "Companies that use a product", positionals: [ct, pslug],
    examples: ["stacklens products companies technology kubernetes --country DE --confidence High"],
  },
  {
    path: ["products", "filter-values"], tool: "stacklens_adopter_filter_values", summary: "Filter values among a product's adopters",
    positionals: [ct, pslug, { name: "column", prop: "column" }],
    examples: ["stacklens products filter-values technology kubernetes country"],
  },
  {
    path: ["vendors", "get"], tool: "stacklens_get_product", summary: "One vendor's profile", positionals: [pslug], fixed: { catalog_type: "vendor" },
    examples: ["stacklens vendors get hubspot"],
  },
  {
    path: ["vendors", "products"], tool: "stacklens_vendor_products", summary: "A vendor's products", positionals: [pslug],
    examples: ["stacklens vendors products hubspot"],
  },
  {
    path: ["vendors", "coverage"], tool: "stacklens_vendor_coverage", summary: "How a vendor's adoption is detected, over time", positionals: [pslug],
    examples: ["stacklens vendors coverage hubspot --range 90d"],
  },
  {
    path: ["vendors", "companies"], tool: "stacklens_companies_using_product", summary: "Companies that use a vendor", positionals: [pslug],
    fixed: { catalog_type: "vendor" }, examples: ["stacklens vendors companies hubspot --country FR"],
  },
  ...(["categories", "industries", "locations", "job-functions"] as const).map(
    (w): CommandDef => ({
      path: ["catalog", w], tool: "stacklens_catalog_vocabulary", summary: `Catalogue vocabulary: ${w.replace("-", " ")}`,
      fixed: { what: w.replace("-", "_") }, examples: [`stacklens catalog ${w}${w === "locations" ? " --country DE" : ""}`],
    }),
  ),

  // ── technographics (your library, and buying it) ──────────────────────────────────────────
  {
    path: ["technographics", "list"], aliases: [["library"]], tool: "stacklens_unlocked_technographics",
    summary: "Your unlocked companies × products", examples: ["stacklens technographics list --sort score --order desc"],
  },
  {
    path: ["technographics", "filter-values"], tool: "stacklens_unlocked_filter_values", summary: "Filter values in your library",
    positionals: [{ name: "column", prop: "column" }], examples: ["stacklens technographics filter-values company_hq_country"],
  },
  {
    path: ["technographics", "quote"], tool: "stacklens_quote_technographics", summary: "Price every adopter of products (free)",
    positionals: [{ name: "type:slug", prop: "scopes", variadic: true, transform: "scope" }],
    examples: ["stacklens technographics quote software:hubspot-crm --filters country=DE"],
  },
  {
    path: ["technographics", "buy"], tool: "stacklens_buy_technographics", summary: "Buy every adopter of products (quotes, asks, then buys)",
    positionals: [{ name: "type:slug", prop: "scopes", variadic: true, transform: "scope", optional: true }],
    flow: "buy",
    examples: ["stacklens technographics buy software:hubspot-crm --filters country=DE", "stacklens technographics buy --quote-token qt_… --yes"],
  },

  // ── credits & account ──────────────────────────────────────────────────────────────────────
  { path: ["credits", "balance"], aliases: [["credits"]], tool: "stacklens_credit_balance", summary: "Credits left and limits", examples: ["stacklens credits"] },
  { path: ["credits", "spend"], tool: "stacklens_spend_breakdown", summary: "What spent the credits", examples: ["stacklens credits spend --days 30"] },
  { path: ["credits", "usage"], tool: "stacklens_diagnose_access", summary: "Today's row budget and rate limit", fixed: { what: "usage" } },
  {
    path: ["account"], aliases: [["me"]], tool: "stacklens_diagnose_access", summary: "This key: team, plan, scopes, limits",
    positionals: [{ name: "what", prop: "what", optional: true }], examples: ["stacklens account", "stacklens account keys"],
  },
  { path: ["keys", "list"], aliases: [["keys"]], tool: "stacklens_diagnose_access", summary: "The team's API keys (prefix and scopes)", fixed: { what: "keys" } },
  { path: ["org"], aliases: [["org", "get"]], tool: "stacklens_get_org", summary: "Your organisation (admin key)" },

  // ── team ───────────────────────────────────────────────────────────────────────────────────
  { path: ["team", "list"], tool: "stacklens_manage_team", summary: "Teams this key can see", fixed: { action: "list" } },
  { path: ["team", "create"], tool: "stacklens_manage_team", summary: "Create a team", fixed: { action: "create" }, positionals: [{ name: "name", prop: "name" }] },
  {
    path: ["team", "rename"], tool: "stacklens_manage_team", summary: "Rename a team", fixed: { action: "rename" },
    positionals: [{ name: "team_id", prop: "team_id" }, { name: "name", prop: "name" }],
  },
  {
    path: ["team", "members"], tool: "stacklens_manage_team", summary: "People on a team", fixed: { action: "list_members" },
    positionals: [{ name: "team_id", prop: "team_id" }],
  },
  {
    path: ["team", "set-role"], tool: "stacklens_manage_team", summary: "Change a member's role (asks first)", fixed: { action: "set_role" },
    positionals: [{ name: "team_id", prop: "team_id" }, { name: "user_id", prop: "user_id" }, { name: "role", prop: "role" }],
  },
  {
    path: ["team", "remove-member"], tool: "stacklens_manage_team", summary: "Remove a member (asks first)", fixed: { action: "remove_member" },
    positionals: [{ name: "team_id", prop: "team_id" }, { name: "user_id", prop: "user_id" }],
  },
  {
    path: ["team", "invitations"], tool: "stacklens_manage_team", summary: "Pending invitations", fixed: { action: "list_invitations" },
    positionals: [{ name: "team_id", prop: "team_id" }],
  },
  {
    path: ["team", "invite"], tool: "stacklens_manage_team", summary: "Invite people by email (sends real email, asks first)", fixed: { action: "invite" },
    positionals: [{ name: "team_id", prop: "team_id" }, { name: "email", prop: "emails", variadic: true }],
    examples: ["stacklens team invite <team_id> ana@acme.com --role member"],
  },
  {
    path: ["team", "revoke-invitation"], tool: "stacklens_manage_team", summary: "Take back an invitation", fixed: { action: "revoke_invitation" },
    positionals: [{ name: "team_id", prop: "team_id" }, { name: "invitation_id", prop: "invitation_id" }],
  },

  // ── detectors ──────────────────────────────────────────────────────────────────────────────
  { path: ["detectors", "list"], tool: "stacklens_list_detectors", summary: "Your detectors" },
  { path: ["detectors", "rules"], aliases: [["detectors", "grammar"]], tool: "stacklens_explain_detector_rules", summary: "Rule grammar, data sources and signals" },
  {
    path: ["detectors", "scope"], tool: "stacklens_detector_scope", summary: "How many documents/companies a scope covers",
    examples: ["stacklens detectors scope --data-source job_postings --filters country_en=Germany"],
  },
  {
    path: ["detectors", "preview"], tool: "stacklens_preview_detector_rule", summary: "Try a rule on recent documents (free)",
    // A rule the server accepts as written (dev e2e 11.12: the old `{"any":[…]}` example was refused, it has no version).
    examples: ["stacklens detectors preview --rule '{\"version\":1,\"root\":{\"id\":\"t1\",\"type\":\"term\",\"value\":\"snowflake\"}}'"],
  },
  {
    path: ["detectors", "create"], tool: "stacklens_create_detector", summary: "Create a detector (each finding costs a credit; asks first)",
    examples: ["stacklens detectors create --name 'Snowflake hiring' --run-mode live --rule @rule.json --daily-cap 50"],
  },
  {
    path: ["detectors", "watch"], aliases: [["watches", "create"]], tool: "stacklens_create_catalogue_watch",
    summary: "Watch catalogue changes for products (asks first)",
    examples: ["stacklens detectors watch --name 'Snowflake adopters' --run-mode live --terms software:snowflake --signals '[{\"id\":\"detected\"}]'"],
  },
  {
    path: ["detectors", "detections"], aliases: [["detections", "list"]], tool: "stacklens_get_detections", summary: "A detector's findings",
    positionals: [{ name: "detector_id", prop: "detector_id" }], examples: ["stacklens detectors detections <id> --llm-status verified --all"],
  },
  {
    path: ["detectors", "companies"], tool: "stacklens_detector_companies", summary: "Companies a detector found",
    positionals: [{ name: "detector_id", prop: "detector_id" }],
  },
  {
    path: ["detectors", "filter-values"], tool: "stacklens_detector_filter_values", summary: "Filter values among a detector's results",
    positionals: [{ name: "detector_id", prop: "detector_id" }, { name: "column", prop: "column" }],
  },
  {
    path: ["detectors", "progress"], tool: "stacklens_detector_progress", summary: "Backfill progress", positionals: [{ name: "detector_id", prop: "detector_id" }],
  },
  {
    path: ["detectors", "export"], tool: "stacklens_export_detections", summary: "Export findings to a file", flow: "export",
    positionals: [{ name: "detector_id", prop: "detector_id" }], examples: ["stacklens detectors export <id> --format xlsx --save findings.xlsx"],
  },
  {
    path: ["detectors", "review"], tool: "stacklens_review_detection", summary: "Mark a finding verified, declined or unclear",
    positionals: [{ name: "detector_id", prop: "detector_id" }, { name: "detection_id", prop: "detection_id" }, { name: "verdict", prop: "verdict" }],
  },
  ...(["pause", "resume", "rename", "revise", "archive", "unarchive", "set-cap", "rescope"] as const).map(
    (a): CommandDef => ({
      path: ["detectors", a], tool: "stacklens_manage_detectors",
      summary: {
        pause: "Pause a detector (stops spending)", resume: "Resume a detector (asks first)", rename: "Rename a detector",
        revise: "Replace a detector's rule (asks first)", archive: "Archive a detector (asks first)", unarchive: "Bring an archived detector back (paused)",
        "set-cap": "Cap findings per day / in total", rescope: "Point a detector at another table or list",
      }[a],
      fixed: { action: a.replace("-", "_") },
      positionals: [{ name: "detector_id", prop: "detector_id" }, ...(a === "rename" ? [{ name: "name", prop: "name" }] : [])],
    }),
  ),

  // ── tables, projects, company lists ────────────────────────────────────────────────────────
  { path: ["tables", "list"], tool: "stacklens_list_tables", summary: "Your saved tables" },
  {
    path: ["tables", "read"], aliases: [["tables", "get"]], tool: "stacklens_read_table", summary: "Companies in a table",
    positionals: [{ name: "table_id", prop: "table_id" }], examples: ["stacklens tables read <id> --all -o csv"],
  },
  ...(
    [
      ["create", "Create a table", [{ name: "name", prop: "name" }]],
      ["add", "Add companies to a table", [{ name: "table_id", prop: "table_id" }, { name: "slug", prop: "companies", variadic: true }], "add_companies"],
      ["remove", "Remove companies from a table (asks first)", [{ name: "table_id", prop: "table_id" }, { name: "slug", prop: "companies", variadic: true }], "remove_companies"],
      ["rename", "Rename a table", [{ name: "table_id", prop: "table_id" }, { name: "name", prop: "name" }]],
      ["move", "Move a table into a project", [{ name: "table_id", prop: "table_id" }, { name: "project_id", prop: "project_id", optional: true }]],
      ["archive", "Archive a table (asks first)", [{ name: "table_id", prop: "table_id" }]],
      ["unarchive", "Unarchive a table", [{ name: "table_id", prop: "table_id" }]],
      ["set-growth", "How a list-following table grows (auto spends; asks first)", [{ name: "table_id", prop: "table_id" }], "set_growth"],
    ] as Array<[string, string, Positional[], string?]>
  ).map(([verb, summary, positionals, act]): CommandDef => ({
    path: ["tables", verb], tool: "stacklens_manage_tables", summary, positionals, fixed: { action: act ?? verb },
  })),
  {
    path: ["tables", "export"], tool: "stacklens_export_rows", summary: "Export a table (your unlocked rows) to a file", flow: "export",
    fixed: { source: "unlocked" }, positionals: [{ name: "table_id", prop: "args", transform: "args.table_id" }],
    examples: ["stacklens tables export <table_id> --format csv --save table.csv"],
  },
  { path: ["projects", "list"], tool: "stacklens_manage_projects", summary: "Projects (folders of tables)", fixed: { action: "list" } },
  { path: ["projects", "create"], tool: "stacklens_manage_projects", summary: "Create a project", fixed: { action: "create" }, positionals: [{ name: "name", prop: "name" }] },
  {
    path: ["projects", "rename"], tool: "stacklens_manage_projects", summary: "Rename a project", fixed: { action: "rename" },
    positionals: [{ name: "project_id", prop: "project_id" }, { name: "name", prop: "name" }],
  },
  { path: ["projects", "archive"], tool: "stacklens_manage_projects", summary: "Archive a project (asks first)", fixed: { action: "archive" }, positionals: [{ name: "project_id", prop: "project_id" }] },
  { path: ["projects", "unarchive"], tool: "stacklens_manage_projects", summary: "Unarchive a project", fixed: { action: "unarchive" }, positionals: [{ name: "project_id", prop: "project_id" }] },

  { path: ["lists", "list"], aliases: [["lists"]], tool: "stacklens_list_company_lists", summary: "Your company lists", hide: ["list_id"] },
  {
    path: ["lists", "get"], aliases: [["lists", "rows"]], tool: "stacklens_list_company_lists", summary: "A company list and its rows",
    positionals: [{ name: "list_id", prop: "list_id" }], examples: ["stacklens lists get <id> --needs-check"],
  },
  {
    path: ["lists", "create"], tool: "stacklens_manage_company_lists", summary: "Create a company list (rows via --rows @file.json)",
    fixed: { action: "create" }, positionals: [{ name: "name", prop: "name" }],
    examples: ["stacklens lists create 'Q1 targets' --rows @rows.json --primary-key website"],
  },
  {
    path: ["lists", "manage"], tool: "stacklens_manage_company_lists",
    summary: "Any list action: add, remove, resolve, confirm, rename, archive, delete … (see --help)",
    positionals: [{ name: "action", prop: "action" }, { name: "list_id", prop: "list_id", optional: true }],
    examples: ["stacklens lists manage add <list_id> --rows @more.json", "stacklens lists manage delete_preview <list_id>"],
  },
  {
    path: ["lists", "export"], tool: "stacklens_export_company_list", summary: "Export a company list to a file", flow: "export",
    positionals: [{ name: "list_id", prop: "list_id" }], examples: ["stacklens lists export <id> --format xlsx --save list.xlsx"],
  },

  // ── exports & downloads ────────────────────────────────────────────────────────────────────
  {
    path: ["export"], tool: "stacklens_export_rows", summary: "Export any grid to a file (unlocked, adopters, company_stack …)", flow: "export",
    positionals: [{ name: "source", prop: "source" }],
    examples: ["stacklens export adopters --args catalog_type=technology --args slug=kubernetes --save k8s.csv"],
  },
  {
    path: ["downloads", "list"], aliases: [["downloads"]], tool: "stacklens_get_download", summary: "Your exported files", hide: ["download_id"],
  },
  {
    path: ["downloads", "get"], tool: "stacklens_get_download", summary: "A fresh link to an exported file (--save to download)", flow: "export",
    positionals: [{ name: "download_id", prop: "download_id" }], hide: ["scope", "cursor", "page_size"],
  },

  // ── webhooks & notifications ───────────────────────────────────────────────────────────────
  { path: ["webhooks", "list"], tool: "stacklens_manage_webhooks", summary: "Your webhook subscriptions", fixed: { action: "list" } },
  { path: ["webhooks", "events"], tool: "stacklens_manage_webhooks", summary: "Event names you can subscribe to", fixed: { action: "list_events" } },
  { path: ["webhooks", "get"], tool: "stacklens_get_webhook", summary: "One subscription", positionals: [{ name: "webhook_id", prop: "webhook_id" }] },
  {
    path: ["webhooks", "create"], tool: "stacklens_manage_webhooks", summary: "Subscribe a URL (asks first; the secret is shown once)", fixed: { action: "create" },
    positionals: [{ name: "url", prop: "url" }],
    examples: ["stacklens webhooks create https://example.com/hook --event-types detection.* --detector-id <id>"],
  },
  ...(["update", "pause", "resume", "delete", "test", "deliveries"] as const).map(
    (a): CommandDef => ({
      path: ["webhooks", a], tool: "stacklens_manage_webhooks",
      summary: { update: "Change a subscription (asks first)", pause: "Pause deliveries", resume: "Resume deliveries", delete: "Delete a subscription (asks first)", test: "Send a sample event (asks first)", deliveries: "Recent delivery attempts and errors" }[a],
      fixed: { action: a }, positionals: [{ name: "webhook_id", prop: "webhook_id" }],
    }),
  ),
  { path: ["notifications", "list"], aliases: [["notifications"]], tool: "stacklens_manage_notifications", summary: "Your notifications", fixed: { action: "list" } },
  {
    path: ["notifications", "read"], tool: "stacklens_manage_notifications", summary: "Mark notifications read by id",
    fixed: { action: "mark_read" }, positionals: [{ name: "id", prop: "ids", variadic: true }], hide: ["all"],
  },
  {
    path: ["notifications", "read-all"], tool: "stacklens_manage_notifications", summary: "Mark every notification read",
    fixed: { action: "mark_read", all: true },
  },

  // ── docs (docs.stacklens.ai MCP, no key needed) ────────────────────────────────────────────
  { path: ["docs", "search"], tool: "search_docs", docs: true, summary: "Search the documentation", positionals: [{ name: "query", prop: "query" }], examples: ["stacklens docs search \"detector rules\""] },
  { path: ["docs", "read"], aliases: [["docs", "get"]], tool: "get_page", docs: true, summary: "Read a documentation page", positionals: [{ name: "path", prop: "path" }], examples: ["stacklens docs read /api/errors"] },
  { path: ["docs", "pages"], tool: "list_pages", docs: true, summary: "List documentation pages" },
  { path: ["docs", "methods"], tool: "list_api_methods", docs: true, summary: "List API methods" },
  { path: ["docs", "method"], tool: "get_api_method", docs: true, summary: "Read one API method", positionals: [{ name: "name", prop: "name" }], examples: ["stacklens docs method 'GET /v1/catalog/categories'"] },
];

/**
 * Product tools with no curated command, each with the reason. Still callable with
 * `stacklens tools call <name>`.
 */
export const RAW_ONLY: Record<string, string> = {
  stacklens_search_docs: "Same documentation as `stacklens docs search`, which needs no key (docs MCP door).",
  stacklens_get_doc: "Same pages as `stacklens docs read`, which needs no key (docs MCP door).",
};

export const GROUP_SUMMARY: Record<string, string> = {
  search: "Look up any name",
  resolve: "Match your data to Stacklens ids",
  companies: "Search, read and unlock companies",
  products: "Technologies, software and vendors in the catalogue",
  vendors: "Vendors and their products",
  catalog: "Categories, industries, locations, job functions",
  technographics: "Your library, and buying every adopter of a product",
  credits: "Balance, spend, usage",
  account: "What this key can do",
  keys: "The team's API keys",
  org: "Your organisation",
  team: "Teams, members, invitations",
  detectors: "Detectors and their findings",
  tables: "Saved tables",
  projects: "Folders of tables",
  lists: "Company lists",
  export: "Export a grid to a file",
  downloads: "Exported files",
  webhooks: "Push notifications to your server",
  notifications: "What happened while you were away",
  docs: "Documentation (no key needed)",
  tools: "Every MCP tool, raw: list, describe, call",
  library: "Your unlocked companies × products",
  me: "What this key can do",
};

export function allPaths(c: CommandDef): string[][] {
  return [c.path, ...(c.aliases ?? [])];
}

/** Longest command whose path is a prefix of `words`. */
export function findCommand(words: string[]): { cmd: CommandDef; used: number } | undefined {
  let best: { cmd: CommandDef; used: number } | undefined;
  for (const c of COMMANDS) {
    for (const p of allPaths(c)) {
      if (p.length <= words.length && p.every((w, i) => words[i] === w) && (!best || p.length > best.used)) best = { cmd: c, used: p.length };
    }
  }
  return best;
}

export function commandsUnder(prefix: string[]): CommandDef[] {
  return COMMANDS.filter((c) => c.path.length > prefix.length && prefix.every((w, i) => c.path[i] === w));
}

export function curatedTools(): Set<string> {
  return new Set(COMMANDS.filter((c) => !c.docs).map((c) => c.tool));
}

// ─── tool names → commands a person types (TASK-4060) ───────────────────────────────────────────

/** The command for a `{tool, args}` hint (`next`, `actions.*`), or undefined when no curated command fits. */
export function commandForHint(h: { tool: string; args?: Record<string, unknown> }): string | undefined {
  const args = h.args ?? {};
  for (const c of COMMANDS) {
    if (c.tool !== h.tool || c.docs) continue;
    if (Object.entries(c.fixed ?? {}).some(([k, v]) => args[k] !== v)) continue;
    const rest = { ...args };
    for (const k of Object.keys(c.fixed ?? {})) delete rest[k];
    const words: string[] = [];
    let ok = true;
    for (const p of c.positionals ?? []) {
      let v = rest[p.prop];
      // `unlock <slug>` fills `companies`; a hint names the one company as `company_slug`.
      if (v === undefined && p.variadic) {
        const alt = (c.hide ?? []).find((k) => rest[k] !== undefined && !Array.isArray(rest[k]));
        if (alt) {
          v = rest[alt];
          delete rest[alt];
        }
      } else delete rest[p.prop];
      if (v === undefined) {
        if (p.optional) continue;
        ok = false;
        break;
      }
      // A scope object is typed as its word (`technographics quote software:hubspot-crm`); any other object has no
      // word, so this command cannot be written and the next one is tried (dev e2e 11.12: "quote '[object Object]'").
      const typed = (Array.isArray(v) ? v : [v]).map(asWord);
      if (typed.some((x) => x === undefined)) {
        ok = false;
        break;
      }
      words.push(...typed.map((x) => quoteWord(x!)));
    }
    if (!ok) continue;
    for (const [k, v] of Object.entries(rest)) {
      if (v === undefined || v === null || typeof v === "object") continue;
      words.push(`--${k.replace(/_/g, "-")}`, quoteWord(String(v)));
    }
    return ["stacklens", ...c.path, ...words].join(" ");
  }
  return undefined;
}

function asWord(x: unknown): string | undefined {
  if (x === null || typeof x !== "object") return String(x);
  const o = x as Record<string, unknown>;
  const type = o.catalog_type ?? o.type;
  return typeof type === "string" && typeof o.slug === "string" ? `${type}:${o.slug}` : undefined;
}

function quoteWord(w: string): string {
  return /^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/** The command that runs a tool (no arguments), for prose: `stacklens_search` → `stacklens search`. */
export function commandForTool(tool: string): string | undefined {
  const c = COMMANDS.find((x) => x.tool === tool && !x.docs && !x.fixed?.dry_run);
  return c ? `stacklens ${c.path.join(" ")}` : undefined;
}

/** The command this process runs: a message naming its tool means THIS command, not the tool's first one. */
let current: { tool: string; path: string[] } | undefined;
export function setCurrentCommand(c: { tool: string; path: string[]; docs?: boolean } | undefined): void {
  current = c && !c.docs ? { tool: c.tool, path: c.path } : undefined;
}

/**
 * Server messages are written for agents and name MCP tools; a person at a terminal gets the command instead.
 * `stacklens_manage_team` in an error of `team members` is `stacklens team members`, not the tool's first command
 * (Mac QA 0.1.8: all three team commands said `team list`), and "stacklens_x `action: resolve`" names the command of
 * that action (it said `lists create action resolve`).
 */
export function humanizeToolNames(text: string): string {
  return text
    .replace(/`?\b(stacklens_[a-z_]+)\b`?(?:(?: with| and)? `?action:? ?`?([a-z_]+)`?)?/g, (m, tool: string, action?: string) => {
      if (action) {
        const byAction = COMMANDS.find((x) => x.tool === tool && !x.docs && x.fixed?.action === action);
        if (byAction) return `\`stacklens ${byAction.path.join(" ")}\``;
        // No command of its own: the tool's general command with the action as a flag (`lists manage --action resolve`),
        // never the tool's first command (Mac QA 0.1.8: "pick one with `stacklens lists create` action resolve").
        const general = COMMANDS.find((x) => x.tool === tool && !x.docs && x.fixed?.action === undefined);
        if (general) return `\`stacklens ${general.path.join(" ")} --action ${action}\``;
      }
      const cmd = current?.tool === tool ? `stacklens ${current.path.join(" ")}` : commandForTool(tool);
      if (!cmd) return m;
      return action ? `\`${cmd}\`` + m.slice(m.indexOf(tool) + tool.length).replace(/^`/, "") : `\`${cmd}\``;
    })
    .replace(new RegExp(`\`?\\b(${DOCS_TOOLS.join("|")})\\b\`?`, "g"), (m, tool: string) => {
      // The docs door names its own tools ("Call list_pages…"): the CLI has a command for each (QA 0.1.4).
      const c = COMMANDS.find((x) => x.docs && x.tool === tool);
      return c ? `\`stacklens ${c.path.join(" ")}\`` : m;
    });
}

const DOCS_TOOLS = ["search_docs", "get_page", "list_pages", "list_api_methods", "get_api_method"];
