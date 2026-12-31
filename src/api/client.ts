import type {
  PaginatedResponse,
  SingleResponse,
  Organization,
  Workspace,
  TelegramAccount,
  Contact,
  Property,
  WorkspaceMember,
  CreateContactInput,
  TelegramRawResponse,
} from "./types.js";
import { sleep } from "../lib/rate-limiter.js";

// ── Error classes ──────────────────────────────────────────────────────

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export class ApiAuthError extends ApiError {
  constructor(message = "Unauthorized", body?: unknown) {
    super(message, 401, body);
    this.name = "ApiAuthError";
  }
}

export class RateLimitError extends ApiError {
  public readonly retryAfter: number;

  constructor(retryAfter: number, body?: unknown) {
    super(`Rate limited – retry after ${retryAfter}s`, 429, body);
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
  }
}

/**
 * A list could not be read to the end. Callers that compare against the full
 * list (bulk sync's duplicate check) must stop rather than use what they got.
 */
export class IncompletePaginationError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly reason: string,
    public readonly itemsRead: number,
  ) {
    super(`Could not read every page of ${endpoint}: ${reason} after ${itemsRead} items`);
    this.name = "IncompletePaginationError";
  }
}

// ── Error message extraction ───────────────────────────────────────────

/** Cap detail length so a large body can't flood a Telegram message. */
const MAX_ERROR_DETAIL = 300;

function truncate(text: string): string {
  return text.length > MAX_ERROR_DETAIL
    ? `${text.slice(0, MAX_ERROR_DETAIL - 1)}\u2026`
    : text;
}

function formatIssues(issues: unknown): string | undefined {
  if (!Array.isArray(issues)) return undefined;
  const parts: string[] = [];
  for (const issue of issues) {
    if (typeof issue !== "object" || issue === null) continue;
    const { path, message } = issue as { path?: unknown; message?: unknown };
    if (typeof message !== "string") continue;
    // `path` is an array from zod, a plain string from the property validator.
    const where = Array.isArray(path) ? path.join(".") : typeof path === "string" ? path : "";
    parts.push(where ? `${where}: ${message}` : message);
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

/**
 * Pull the useful text out of an error body.
 *
 * The API wraps Telegram RPC errors as HTTP 400 with the raw MTProto text in
 * `message` (CHANNEL_INVALID, CHAT_ADMIN_REQUIRED, FLOOD_WAIT_42, ...), and
 * property validation failures as a generic message plus a `data.issues` list.
 * Both are far more useful than the bare "Bad Request" status text.
 */
export function extractErrorDetail(body?: string): string | undefined {
  if (!body) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Non-JSON body: usable if it's short prose, useless if it's an HTML page.
    if (trimmed.startsWith("<")) return undefined;
    return truncate(trimmed);
  }

  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { message, code, data } = parsed as {
    message?: unknown;
    code?: unknown;
    data?: unknown;
  };

  const issues =
    typeof data === "object" && data !== null
      ? formatIssues((data as { issues?: unknown }).issues)
      : undefined;

  const base = typeof message === "string" && message ? message : undefined;
  if (base && issues) return truncate(`${base} (${issues})`);
  if (base) return truncate(base);
  if (issues) return truncate(issues);
  if (typeof code === "string" && code) return truncate(code);
  return undefined;
}

/** Build an error message that keeps the server's own explanation. */
export function describeApiError(
  status: number,
  statusText: string,
  body?: string,
): string {
  const detail = extractErrorDetail(body);
  return `API error ${status}: ${detail ?? statusText}`;
}

// ── Client ─────────────────────────────────────────────────────────────

/** Largest page the CRMChat API accepts (`limit` is 1 to 100). */
const CONTACTS_PAGE_SIZE = 100;

/**
 * Pause between pages. CRMChat allows 300 requests a minute for all API keys
 * of one user, and live joins share that budget, so a long read stays near 240.
 */
const PAGE_PAUSE_MS = 250;
const MAX_RATE_LIMIT_RETRIES = 5;
/** A longer Retry-After fails the read instead of holding it for minutes. */
const MAX_RETRY_AFTER_S = 120;
const MAX_TRANSIENT_RETRIES = 2;

/** Read-only failures worth one more try: gateway errors, timeouts, dropped connections. */
function isTransient(err: unknown): boolean {
  if (err instanceof ApiError) return err.status >= 500 && err.status <= 504;
  if (err instanceof DOMException) return err.name === "TimeoutError";
  return err instanceof TypeError; // fetch() rejects with TypeError when the network fails
}

export class CrmChatClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, baseUrl = process.env.CRMCHAT_API_URL ?? "https://api.crmchat.ai/v1") {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, ""); // strip trailing slashes
  }

  // ── Auth / discovery ───────────────────────────────────────────────

  async listOrganizations(): Promise<Organization[]> {
    return this.paginateAll<Organization>("/organizations");
  }

  async listWorkspaces(organizationId: string): Promise<Workspace[]> {
    return this.paginateAll<Workspace>(
      `/workspaces?organizationId=${encodeURIComponent(organizationId)}`,
    );
  }

  /**
   * Workspace members. Note: this endpoint returns a bare `{ data: [...] }`
   * object with no pagination envelope, so it cannot go through paginateAll.
   */
  async listWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
    const res = await this.request<{ data: WorkspaceMember[] }>(
      `/workspaces/${workspaceId}/members`,
    );
    return res.data;
  }

  // ── Telegram accounts ──────────────────────────────────────────────

  async listTelegramAccounts(workspaceId: string): Promise<TelegramAccount[]> {
    return this.paginateAll<TelegramAccount>(
      `/workspaces/${workspaceId}/telegram-accounts`,
    );
  }

  // ── Contacts ───────────────────────────────────────────────────────

  async listContacts(
    workspaceId: string,
    options?: { filter?: Record<string, string | number>; signal?: AbortSignal },
  ): Promise<Contact[]> {
    // Bulk sync reads every contact of the workspace, so use the largest page.
    const query = new URLSearchParams({ limit: String(CONTACTS_PAGE_SIZE) });
    if (options?.filter) {
      for (const [k, v] of Object.entries(options.filter)) {
        query.set(`filter[${k}]`, String(v));
      }
    }
    const qs = query.toString();
    const path = `/workspaces/${workspaceId}/contacts${qs ? `?${qs}` : ""}`;
    return this.paginateAll<Contact>(path, options?.signal);
  }

  async createContact(
    workspaceId: string,
    input: CreateContactInput,
  ): Promise<Contact> {
    const res = await this.request<SingleResponse<Contact>>(
      `/workspaces/${workspaceId}/contacts`,
      { method: "POST", body: JSON.stringify(input) },
    );
    return res.data;
  }

  async updateContact(
    workspaceId: string,
    contactId: string,
    patch: Partial<CreateContactInput>,
  ): Promise<Contact> {
    const res = await this.request<SingleResponse<Contact>>(
      `/workspaces/${workspaceId}/contacts/${contactId}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/merge-patch+json" },
        body: JSON.stringify(patch),
      },
    );
    return res.data;
  }

  // ── Properties ─────────────────────────────────────────────────────

  async listProperties(workspaceId: string, objectType = "contacts"): Promise<Property[]> {
    return this.paginateAll<Property>(
      `/workspaces/${workspaceId}/properties/${objectType}`,
    );
  }

  // ── Telegram Raw (MTProto proxy) ───────────────────────────────────

  async callTelegramRaw(
    workspaceId: string,
    accountId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const res = await this.request<TelegramRawResponse>(
      `/workspaces/${workspaceId}/telegram-accounts/${accountId}/call/${encodeURIComponent(method)}`,
      {
        method: "POST",
        body: JSON.stringify({ params }),
      },
    );
    return res.result;
  }

  // ── Internals ──────────────────────────────────────────────────────

  private async request<T>(
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
    signal?: AbortSignal,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    };

    const res = await fetch(url, {
      method: init?.method,
      headers,
      body: init?.body,
      signal: signal
        ? AbortSignal.any([AbortSignal.timeout(30_000), signal])
        : AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => undefined);
      if (res.status === 401) {
        throw new ApiAuthError("Unauthorized", body);
      }
      if (res.status === 429) {
        const retryAfter = Number(res.headers.get("retry-after")) || 60;
        throw new RateLimitError(retryAfter, body);
      }
      throw new ApiError(
        describeApiError(res.status, res.statusText, body),
        res.status,
        body,
      );
    }

    return (await res.json()) as T;
  }

  /**
   * Follow `cursors.next` until the API says there is no more.
   *
   * There is no page cap: a cap silently drops whatever lies beyond it (it
   * used to stop at 100 pages of 20, so contacts past 2,000 were never seen).
   * A read that cannot finish throws IncompletePaginationError instead of
   * returning part of the list:
   *   - a cursor that came back before (a stuck page or a cycle),
   *   - "more" without a cursor.
   * An empty page with a new cursor is followed.
   */
  private async paginateAll<T>(basePath: string, signal?: AbortSignal): Promise<T[]> {
    const all: T[] = [];
    // Named without the query: a filter can carry a person's Telegram ID.
    const endpoint = basePath.split("?")[0].replace(/\/workspaces\/[^/]+/, "/workspaces/:ws");
    const seenCursors = new Set<string>();
    let cursor: string | null = null;

    for (;;) {
      signal?.throwIfAborted();
      const sep = basePath.includes("?") ? "&" : "?";
      const path: string = cursor
        ? `${basePath}${sep}startingAfter=${encodeURIComponent(cursor)}`
        : basePath;

      const page = await this.requestPage<T>(path, endpoint, signal);
      all.push(...page.data);
      if (!page.hasMore) return all;

      const next = page.cursors.next;
      if (!next) {
        throw new IncompletePaginationError(endpoint, "the API said there was more but gave no cursor", all.length);
      }
      if (seenCursors.has(next)) {
        throw new IncompletePaginationError(endpoint, "a cursor came back a second time", all.length);
      }
      seenCursors.add(next);
      cursor = next;
      await sleep(PAGE_PAUSE_MS, signal);
    }
  }

  /** One page, repeated on 429 (after Retry-After) and on transient failures. */
  private async requestPage<T>(
    path: string,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<PaginatedResponse<T>> {
    let rateLimited = 0;
    let transient = 0;
    for (;;) {
      try {
        return await this.request<PaginatedResponse<T>>(path, undefined, signal);
      } catch (err) {
        if (signal?.aborted) throw signal.reason;
        if (
          err instanceof RateLimitError &&
          rateLimited < MAX_RATE_LIMIT_RETRIES &&
          err.retryAfter <= MAX_RETRY_AFTER_S
        ) {
          rateLimited++;
          console.warn(`[paginateAll] 429 on ${endpoint}, waiting ${err.retryAfter}s (retry ${rateLimited})`);
          await sleep(err.retryAfter * 1000, signal);
          continue;
        }
        if (isTransient(err) && transient < MAX_TRANSIENT_RETRIES) {
          transient++;
          console.warn(`[paginateAll] ${err instanceof Error ? err.name : "error"} on ${endpoint}, retry ${transient}`);
          await sleep(1000 * 2 ** transient, signal);
          continue;
        }
        throw err;
      }
    }
  }
}
