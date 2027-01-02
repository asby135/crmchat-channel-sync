import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  classifyChatMemberChange,
  createContactForUser,
  registerChatMemberListener,
} from "./chat-member.js";
import type { CrmChatClient } from "../api/client.js";
import type { Property } from "../api/types.js";
import { clearOwnerCache } from "../lib/resolve-owner.js";
import type { ChannelConfig, PropertyMapping } from "../config/types.js";
import {
  chatMemberUpdate,
  cleanupTempConfigs,
  createTestBot,
  installFakeCrm,
  tempConfigStore,
  type FakeCrmOptions,
} from "../test-support/bot-harness.js";

// The handlers pause 100 ms between CRM calls; tests do not need to wait.
vi.mock("../lib/rate-limiter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rate-limiter.js")>()),
  sleep: () => Promise.resolve(),
}));

describe("classifyChatMemberChange", () => {
  // Join cases
  it("left -> member = joined", async () => {
    expect(classifyChatMemberChange("left", "member")).toBe("joined");
  });

  it("kicked -> member = joined", async () => {
    expect(classifyChatMemberChange("kicked", "member")).toBe("joined");
  });

  it("restricted -> member = joined", async () => {
    expect(classifyChatMemberChange("restricted", "member")).toBe("joined");
  });

  // Leave cases
  it("member -> left = left", async () => {
    expect(classifyChatMemberChange("member", "left")).toBe("left");
  });

  it("member -> kicked = left", async () => {
    expect(classifyChatMemberChange("member", "kicked")).toBe("left");
  });

  it("administrator -> left = left", async () => {
    expect(classifyChatMemberChange("administrator", "left")).toBe("left");
  });

  // Ignore cases
  it("member -> administrator = ignore (promotion, not a join)", async () => {
    expect(classifyChatMemberChange("member", "administrator")).toBe("ignore");
  });

  it("administrator -> member = ignore (demotion, not a leave)", async () => {
    expect(classifyChatMemberChange("administrator", "member")).toBe("ignore");
  });

  it("left -> left = ignore", async () => {
    expect(classifyChatMemberChange("left", "left")).toBe("ignore");
  });
});

// ── Contact creation ─────────────────────────────────────────────────

function property(key: string, required: boolean): Property {
  return { key, name: key, type: "text", required };
}

function mockClient(properties: Property[]) {
  const createContact = vi.fn().mockResolvedValue({ id: "c1" });
  const listWorkspaceMembers = vi
    .fn()
    .mockResolvedValue([{ userId: "u_admin", role: "admin", user: { name: "Admin" } }]);
  const client = {
    listProperties: vi.fn().mockResolvedValue(properties),
    listWorkspaceMembers,
    createContact,
  } as unknown as CrmChatClient;
  return { client, createContact, listWorkspaceMembers };
}

const user = { id: 12345, first_name: "Ivan", username: "ivan" };

describe("createContactForUser", () => {
  beforeEach(async () => {
    clearOwnerCache();
  });

  // Regression: workspaces that mark Owner required 400'd on every create
  // because the API injects ownerId: null during validation, before applying
  // its own "defaults to the authenticated user" rule.
  it("sends ownerId when the workspace marks it required", async () => {
    const { client, createContact } = mockClient([property("ownerId", true)]);

    await createContactForUser(client, "ws1", user, undefined, undefined);

    expect(createContact).toHaveBeenCalledOnce();
    const [, input] = createContact.mock.calls[0];
    expect(input.ownerId).toBe("u_admin");
  });

  it("omits ownerId when the workspace does not require it", async () => {
    const { client, createContact, listWorkspaceMembers } = mockClient([
      property("ownerId", false),
    ]);

    await createContactForUser(client, "ws1", user, undefined, undefined);

    const [, input] = createContact.mock.calls[0];
    expect(input.ownerId).toBeUndefined();
    expect(listWorkspaceMembers).not.toHaveBeenCalled();
  });

  it("still applies required custom property defaults alongside ownerId", async () => {
    const stage: Property = {
      key: "custom.stage",
      name: "Stage",
      type: "single-select",
      required: true,
      options: [{ label: "Lead", value: "lead" }],
    };
    const { client, createContact } = mockClient([property("ownerId", true), stage]);

    await createContactForUser(client, "ws1", user, undefined, undefined);

    const [, input] = createContact.mock.calls[0];
    expect(input.ownerId).toBe("u_admin");
    expect(input.custom).toEqual({ stage: "lead" });
  });
});

// ── Join and leave through the real listener (regression, T2a) ──────
//
//   chat_member update --> registerChatMemberListener --> handleJoin / handleLeave
//                                                          --> fake CRMChat (fetch)
//
// These pin today's behaviour before the tracking module rewrites it.

const CHANNEL_ID = -1001234567890;

const mapping: PropertyMapping = {
  propertyKey: "custom.stage",
  propertyName: "Stage",
  joinValue: "subscriber",
  joinLabel: "Subscriber",
  leaveValue: "left",
  leaveLabel: "Left",
};

const stageProperty: Property = {
  key: "custom.stage",
  name: "Stage",
  type: "single-select",
  required: false,
  options: [
    { label: "Subscriber", value: "subscriber" },
    { label: "Left", value: "left" },
  ],
};

function channel(propertyMapping?: PropertyMapping): ChannelConfig {
  return {
    channelId: CHANNEL_ID,
    channelTitle: "Coffee",
    workspaceId: "ws1",
    accountId: "acc1",
    accessHash: "hash",
    apiKey: "sk_test",
    propertyMapping,
    addedAt: "2026-12-01T00:00:00.000Z",
  };
}

const ivan = { id: 555, first_name: "Ivan", last_name: "Petrov", username: "ivanp" };

async function setup(opts: { channel?: ChannelConfig | null; contacts?: FakeCrmOptions["contacts"] } = {}) {
  const config = tempConfigStore("chat-member");
  if (opts.channel !== null) await config.setChannelConfig(CHANNEL_ID, opts.channel ?? channel(mapping));
  const crm = installFakeCrm({ properties: [stageProperty], contacts: opts.contacts });
  const harness = createTestBot();
  registerChatMemberListener(harness.bot, config);
  return { ...harness, crm, config };
}

const existingIvan = {
  id: "c_ivan",
  fullName: "Ivan Petrov",
  workspaceId: "ws1",
  ownerId: "u_admin",
  telegram: { id: 555, username: "ivanp" },
  custom: { stage: "lead" },
};

describe("chat_member join (handleJoin)", () => {
  beforeEach(async () => {
    clearOwnerCache();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("creates a contact with the join value for a new person", async () => {
    const { bot, crm } = await setup();

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member"));

    expect(crm.writes()).toHaveLength(1);
    const [create] = crm.writes();
    expect(create.method).toBe("POST");
    expect(create.path).toBe("/workspaces/ws1/contacts");
    expect(create.body).toMatchObject({
      fullName: "Ivan Petrov",
      telegram: { id: 555, username: "ivanp" },
      custom: { stage: "subscriber" },
    });
  });

  it("creates a contact without custom fields when no mapping is set", async () => {
    const { bot, crm } = await setup({ channel: channel(undefined) });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member"));

    const [create] = crm.writes();
    expect(create.method).toBe("POST");
    expect(create.body.custom).toBeUndefined();
  });

  it("updates an existing contact to the join value and creates nothing", async () => {
    const { bot, crm } = await setup({ contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "kicked", "member"));

    expect(crm.writes()).toEqual([
      {
        method: "PATCH",
        path: "/workspaces/ws1/contacts/c_ivan",
        body: { custom: { stage: "subscriber" } },
      },
    ]);
    expect(crm.state.contacts).toHaveLength(1);
  });

  it("leaves an existing contact untouched when no mapping is set", async () => {
    const { bot, crm } = await setup({ channel: channel(undefined), contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member"));

    expect(crm.writes()).toEqual([]);
  });

  it("looks the person up by Telegram ID in the channel's workspace", async () => {
    const { bot, crm } = await setup();

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member"));

    const lookup = new URL(`https://x${crm.requests[0].path}`);
    expect(crm.requests[0].method).toBe("GET");
    expect(lookup.pathname).toBe("/workspaces/ws1/contacts");
    expect(lookup.searchParams.get("filter[telegram.id]")).toBe("555");
  });

  it("ignores channels the bot does not track", async () => {
    const { bot, crm } = await setup({ channel: null });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member"));

    expect(crm.requests).toEqual([]);
  });

  it("ignores bots joining", async () => {
    const { bot, crm } = await setup();

    await bot.handleUpdate(
      chatMemberUpdate(CHANNEL_ID, { ...ivan, is_bot: true }, "left", "member"),
    );

    expect(crm.requests).toEqual([]);
  });

  it("ignores a promotion of a member to admin", async () => {
    const { bot, crm } = await setup({ contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "member", "administrator"));

    expect(crm.requests).toEqual([]);
  });

  it("does not throw when the CRMChat key is rejected", async () => {
    const { bot, crm } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    crm.failWith("GET /workspaces/:ws/contacts", 401);

    await expect(
      bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member")),
    ).resolves.toBeUndefined();

    expect(crm.writes()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Auth error (401)"));
  });
  it("does not throw when creating the contact fails, and logs it", async () => {
    const { bot, crm } = await setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    crm.failWith("POST /workspaces/:ws/contacts", 500);

    await expect(
      bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "left", "member")),
    ).resolves.toBeUndefined();

    expect(crm.state.contacts).toEqual([]);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Error processing joined for user 555"),
      expect.anything(),
    );
  });
});

describe("chat_member leave (handleLeave)", () => {
  beforeEach(async () => {
    clearOwnerCache();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("updates an existing contact to the leave value", async () => {
    const { bot, crm } = await setup({ contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "member", "left"));

    expect(crm.writes()).toEqual([
      {
        method: "PATCH",
        path: "/workspaces/ws1/contacts/c_ivan",
        body: { custom: { stage: "left" } },
      },
    ]);
  });

  it("creates an unknown person with the leave value", async () => {
    const { bot, crm } = await setup();

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "member", "kicked"));

    const [create] = crm.writes();
    expect(create.method).toBe("POST");
    expect(create.body).toMatchObject({
      fullName: "Ivan Petrov",
      telegram: { id: 555 },
      custom: { stage: "left" },
    });
  });

  it("leaves an existing contact untouched when no mapping is set", async () => {
    const { bot, crm } = await setup({ channel: channel(undefined), contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "member", "left"));

    expect(crm.writes()).toEqual([]);
  });

  it("an admin leaving counts as a leave", async () => {
    const { bot, crm } = await setup({ contacts: [existingIvan] });

    await bot.handleUpdate(chatMemberUpdate(CHANNEL_ID, ivan, "administrator", "left"));

    expect(crm.writes()).toHaveLength(1);
    expect(crm.writes()[0].body).toEqual({ custom: { stage: "left" } });
  });
});
