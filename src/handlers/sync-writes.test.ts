import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registerSyncHandler } from "./sync.js";
import type { ChannelConfig, PropertyMapping } from "../config/types.js";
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

// Regression (T2b-2a): a sync wrote back the whole channel it had read at its
// start. A mapping changed while it ran was undone, and a channel the bot was
// removed from during the sync came back.
//
//   tap "sync" --> read channel --> [subscribers being read ... settings change] --> write result
//                                                                                   only lastSyncAt and
//                                                                                   subscriberCount, only
//                                                                                   if still connected

const CHANNEL_ID = -1005550001111;
const CHAT = { id: 4242, lang: "en" };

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
  channelTitle: "Coffee",
  workspaceId: "ws1",
  accountId: "acc1",
  accessHash: "hash1",
  apiKey: "sk_test",
  propertyMapping: mapping("old"),
  addedAt: "2026-12-01T00:00:00.000Z",
};

/** A subscriber read that waits until the test lets it finish. */
function heldParticipants() {
  let release!: () => void;
  let reached!: () => void;
  const started = new Promise<void>((r) => (reached = r));
  const gate = new Promise<void>((r) => (release = r));
  const telegramCall = async () => {
    reached();
    await gate;
    return { _: "channels.channelParticipants", count: 0, participants: [], users: [] };
  };
  return { telegramCall, started, release: () => release() };
}

async function setup() {
  const config = tempConfigStore("sync-writes");
  await config.setSession(CHAT.id, {
    apiKey: "sk_test",
    workspaceId: "ws1",
    organizationId: "org1",
    authenticatedAt: "2026-12-01T00:00:00.000Z",
  });
  await config.setChannelConfig(CHANNEL_ID, channel);
  const held = heldParticipants();
  installFakeCrm({ telegramCall: held.telegramCall });
  const harness = createTestBot();
  registerSyncHandler(harness.bot, config);
  return { ...harness, config, held };
}

/** The sync runs in the background; wait until its final message is written. */
async function untilFinished(texts: () => string[]) {
  for (let i = 0; i < 200; i++) {
    if (texts().some((t) => /Sync complete|Sync stopped|Sync failed/i.test(t))) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`sync did not finish: ${texts().join(" | ")}`);
}

describe("sync writes only its own fields (regression)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("keeps a mapping that was changed while the sync ran", async () => {
    const s = await setup();

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_channel:${CHANNEL_ID}`));
    await s.held.started;
    const current = (await s.config.getChannelConfig(CHANNEL_ID))!;
    await s.config.setChannelConfig(CHANNEL_ID, { ...current, propertyMapping: mapping("new") });
    s.held.release();
    await untilFinished(s.texts);

    const saved = await s.config.getChannelConfig(CHANNEL_ID);
    expect(saved?.propertyMapping?.joinValue).toBe("new");
    expect(saved?.lastSyncAt).toBeTruthy();
    expect(saved?.subscriberCount).toBe(0);
  });

  it("does not bring back a channel the bot was removed from during the sync", async () => {
    const s = await setup();

    await s.bot.handleUpdate(callbackUpdate(CHAT, `sync_channel:${CHANNEL_ID}`));
    await s.held.started;
    await s.config.removeChannelConfig(CHANNEL_ID);
    s.held.release();
    await untilFinished(s.texts);

    expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
  });
});
