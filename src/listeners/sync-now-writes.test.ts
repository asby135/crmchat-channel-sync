import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChannelConfig, PropertyMapping } from "../config/types.js";
import { t } from "../i18n/index.js";
import {
  callbackUpdate,
  cleanupTempConfigs,
  createTestBot,
  installFakeCrm,
  tempConfigStore,
} from "../test-support/bot-harness.js";

vi.mock("../lib/rate-limiter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/rate-limiter.js")>()),
  sleep: () => Promise.resolve(),
}));

// The access-hash lookup pages through the account's chats and takes seconds
// in production; the test holds it open to change settings inside it.
vi.mock("../lib/resolve-channel.js", () => ({ resolveAccountAndAccessHash: vi.fn() }));

import { registerMyChatMemberListener } from "./my-chat-member.js";
import { registerSyncHandler } from "../handlers/sync.js";
import { resolveAccountAndAccessHash } from "../lib/resolve-channel.js";

// Regression (T2b-2a): "Sync now" read the channel before the lookup and
// wrote all of it back after, undoing a mapping changed meanwhile and
// bringing back a channel the bot was removed from meanwhile.

const CHANNEL_ID = -1005550002222;
const CHAT = { id: 4343, lang: "en" };
const en = t("en");

const mapping = (joinValue: string): PropertyMapping => ({
  propertyKey: "custom.stage",
  propertyName: "Stage",
  joinValue,
  joinLabel: joinValue,
  leaveValue: "left",
  leaveLabel: "left",
});

const channel: ChannelConfig = {
  channelId: CHANNEL_ID,
  channelTitle: "Tea",
  workspaceId: "ws1",
  accountId: "",
  accessHash: "",
  apiKey: "sk_test",
  propertyMapping: mapping("old"),
  addedAt: "2026-12-01T00:00:00.000Z",
};

function holdLookup() {
  let release!: () => void;
  let reached!: () => void;
  const started = new Promise<void>((r) => (reached = r));
  vi.mocked(resolveAccountAndAccessHash).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reached();
        release = () => resolve({ accountId: "acc9", accessHash: "hash9" });
      }),
  );
  return { started, release: () => release() };
}

async function setup() {
  const config = tempConfigStore("sync-now");
  await config.setSession(CHAT.id, {
    apiKey: "sk_test",
    workspaceId: "ws1",
    organizationId: "org1",
    authenticatedAt: "2026-12-01T00:00:00.000Z",
  });
  await config.setChannelConfig(CHANNEL_ID, channel);
  installFakeCrm({
    telegramCall: () => ({ _: "channels.channelParticipants", count: 0, participants: [], users: [] }),
  });
  const harness = createTestBot();
  registerMyChatMemberListener(harness.bot, config);
  return { ...harness, config };
}

async function untilText(texts: () => string[], match: (t: string) => boolean) {
  for (let i = 0; i < 200; i++) {
    if (texts().some(match)) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`no such message: ${texts().join(" | ")}`);
}

describe("Sync now writes only what it found (regression)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(resolveAccountAndAccessHash).mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("keeps a mapping changed during the lookup and saves the account it found", async () => {
    const s = await setup();
    const lookup = holdLookup();

    const done = s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));
    await lookup.started;
    const { addedAt } = (await s.config.getChannelConfig(CHANNEL_ID))!;
    await s.config.updateChannelConfig(CHANNEL_ID, addedAt, { propertyMapping: mapping("new") });
    lookup.release();
    await done;
    await untilText(s.texts, (text) => text.includes(en.syncComplete("Tea").split("\n")[0]));

    const saved = await s.config.getChannelConfig(CHANNEL_ID);
    expect(saved?.propertyMapping?.joinValue).toBe("new");
    expect(saved).toMatchObject({ accountId: "acc9", accessHash: "hash9", subscriberCount: 0 });
  });

  it("does not bring back a channel removed during the lookup", async () => {
    const s = await setup();
    const lookup = holdLookup();

    const done = s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));
    await lookup.started;
    await s.config.removeChannelConfig(CHANNEL_ID);
    lookup.release();
    await done;

    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
    expect(s.lastText()).toBe(en.syncChannelNotFound);
  });

  it("leaves a channel connected again during the lookup to its new connection", async () => {
    const s = await setup();
    const lookup = holdLookup();

    const done = s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));
    await lookup.started;
    await s.config.removeChannelConfig(CHANNEL_ID);
    const again = { ...channel, workspaceId: "ws2", apiKey: "sk_other", addedAt: "2027-01-02T10:00:00.000Z" };
    await s.config.setChannelConfig(CHANNEL_ID, again);
    lookup.release();
    await done;

    expect(await s.config.getChannelConfig(CHANNEL_ID)).toEqual(again);
    expect(s.lastText()).toBe(en.syncChannelNotFound);
  });

  it("saves the session's current key for the same workspace", async () => {
    const s = await setup();
    await s.config.setSession(CHAT.id, {
      apiKey: "sk_replaced",
      workspaceId: "ws1",
      organizationId: "org1",
      authenticatedAt: "2027-01-02T00:00:00.000Z",
    });
    vi.mocked(resolveAccountAndAccessHash).mockResolvedValueOnce({ accountId: "acc9", accessHash: "hash9" });

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));
    await untilText(s.texts, (text) => text.includes(en.syncComplete("Tea").split("\n")[0]));

    expect(await s.config.getChannelConfig(CHANNEL_ID)).toMatchObject({ apiKey: "sk_replaced", workspaceId: "ws1" });
  });

  // Regression (T2b-2a review): an old "Sync now" button created the channel
  // again, or moved it to the workspace of whoever tapped it.
  it("an old button does not bring back a channel the bot was removed from", async () => {
    const s = await setup();
    await s.config.removeChannelConfig(CHANNEL_ID);

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));

    expect(s.lastText()).toBe(en.syncChannelNotFound);
    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
    expect(resolveAccountAndAccessHash).not.toHaveBeenCalled();
  });

  it("an old button does not move the channel to the workspace switched to since", async () => {
    const s = await setup();
    await s.config.setSession(CHAT.id, {
      apiKey: "sk_other",
      workspaceId: "ws2",
      organizationId: "org1",
      authenticatedAt: "2027-01-02T00:00:00.000Z",
    });

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_now:${CHANNEL_ID}`));

    expect(s.lastText()).toBe(en.syncChannelNotFound);
    expect(await s.config.getChannelConfig(CHANNEL_ID)).toEqual(channel);
    expect(resolveAccountAndAccessHash).not.toHaveBeenCalled();
  });
});

// Regression (T2b-2a review): /sync went on syncing a channel the bot was
// removed from during the access-hash lookup, and removing the bot did not
// stop a running sync.
describe("/sync and removing the bot (regression)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(resolveAccountAndAccessHash).mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  async function setupSync(telegramCall?: () => unknown) {
    const config = tempConfigStore("sync-removal");
    await config.setSession(CHAT.id, {
      apiKey: "sk_test",
      workspaceId: "ws1",
      organizationId: "org1",
      authenticatedAt: "2026-12-01T00:00:00.000Z",
    });
    await config.setChannelConfig(CHANNEL_ID, channel);
    const crm = installFakeCrm({
      telegramCall:
        telegramCall ?? (() => ({ _: "channels.channelParticipants", count: 0, participants: [], users: [] })),
    });
    const harness = createTestBot();
    registerSyncHandler(harness.bot, config);
    registerMyChatMemberListener(harness.bot, config);
    return { ...harness, config, crm };
  }

  const botRemoved = (updateId: number) => ({
    update_id: updateId,
    my_chat_member: {
      chat: { id: CHANNEL_ID, type: "channel", title: "Tea" },
      from: { id: CHAT.id, is_bot: false, first_name: "Owner", language_code: "en" },
      date: Math.floor(Date.now() / 1000),
      old_chat_member: { status: "administrator", user: { id: 999, is_bot: true, first_name: "Test Bot" } },
      new_chat_member: { status: "left", user: { id: 999, is_bot: true, first_name: "Test Bot" } },
    },
  }) as never;

  it("stops when the channel is removed during the lookup", async () => {
    const s = await setupSync();
    const lookup = holdLookup();

    const done = s.bot.handleUpdate(callbackUpdate(CHAT, `sync_channel:${CHANNEL_ID}`));
    await lookup.started;
    await s.config.removeChannelConfig(CHANNEL_ID);
    lookup.release();
    await done;

    expect(s.lastText()).toBe(en.syncChannelNotFound);
    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
    expect(s.crm.requests.some((r) => r.path.includes("/call/"))).toBe(false);
  });

  it("removing the bot stops a running sync", async () => {
    let release!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const s = await setupSync(async () => {
      reached();
      await gate;
      return { _: "channels.channelParticipants", count: 0, participants: [], users: [] };
    });
    vi.mocked(resolveAccountAndAccessHash).mockResolvedValue({ accountId: "acc9", accessHash: "hash9" });

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_channel:${CHANNEL_ID}`));
    await reading;
    await s.bot.handleUpdate(botRemoved(900001));
    release();

    await untilText(s.texts, (text) => text.includes(en.syncStopped("Tea").split("\n")[0]));
    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
  });

  /** A sync whose subscriber read waits until the test lets it finish. */
  async function heldSync(start: string) {
    let release!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const s = await setupSync(async () => {
      reached();
      await gate;
      return { _: "channels.channelParticipants", count: 0, participants: [], users: [] };
    });
    vi.mocked(resolveAccountAndAccessHash).mockResolvedValue({ accountId: "acc9", accessHash: "hash9" });
    await s.bot.handleUpdate(callbackUpdate(CHAT, start));
    await reading;
    return { ...s, release: () => release() };
  }

  it("removing the bot stops a running sync even if saving the removal fails", async () => {
    const s = await heldSync(`sync_channel:${CHANNEL_ID}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(s.config as unknown as { _doSave: () => Promise<void> }, "_doSave")
      .mockRejectedValueOnce(new Error("disk full"));

    await s.bot.handleUpdate(botRemoved(900002)).catch(() => {});
    s.release();

    await untilText(s.texts, (text) => text.includes(en.syncStopped("Tea").split("\n")[0]));
  });

  it("removing the bot during \"Sync now\" reports it stopped, not complete", async () => {
    const s = await heldSync(`sync_now:${CHANNEL_ID}`);

    await s.bot.handleUpdate(botRemoved(900003));
    s.release();

    await untilText(s.texts, (text) => text.includes(en.syncStopped("Tea").split("\n")[0]));
    expect(s.texts().some((text) => text.includes(en.syncComplete("Tea")))).toBe(false);
    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
  });
});
