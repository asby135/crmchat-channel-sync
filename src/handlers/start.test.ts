import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  validateAndCreateSession,
  buildWorkspacePicker,
  registerStartHandler,
  WORKSPACE_PAGE_SIZE,
} from "./start.js";
import {
  callbackUpdate,
  cleanupTempConfigs,
  createTestBot,
  installFakeCrm,
  tempConfigStore,
  textUpdate,
} from "../test-support/bot-harness.js";

// List reads pause between pages and before retries; tests do not need to wait.
vi.mock("../lib/rate-limiter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rate-limiter.js")>()),
  sleep: () => Promise.resolve(),
}));
import { ConfigStore } from "../config/store.js";
import { t } from "../i18n/index.js";
import type { Workspace } from "../api/types.js";

// ── Helpers ──────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { "Content-Type": "application/json" },
  });
}

function singlePage<T>(data: T[]) {
  return { data, hasMore: false, cursors: { next: null, previous: null } };
}

// ── Setup ────────────────────────────────────────────────────────────

let fetchSpy: ReturnType<typeof vi.fn>;
let config: ConfigStore;

beforeEach(async () => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  config = new ConfigStore("/tmp/test-start-config.json");
});

// ── Tests ────────────────────────────────────────────────────────────

describe("validateAndCreateSession", () => {
  const chatId = 12345;

  it("valid API key creates session and returns workspace name", async () => {
    const orgs = [{ id: "org1", name: "Acme Corp" }];
    const workspaces = [{ id: "ws1", name: "Main Workspace", organizationId: "org1" }];

    fetchSpy
      .mockResolvedValueOnce(jsonResponse(singlePage(orgs)))
      .mockResolvedValueOnce(jsonResponse(singlePage(workspaces)));

    const result = await validateAndCreateSession("sk_valid_key", config, chatId);

    expect(result).toEqual({ workspaceName: "Main Workspace" });

    const session = await config.getSession(chatId);
    expect(session).toBeDefined();
    expect(session!.apiKey).toBe("sk_valid_key");
    expect(session!.workspaceId).toBe("ws1");
    expect(session!.organizationId).toBe("org1");
    expect(session!.authenticatedAt).toBeTruthy();
  });

  it("invalid API key (401) returns auth error message", async () => {
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ error: "Unauthorized" }, 401),
    );

    const result = await validateAndCreateSession("sk_bad_key", config, chatId);

    expect(result).toEqual({
      error: "Invalid API key. Check Settings > API Keys in CRMChat.",
    });
    expect(await config.getSession(chatId)).toBeUndefined();
  });

  it("API unreachable returns network error message", async () => {
    fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));

    const result = await validateAndCreateSession("sk_test", config, chatId);

    expect(result).toEqual({
      error: "Could not reach CRMChat API. Please try again.",
    });
    expect(await config.getSession(chatId)).toBeUndefined();
  });

  it("no organizations found returns error", async () => {
    fetchSpy.mockResolvedValueOnce(jsonResponse(singlePage([])));

    const result = await validateAndCreateSession("sk_empty", config, chatId);

    expect(result).toEqual({
      error: "No organizations found for this API key.",
    });
  });

  it("no workspaces found returns error", async () => {
    const orgs = [{ id: "org1", name: "Acme" }];
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(singlePage(orgs)))
      .mockResolvedValueOnce(jsonResponse(singlePage([])));

    const result = await validateAndCreateSession("sk_no_ws", config, chatId);

    expect(result).toEqual({
      error: "No workspaces found for this organization.",
    });
  });

  it("aggregates workspaces across multiple organizations", async () => {
    const { validateApiKey } = await import("./start.js");
    const orgs = [
      { id: "org1", name: "Acme" },
      { id: "org2", name: "NewCo" },
    ];
    const wsOrg1 = [{ id: "ws1", name: "Acme Main", organizationId: "org1" }];
    const wsOrg2 = [{ id: "ws2", name: "NewCo Main", organizationId: "org2" }];

    fetchSpy
      .mockResolvedValueOnce(jsonResponse(singlePage(orgs)))
      .mockResolvedValueOnce(jsonResponse(singlePage(wsOrg1)))
      .mockResolvedValueOnce(jsonResponse(singlePage(wsOrg2)));

    const result = await validateApiKey("sk_multi_org");

    expect("error" in result).toBe(false);
    if ("error" in result) return;
    expect(result.workspaces.map((w) => w.id).sort()).toEqual(["ws1", "ws2"]);
    expect(result.workspaces.find((w) => w.id === "ws2")?.organizationId).toBe("org2");
  });

  it("workspace list failure returns network error", async () => {
    const orgs = [{ id: "org1", name: "Acme" }];
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(singlePage(orgs)))
      .mockRejectedValueOnce(new TypeError("fetch failed"));

    const result = await validateAndCreateSession("sk_ws_fail", config, chatId);

    expect(result).toEqual({
      error: "Could not reach CRMChat API. Please try again.",
    });
  });
});

// ── Workspace picker ─────────────────────────────────────────────────

type Button = { text: string; callback_data: string };

function keyboardOf(extra: object): Button[][] {
  return (extra as { reply_markup: { inline_keyboard: Button[][] } }).reply_markup
    .inline_keyboard;
}

function makeWorkspaces(n: number): Workspace[] {
  // Ids shaped like Firestore auto-ids (20 chars) so callback_data length is realistic.
  return Array.from({ length: n }, (_, i) => ({
    id: `ws${String(i).padStart(18, "0")}`,
    name: `Workspace ${String(i).padStart(3, "0")}`,
    organizationId: `org${String(i % 7).padStart(17, "0")}`,
  }));
}

describe("buildWorkspacePicker", () => {
  const l = t("en");

  // Regression: an agency API key with >100 workspaces produced one button each,
  // and Telegram rejected the message with "reply markup is too long".
  it("stays far under Telegram's 100-button limit for a huge workspace list", async () => {
    const workspaces = makeWorkspaces(150);
    const pages = Math.ceil(150 / WORKSPACE_PAGE_SIZE);

    for (let page = 0; page < pages; page++) {
      const buttons = keyboardOf(buildWorkspacePicker(workspaces, page, l).extra).flat();
      expect(buttons.length).toBeLessThanOrEqual(WORKSPACE_PAGE_SIZE + 3);
    }
  });

  it("covers every workspace exactly once across pages", async () => {
    const workspaces = makeWorkspaces(35);
    const seen = new Set<string>();
    for (let page = 0; page < 4; page++) {
      for (const b of keyboardOf(buildWorkspacePicker(workspaces, page, l).extra).flat()) {
        if (b.callback_data.startsWith("pick_ws:")) seen.add(b.callback_data);
      }
    }
    expect(seen.size).toBe(35);
  });

  it("shows no nav row when everything fits on one page", async () => {
    const rows = keyboardOf(buildWorkspacePicker(makeWorkspaces(3), 0, l).extra);
    expect(rows).toHaveLength(3);
    expect(rows.flat().every((b) => b.callback_data.startsWith("pick_ws:"))).toBe(true);
  });

  it("omits back on the first page and forward on the last", async () => {
    const workspaces = makeWorkspaces(25);

    const first = keyboardOf(buildWorkspacePicker(workspaces, 0, l).extra).at(-1)!;
    expect(first.map((b) => b.callback_data)).toEqual(["noop", "ws_page:1"]);
    expect(first[0].text).toBe("1/3");

    const last = keyboardOf(buildWorkspacePicker(workspaces, 2, l).extra).at(-1)!;
    expect(last.map((b) => b.callback_data)).toEqual(["ws_page:1", "noop"]);
  });

  it("clamps an out-of-range page", async () => {
    const result = buildWorkspacePicker(makeWorkspaces(25), 99, l);
    expect(result.page).toBe(2);
    expect(buildWorkspacePicker(makeWorkspaces(25), -5, l).page).toBe(0);
  });

  it("sorts by name and keeps the pick_ws callback format", async () => {
    const workspaces: Workspace[] = [
      { id: "b", name: "Beta", organizationId: "o1" },
      { id: "a", name: "Alpha", organizationId: "o2" },
    ];
    const buttons = keyboardOf(buildWorkspacePicker(workspaces, 0, l).extra).flat();
    expect(buttons.map((b) => b.text)).toEqual(["Alpha", "Beta"]);
    expect(buttons[0].callback_data).toBe("pick_ws:a:o2");
  });

  it("keeps every callback_data within Telegram's 64-byte limit", async () => {
    const workspaces = makeWorkspaces(150);
    for (let page = 0; page < 15; page++) {
      for (const b of keyboardOf(buildWorkspacePicker(workspaces, page, l).extra).flat()) {
        expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
      }
    }
  });

  it("mentions the workspace count only when paginated", async () => {
    expect(buildWorkspacePicker(makeWorkspaces(3), 0, l).text).toBe(l.pickWorkspace);
    expect(buildWorkspacePicker(makeWorkspaces(150), 0, l).text).toContain("150");
  });
});

// ── /start through the real handler (regression, T2a) ────────────────
//
//   /start sk_<key> --> validate key (organizations, workspaces) --> picker
//   picker --> pick_ws:<ws>:<org> --> session saved --> "connected"
//   /start without a key --> welcome, or the main menu when a session exists
//
// Pins today's behaviour before the ad tracking module adds the c_ payload.

describe("/start (regression)", () => {
  const en = t("en");
  // Module state in start.ts (pending pickers) is keyed by chat.
  let nextChat = 9000;

  const twoOrgs = {
    organizations: [
      { id: "org1", name: "Acme" },
      { id: "org2", name: "Beta" },
    ],
    workspaces: [
      { id: "ws_b", name: "Sales", organizationId: "org1" },
      { id: "ws_a", name: "Marketing", organizationId: "org2" },
    ],
  };

  async function setup(crmOptions: Parameters<typeof installFakeCrm>[0] = twoOrgs) {
    const chat = { id: nextChat++, lang: "en" };
    const store = tempConfigStore("start");
    const crm = installFakeCrm(crmOptions);
    const harness = createTestBot();
    registerStartHandler(harness.bot, store);
    const type = (text: string) => harness.bot.handleUpdate(textUpdate(chat, text));
    const press = (data: string) => harness.bot.handleUpdate(callbackUpdate(chat, data));
    return { ...harness, crm, store, chat, type, press };
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("an sk_ payload shows every workspace of every organization, sorted", async () => {
    const s = await setup();

    await s.type("/start sk_live_key");

    expect(s.lastText()).toBe(en.pickWorkspace);
    expect(s.lastButtons().map((b) => [b.text, b.callback_data])).toEqual([
      ["Marketing", "pick_ws:ws_a:org2"],
      ["Sales", "pick_ws:ws_b:org1"],
    ]);
    // Nothing is saved before the customer picks.
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
    // The key is sent to CRMChat as the bearer token, never echoed back.
    expect(s.crm.authorizations[0]).toBe("Bearer sk_live_key");
    expect(s.texts().join("\n")).not.toContain("sk_live_key");
  });

  it("picking a workspace saves the session and confirms", async () => {
    const s = await setup();
    await s.type("/start sk_live_key");

    await s.press("pick_ws:ws_a:org2");

    expect(s.lastText()).toBe(en.connectedToWorkspace("Marketing"));
    expect(await s.store.getSession(s.chat.id)).toMatchObject({
      apiKey: "sk_live_key",
      workspaceId: "ws_a",
      organizationId: "org2",
    });
    expect(await s.store.rollupStats(1)).toMatchObject({ bot_started: 1, workspace_connected: 1 });
  });

  it("a key pasted as text starts the same picker", async () => {
    const s = await setup();

    await s.type("sk_pasted_key");

    expect(s.lastText()).toBe(en.pickWorkspace);
    await s.press("pick_ws:ws_b:org1");
    expect((await s.store.getSession(s.chat.id))?.apiKey).toBe("sk_pasted_key");
  });

  it("a rejected key says so and saves nothing", async () => {
    const s = await setup();
    s.crm.failWith("GET /organizations", 401);

    await s.type("/start sk_bad");

    expect(s.lastText()).toBe(en.invalidApiKey);
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
  });

  it("picking a workspace while CRMChat is down saves nothing", async () => {
    const s = await setup();
    await s.type("/start sk_live_key");
    s.crm.failWith("GET /workspaces", 500);

    await s.press("pick_ws:ws_a:org2");

    expect(s.lastText()).toBe(en.apiUnreachable);
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
  });

  it("picking a workspace that no longer exists saves nothing", async () => {
    const s = await setup();
    await s.type("/start sk_live_key");
    s.crm.state.workspaces = s.crm.state.workspaces.filter((w) => w.id !== "ws_a");

    await s.press("pick_ws:ws_a:org2");

    expect(s.lastText()).toBe(en.noWorkspaces);
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
  });

  it("a picker button without a pending key asks to start again", async () => {
    const s = await setup();

    await s.press("pick_ws:ws_a:org2");

    expect(s.lastText()).toBe(en.settingsSessionExpired);
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
  });

  it("pages through more than one page of workspaces", async () => {
    const workspaces = Array.from({ length: WORKSPACE_PAGE_SIZE + 3 }, (_, i) => ({
      id: `ws${String(i).padStart(2, "0")}`,
      name: `Space ${String(i).padStart(2, "0")}`,
      organizationId: "org1",
    }));
    const s = await setup({ organizations: [{ id: "org1", name: "Acme" }], workspaces });
    await s.type("/start sk_agency");
    expect(s.lastButtons().filter((b) => b.callback_data?.startsWith("pick_ws:"))).toHaveLength(
      WORKSPACE_PAGE_SIZE,
    );

    await s.press("ws_page:1");

    const picks = s.lastButtons().filter((b) => b.callback_data?.startsWith("pick_ws:"));
    expect(picks.map((b) => b.text)).toEqual(["Space 10", "Space 11", "Space 12"]);
  });

  it("without a key and without a session shows the welcome text", async () => {
    const s = await setup();

    await s.type("/start");

    expect(s.lastText()).toBe(en.welcome);
  });

  it("a payload that is not a key is treated like no payload", async () => {
    const s = await setup();

    await s.type("/start c_abc123");

    expect(s.lastText()).toBe(en.welcome);
    expect(s.crm.requests).toEqual([]);
  });

  it("with a session and no channels shows the main menu for that workspace", async () => {
    const s = await setup();
    await s.store.setSession(s.chat.id, {
      apiKey: "sk_live_key",
      workspaceId: "ws_b",
      organizationId: "org1",
      authenticatedAt: "2026-12-01T00:00:00.000Z",
    });

    await s.type("/start");

    expect(s.lastText()).toBe(en.mainMenuNoChannels("Sales"));
    expect(s.lastButtons().map((b) => b.callback_data)).toEqual(["switch_workspace"]);
  });

  it("switching workspace forgets the session", async () => {
    const s = await setup();
    await s.store.setSession(s.chat.id, {
      apiKey: "sk_live_key",
      workspaceId: "ws_b",
      organizationId: "org1",
      authenticatedAt: "2026-12-01T00:00:00.000Z",
    });

    await s.press("switch_workspace");

    expect(s.lastText()).toBe(en.switchWorkspaceMsg);
    expect(await s.store.getSession(s.chat.id)).toBeUndefined();
  });
});
