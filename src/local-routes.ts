/**
 * Daemon routes reachable ONLY with the local bearer (never with a private credential or API key).
 * Each entry is an exact (method, path) pair with the single success status the route returns.
 * The daemon's own key-auth allowlist already rejects API keys on these routes; this table is the
 * adapter-side half, and `daemonClient` consults it only when the connection is not in key mode.
 */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export interface LocalRoute {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly path: RegExp;
  /** The one success status; anything else is an error. */
  readonly status: 200 | 201 | 204;
  /** Whether the request carries a JSON object body (otherwise none is allowed). */
  readonly body: boolean;
  /** Success body is returned as text, not parsed as JSON (cookie export may be cookies.txt). */
  readonly text?: boolean;
  /** Validates the query string; absent means no query string at all. */
  readonly query?: (params: URLSearchParams) => boolean;
  /** Success body is raw bytes (a PNG) with the larger `screenshotBytes` cap; others keep 1 MiB. */
  readonly binary?: boolean;
  /** A POST that changes nothing, so an abort is a plain cancellation, never "indeterminate". */
  readonly readOnly?: boolean;
  /** Page-action route: the page error codes map to their own fixed MCP failures. */
  readonly page?: boolean;
  /** Hand-off route: the request timeout follows the body's `wait_s`. */
  readonly human?: boolean;
}

/** Query-string check from a fixed allowlist: known keys only, each once, each value valid. */
const queryOf =
  (allowed: Record<string, (value: string) => boolean>) =>
  (params: URLSearchParams): boolean => {
    const keys = [...params.keys()];
    if (new Set(keys).size !== keys.length) return false;
    return keys.every((key) => Object.hasOwn(allowed, key) && allowed[key]!(params.get(key)!));
  };
const TAB_VALUE = (value: string): boolean => /^[A-Za-z0-9-]{8,64}$/.test(value);
const REF_VALUE = (value: string): boolean => /^[A-Za-z0-9]{1,32}$/.test(value);
const intIn =
  (min: number, max: number) =>
  (value: string): boolean =>
    /^\d{1,6}$/.test(value) && Number(value) >= min && Number(value) <= max;
/** Hand-off request ids are opaque; the daemon owns their shape, so only the charset is bound. */
export const HUMAN_ID = "[A-Za-z0-9_-]{1,64}";
const pagePath = (tail: string): RegExp => new RegExp(`^/v1/profiles/${UUID}/page/${tail}$`);

const exportQuery = (params: URLSearchParams): boolean => {
  const keys = [...params.keys()];
  if (keys.length > 1 || keys.some((key) => key !== "format")) return false;
  const formats = params.getAll("format");
  return formats.every((format) => format === "json" || format === "netscape");
};

export const LOCAL_ROUTES: readonly LocalRoute[] = Object.freeze([
  { method: "POST", path: /^\/v1\/profiles$/, status: 201, body: true },
  { method: "PATCH", path: new RegExp(`^/v1/profiles/${UUID}$`), status: 200, body: true },
  { method: "POST", path: new RegExp(`^/v1/profiles/${UUID}/duplicate$`), status: 201, body: true },
  // No query string is ever allowed here, so `permanent`, `purge` and `cloud` cannot be sent.
  { method: "DELETE", path: new RegExp(`^/v1/profiles/${UUID}$`), status: 204, body: false },
  { method: "POST", path: new RegExp(`^/v1/profiles/${UUID}/restore$`), status: 200, body: true },
  { method: "GET", path: new RegExp(`^/v1/profiles/${UUID}/identity$`), status: 200, body: false },
  // Run state with the CDP endpoint. No query string is allowed; the daemon alone decides access.
  { method: "GET", path: new RegExp(`^/v1/profiles/${UUID}/status$`), status: 200, body: false },
  // The profile's agent rules (read only): the tools that would bypass them check this first.
  {
    method: "GET",
    path: new RegExp(`^/v1/profiles/${UUID}/agent-rules$`),
    status: 200,
    body: false,
  },
  { method: "POST", path: /^\/v1\/proxies$/, status: 201, body: true },
  { method: "POST", path: new RegExp(`^/v1/proxies/${UUID}/check$`), status: 200, body: true },
  { method: "POST", path: new RegExp(`^/v1/proxies/${UUID}/change-ip$`), status: 200, body: true },
  {
    method: "GET",
    path: new RegExp(`^/v1/profiles/${UUID}/cookies$`),
    status: 200,
    body: false,
    text: true,
    query: exportQuery,
  },
  { method: "POST", path: new RegExp(`^/v1/profiles/${UUID}/cookies$`), status: 200, body: true },
  // Page actions. Exact paths; the GET query strings are fixed allowlists.
  {
    method: "GET",
    path: pagePath("snapshot"),
    status: 200,
    body: false,
    page: true,
    query: queryOf({ tab: TAB_VALUE, max_chars: intIn(200, 100_000), max_refs: intIn(1, 20_000) }),
  },
  { method: "POST", path: pagePath("navigate"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("click"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("type"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("fill"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("select"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("key"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("wait"), status: 200, body: true, page: true, readOnly: true },
  {
    method: "GET",
    path: pagePath("screenshot"),
    status: 200,
    body: false,
    page: true,
    binary: true,
    query: queryOf({ tab: TAB_VALUE, ref: REF_VALUE }),
  },
  {
    method: "GET",
    path: pagePath("text"),
    status: 200,
    body: false,
    page: true,
    query: queryOf({ tab: TAB_VALUE, max_chars: intIn(1, 100_000) }),
  },
  { method: "POST", path: pagePath("hover"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("drag"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("scroll"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("upload"), status: 200, body: true, page: true },
  {
    method: "GET",
    path: pagePath("downloads"),
    status: 200,
    body: false,
    page: true,
    query: queryOf({ tab: TAB_VALUE }),
  },
  { method: "POST", path: pagePath("downloads/save"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("evaluate"), status: 200, body: true, page: true },
  {
    method: "POST",
    path: pagePath("extract"),
    status: 200,
    body: true,
    page: true,
    readOnly: true,
  },
  {
    method: "GET",
    path: pagePath("dialogs"),
    status: 200,
    body: false,
    page: true,
    query: queryOf({ tab: TAB_VALUE }),
  },
  { method: "POST", path: pagePath("dialog"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("console"), status: 200, body: true, page: true },
  { method: "POST", path: pagePath("network"), status: 200, body: true, page: true },
  // Hand-off to a person. The create route holds up to `wait_s`; the wait route resumes it.
  {
    method: "POST",
    path: /^\/v1\/profiles\/[^/]+\/human$/,
    status: 200,
    body: true,
    human: true,
  },
  {
    method: "POST",
    path: new RegExp(`^/v1/human/${HUMAN_ID}/wait$`),
    status: 200,
    body: true,
    human: true,
    readOnly: true,
  },
  { method: "GET", path: pagePath("tabs"), status: 200, body: false, page: true },
  { method: "POST", path: pagePath("tabs"), status: 200, body: true, page: true },
]);

export function matchLocalRoute(method: string, pathname: string): LocalRoute | undefined {
  return LOCAL_ROUTES.find((route) => route.method === method && route.path.test(pathname));
}

/** Request-shape check shared by the transport: query string and body presence. */
export function localRequestAllowed(
  route: LocalRoute,
  url: URL,
  body: Buffer,
  isObjectBody: (text: string) => boolean,
): boolean {
  if (route.query) {
    if (url.search !== "" && !route.query(url.searchParams)) return false;
  } else if (url.search !== "") return false;
  return route.body ? isObjectBody(body.toString("utf8")) : body.length === 0;
}

export type DaemonErrorKind =
  | "forbidden"
  | "invalid_request"
  | "profile_running"
  | "profile_synced"
  | "conflict"
  | "upstream"
  | "ref_stale"
  | "not_running"
  | "unsupported_input"
  | "not_editable"
  | "select_failed"
  | "out_of_view"
  | "focus_mismatch"
  | "obscured"
  | "tab_required"
  | "tab_hidden"
  | "destination_blocked"
  | "plan_inactive"
  | "indeterminate"
  | "page_timeout"
  | "no_history"
  | "dialog_pending"
  | "no_dialog"
  | "value_rejected"
  | "download_not_found"
  | "download_not_ready"
  | "save_exists"
  | "url_not_allowed"
  | "ambiguous_name"
  | "human_pending"
  | "human_headless"
  | "human_no_approver"
  | "page_human_pending"
  | "approval_stale"
  | "approval_denied"
  | "approval_unavailable"
  | "approval_target_mismatch"
  | "blocked_domain"
  | "blocked_frame"
  | "ref_required"
  | "frame_target"
  | "rules_unreadable";

/** Daemon page error codes and their fixed MCP failures. Only page routes consult this. */
const PAGE_CODES: Readonly<Record<string, DaemonErrorKind>> = Object.freeze({
  "page.ref_stale": "ref_stale",
  "profile.not_running": "not_running",
  "page.unsupported_input": "unsupported_input",
  "page.not_editable": "not_editable",
  "page.select_failed": "select_failed",
  "page.out_of_view": "out_of_view",
  "page.focus_mismatch": "focus_mismatch",
  "page.obscured": "obscured",
  "page.tab_required": "tab_required",
  "page.tab_hidden": "tab_hidden",
  "page.destination_blocked": "destination_blocked",
  "page.timeout": "page_timeout",
  "page.no_history": "no_history",
  "page.dialog_pending": "dialog_pending",
  "page.no_dialog": "no_dialog",
  "page.value_rejected": "value_rejected",
  "page.download_not_found": "download_not_found",
  "page.download_not_ready": "download_not_ready",
  "page.save_exists": "save_exists",
  "page.url_not_allowed": "url_not_allowed",
  "page.human_pending": "page_human_pending",
  "page.approval_stale": "approval_stale",
  "page.approval_denied": "approval_denied",
  "page.approval_unavailable": "approval_unavailable",
  "page.approval_target_mismatch": "approval_target_mismatch",
  "page.blocked_domain": "blocked_domain",
  "page.blocked_frame": "blocked_frame",
  "page.ref_required": "ref_required",
  "page.frame_target": "frame_target",
  "page.rules_unreadable": "rules_unreadable",
});

/**
 * Daemon codes for a plan or licence refusal (lapsed or suspended workspace, plan limits, licence
 * or engine grant not usable). `licence.required` (signed out) is not one: it stays `forbidden`.
 */
const PLAN_CODES: ReadonlySet<string> = new Set([
  "workspace.lapsed",
  "workspace.suspended",
  "licence.profile_limit",
  "licence.feature",
  "licence.expired",
  "engine.grant_denied",
  "engine.activation_required",
]);

/** Hand-off error codes. Their codes are distinct from every page code, so any local route maps them. */
const HUMAN_CODES: Readonly<Record<string, DaemonErrorKind>> = Object.freeze({
  "human.pending": "human_pending",
  "human.headless": "human_headless",
  "human.no_approver": "human_no_approver",
});

/** Closed mapping of daemon error codes; the daemon's message/details never cross. */
export function mapDaemonError(status: number, body: Buffer, page = false): DaemonErrorKind {
  let code: unknown;
  let reason: unknown;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      code = (parsed as { error?: unknown }).error;
      const details = (parsed as { details?: unknown }).details;
      if (details !== null && typeof details === "object" && !Array.isArray(details))
        reason = (details as { reason?: unknown }).reason;
    }
  } catch {
    code = undefined;
  }
  // A navigation or an input action that timed out may have partly happened: the outcome is
  // unknown. Only a wait that ran out changed nothing.
  if (page && code === "page.timeout" && (reason === "navigation" || reason === "action"))
    return "indeterminate";
  if (code === "validation_failed") return "invalid_request";
  if (page && typeof code === "string" && Object.hasOwn(PAGE_CODES, code)) return PAGE_CODES[code]!;
  if (typeof code === "string" && Object.hasOwn(HUMAN_CODES, code)) return HUMAN_CODES[code]!;
  if (typeof code === "string" && PLAN_CODES.has(code)) return "plan_inactive";
  if (status === 403) return "forbidden"; // any 403 without a page code of its own
  if (code === "profile.ambiguous_name") return "ambiguous_name";
  if (code === "profile.running") return "profile_running";
  if (code === "profile.synced") return "profile_synced";
  // A 409 with an unparseable body stays `upstream`; only a coded conflict is reported as one.
  return status === 409 && typeof code === "string" ? "conflict" : "upstream";
}
