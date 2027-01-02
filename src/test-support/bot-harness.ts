/**
 * Test harness: drives the real handlers through `bot.handleUpdate`.
 *
 *   test ──update──> Telegraf ──> handler ──> ctx.reply / editMessageText
 *                                   │              │
 *                                   │              └─> Telegram.prototype.callApi (stubbed, recorded)
 *                                   └─> CrmChatClient ──> global fetch (fake CRMChat, recorded)
 *
 * Telegraf builds a new Telegram client for every update, so the stub sits
 * on the prototype rather than on `bot.telegram`.
 */
import { vi } from "vitest";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Telegraf, Telegram } from "telegraf";
import { ConfigStore } from "../config/store.js";
import type { Update, UserFromGetMe } from "telegraf/types";
import type { Contact, Property, Workspace, Organization, WorkspaceMember } from "../api/types.js";

// ── Telegram side ────────────────────────────────────────────────────

export interface TelegramCall {
  method: string;
  payload: Record<string, any>;
}

export interface InlineButton {
  text: string;
  callback_data?: string;
}

export function createTestBot() {
  const bot = new Telegraf("123456:TEST-TOKEN");
  bot.botInfo = {
    id: 999,
    is_bot: true,
    first_name: "Test Bot",
    username: "test_bot",
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  } as UserFromGetMe;

  const calls: TelegramCall[] = [];
  let messageId = 1000;
  vi.spyOn(Telegram.prototype, "callApi").mockImplementation((async (
    method: string,
    payload: Record<string, any> = {},
  ) => {
    calls.push({ method, payload });
    if (method === "sendMessage" || method === "editMessageText") {
      return {
        message_id: ++messageId,
        date: 0,
        chat: { id: payload.chat_id, type: "private" },
        text: payload.text,
      };
    }
    return true;
  }) as never);

  /** Text of every message the bot sent or edited, in order. */
  const texts = () =>
    calls
      .filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
      .map((c) => String(c.payload.text));

  const lastText = () => texts().at(-1);

  /** Inline buttons of the last message the bot sent or edited. */
  const lastButtons = (): InlineButton[] => {
    const last = calls
      .filter((c) => c.method === "sendMessage" || c.method === "editMessageText")
      .at(-1);
    const rows = last?.payload.reply_markup?.inline_keyboard ?? [];
    return (rows as InlineButton[][]).flat();
  };

  const button = (text: string): InlineButton => {
    const found = lastButtons().find((b) => b.text === text);
    if (!found) {
      throw new Error(
        `No button "${text}". Buttons: ${lastButtons().map((b) => b.text).join(", ")}`,
      );
    }
    return found;
  };

  return { bot, calls, texts, lastText, lastButtons, button };
}

// ── Update builders ──────────────────────────────────────────────────

let updateId = 1;

interface From {
  id: number;
  lang?: string;
}

function user(from: From) {
  return {
    id: from.id,
    is_bot: false,
    first_name: "Tester",
    language_code: from.lang ?? "en",
  };
}

/** A private message. Text starting with "/" is marked as a bot command. */
export function textUpdate(from: From, text: string): Update {
  const commandLength = text.startsWith("/") ? text.split(" ")[0].length : 0;
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: from.id, type: "private", first_name: "Tester" },
      from: user(from),
      text,
      ...(commandLength
        ? { entities: [{ type: "bot_command", offset: 0, length: commandLength }] }
        : {}),
    },
  } as Update;
}

/** A button press on a message in the private chat. */
export function callbackUpdate(from: From, data: string): Update {
  return {
    update_id: updateId++,
    callback_query: {
      id: String(updateId),
      chat_instance: "ci",
      from: user(from),
      data,
      message: {
        message_id: 500,
        date: Math.floor(Date.now() / 1000),
        chat: { id: from.id, type: "private", first_name: "Tester" },
        text: "previous message",
      },
    },
  } as Update;
}

export interface MemberUser {
  id: number;
  first_name: string;
  last_name?: string;
  username?: string;
  is_bot?: boolean;
}

/** A subscriber's status change in a channel. */
export function chatMemberUpdate(
  channelId: number,
  member: MemberUser,
  oldStatus: string,
  newStatus: string,
): Update {
  const u = { is_bot: false, ...member };
  return {
    update_id: updateId++,
    chat_member: {
      chat: { id: channelId, type: "channel", title: "Coffee" },
      from: u,
      date: Math.floor(Date.now() / 1000),
      old_chat_member: { status: oldStatus, user: u },
      new_chat_member: { status: newStatus, user: u },
    },
  } as Update;
}

// ── Temporary config store ───────────────────────────────────────────

const tempStores: { store: ConfigStore; path: string }[] = [];

/** A ConfigStore on its own file in the temp folder; remove it with cleanupTempConfigs. */
export function tempConfigStore(prefix: string): ConfigStore {
  const path = join(tmpdir(), `${prefix}-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
  const store = new ConfigStore(path);
  tempStores.push({ store, path });
  return store;
}

/** Wait for pending saves, then delete every file tempConfigStore created. */
export async function cleanupTempConfigs(): Promise<void> {
  const stores = tempStores.splice(0);
  for (const { store, path } of stores) {
    await store.waitForSave();
    await rm(path, { force: true });
    await rm(`${path}.tmp`, { force: true });
  }
}

// ── Fake CRMChat API ─────────────────────────────────────────────────

export interface CrmRequest {
  method: string;
  path: string;
  body?: any;
}

export interface FakeCrmOptions {
  organizations?: Organization[];
  workspaces?: Workspace[];
  members?: WorkspaceMember[];
  properties?: Property[];
  contacts?: Contact[];
  /** Answers MTProto calls made through `/telegram-accounts/:id/call/:method`. */
  telegramCall?: (method: string, params: Record<string, any>) => unknown | Promise<unknown>;
}

function page<T>(data: T[]) {
  return { data, hasMore: false, cursors: { next: null, previous: null } };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** `count` contacts in one workspace, with Telegram IDs 1..count. */
export function manyContacts(count: number, workspaceId = "ws1"): Contact[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `c${i + 1}`,
    fullName: `Person ${i + 1}`,
    workspaceId,
    ownerId: "u_admin",
    telegram: { id: i + 1, username: `user${i + 1}` },
  }));
}

/**
 * In-memory CRMChat with the endpoints the bot uses. Installed as the
 * global fetch. `failWith(route, status)` makes one route answer an error.
 */
export function installFakeCrm(options: FakeCrmOptions = {}) {
  const state = {
    organizations: options.organizations ?? [{ id: "org1", name: "Acme" }],
    workspaces: options.workspaces ?? [{ id: "ws1", name: "Main", organizationId: "org1" }],
    members:
      options.members ??
      ([{ userId: "u_admin", role: "admin", user: { name: "Admin" } }] as WorkspaceMember[]),
    properties: options.properties ?? [],
    // Cloned so a PATCH in one test never changes a fixture another test reads.
    contacts: structuredClone(options.contacts ?? []),
  };
  const requests: CrmRequest[] = [];
  /** The Authorization header of every request, in order. */
  const authorizations: string[] = [];
  const failures = new Map<string, number>();
  let nextId = 1;

  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/v1/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ method, path: `${path}${url.search}`, body });
    authorizations.push(String((init?.headers as Record<string, string> | undefined)?.Authorization));

    const route = `${method} ${path
      .replace(/\/workspaces\/[^/]+/, "/workspaces/:ws")
      .replace(/\/contacts\/[^/]+$/, "/contacts/:id")
      .replace(/\/telegram-accounts\/[^/]+\/call\/.+$/, "/telegram-accounts/:id/call/:method")}`;
    const failure = failures.get(route);
    if (failure) return json({ message: "fake failure" }, failure);

    if (method === "GET" && path === "/organizations") return json(page(state.organizations));
    if (method === "GET" && path === "/workspaces") {
      const org = url.searchParams.get("organizationId");
      return json(page(state.workspaces.filter((w) => w.organizationId === org)));
    }

    const ws = path.match(/^\/workspaces\/([^/]+)\/(.*)$/);
    if (ws) {
      const [, workspaceId, rest] = ws;
      if (method === "GET" && rest === "members") return json({ data: state.members });
      if (method === "GET" && rest === "properties/contacts") return json(page(state.properties));
      if (method === "GET" && rest === "contacts") {
        const tgId = url.searchParams.get("filter[telegram.id]");
        const found = state.contacts.filter(
          (c) =>
            c.workspaceId === workspaceId &&
            (tgId === null || String(c.telegram?.id) === tgId),
        );
        // Pages like the real API: `limit` 1 to 100 (default 20), cursor
        // `startingAfter` = id of the last contact of the previous page.
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 20), 100);
        const after = url.searchParams.get("startingAfter");
        const start = after ? found.findIndex((c) => c.id === after) + 1 : 0;
        const data = found.slice(start, start + limit);
        const hasMore = start + limit < found.length;
        return json({
          data,
          hasMore,
          cursors: { next: hasMore ? data.at(-1)!.id : null, previous: null },
        });
      }
      if (method === "POST" && rest === "contacts") {
        const contact: Contact = {
          id: `c${nextId++}`,
          workspaceId,
          ownerId: body.ownerId ?? "u_admin",
          fullName: body.fullName,
          telegram: body.telegram,
          custom: body.custom,
        };
        state.contacts.push(contact);
        return json({ data: contact });
      }
      const call = rest.match(/^telegram-accounts\/[^/]+\/call\/(.+)$/);
      if (method === "POST" && call && options.telegramCall) {
        return json({ result: await options.telegramCall(decodeURIComponent(call[1]), body.params) });
      }
      const patch = rest.match(/^contacts\/([^/]+)$/);
      if (method === "PATCH" && patch) {
        const contact = state.contacts.find((c) => c.id === patch[1]);
        if (!contact) return json({ message: "not found" }, 404);
        contact.custom = { ...(contact.custom ?? {}), ...(body.custom ?? {}) };
        return json({ data: contact });
      }
    }

    return json({ message: `fake CRM has no route ${route}` }, 404);
  });

  vi.stubGlobal("fetch", fetchImpl);

  return {
    state,
    requests,
    authorizations,
    /** Requests that change data in the CRM. */
    writes: () => requests.filter((r) => r.method !== "GET"),
    failWith(route: string, status: number) {
      failures.set(route, status);
    },
  };
}
