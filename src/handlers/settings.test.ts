import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registerSettingsHandler, formatChannelSettings } from "./settings.js";
import type { ChannelConfig, PropertyMapping } from "../config/types.js";
import type { Property } from "../api/types.js";
import { t } from "../i18n/index.js";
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

// Regression tests for /settings (T2a): open the card, set and remove the
// join/leave mapping, through the real handler and a fake CRMChat.
//
//   /settings -> channel list -> settings_channel -> card
//     card -> set_mapping -> select_prop -> jv:N (join) -> lv:N (leave) -> saved
//     card -> set_mapping -> select_prop (text) -> text (join) -> text (leave) -> saved
//     card -> remove_mapping -> card without mapping

const l = t("en");
const CHANNEL_ID = -1001111111111;
const OTHER_CHANNEL_ID = -1002222222222;

const stage: Property = {
  key: "custom.stage",
  name: "Stage",
  type: "single-select",
  required: false,
  options: [
    { label: "Subscriber", value: "subscriber" },
    { label: "Left", value: "left" },
  ],
};
const note: Property = { key: "custom.note", name: "Note", type: "text", required: false };
const phone: Property = { key: "phone", name: "Phone", type: "text", required: false };

function channel(
  channelId: number,
  title: string,
  workspaceId = "ws1",
  propertyMapping?: PropertyMapping,
): ChannelConfig {
  return {
    channelId,
    channelTitle: title,
    workspaceId,
    accountId: "acc1",
    accessHash: "hash",
    apiKey: "sk_test",
    propertyMapping,
    addedAt: "2026-12-01T00:00:00.000Z",
  };
}

const savedMapping: PropertyMapping = {
  propertyKey: "custom.stage",
  propertyName: "Stage",
  joinValue: "subscriber",
  joinLabel: "Subscriber",
  leaveValue: "left",
  leaveLabel: "Left",
};

// Module state in settings.ts (text input flow, callback cache) is keyed by
// chat, so every test uses its own chat ID.
let nextChat = 7000;

async function setup(opts: { session?: boolean; channels?: ChannelConfig[]; properties?: Property[] } = {}) {
  const chat = { id: nextChat++, lang: "en" };
  const config = tempConfigStore("settings");
  if (opts.session !== false) {
    await config.setSession(chat.id, {
      apiKey: "sk_test",
      workspaceId: "ws1",
      organizationId: "org1",
      authenticatedAt: "2026-12-01T00:00:00.000Z",
    });
  }
  for (const ch of opts.channels ?? [channel(CHANNEL_ID, "Coffee")]) {
    await config.setChannelConfig(ch.channelId, ch);
  }
  const crm = installFakeCrm({ properties: opts.properties ?? [stage, note, phone] });
  const harness = createTestBot();
  registerSettingsHandler(harness.bot, config);
  const send = (update: Parameters<typeof harness.bot.handleUpdate>[0]) =>
    harness.bot.handleUpdate(update);
  const press = (data: string) => send(callbackUpdate(chat, data));
  const type = (text: string) => send(textUpdate(chat, text));
  return { ...harness, crm, config, chat, press, type };
}

describe("/settings (regression)", () => {
  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await cleanupTempConfigs();
  });

  it("asks to connect first when there is no session", async () => {
    const s = await setup({ session: false });

    await s.type("/settings");

    expect(s.lastText()).toBe(l.settingsNeedConnect);
  });

  it("says so when the workspace has no channels", async () => {
    const s = await setup({ channels: [] });

    await s.type("/settings");

    expect(s.lastText()).toBe(l.settingsNoChannels);
  });

  it("lists only the channels of the session's workspace", async () => {
    const s = await setup({
      channels: [channel(CHANNEL_ID, "Coffee"), channel(OTHER_CHANNEL_ID, "Tea", "ws_other")],
    });

    await s.type("/settings");

    expect(s.lastText()).toBe(l.settingsChooseChannel);
    expect(s.lastButtons()).toEqual([
      { text: "Coffee", callback_data: `settings_channel:${CHANNEL_ID}`, hide: false },
    ]);
  });

  it("opens the channel card with its mapping and buttons", async () => {
    const s = await setup({ channels: [channel(CHANNEL_ID, "Coffee", "ws1", savedMapping)] });
    const ch = (await s.config.getChannelConfig(CHANNEL_ID))!;

    await s.press(`settings_channel:${CHANNEL_ID}`);

    expect(s.lastText()).toBe(formatChannelSettings(ch, l));
    expect(s.lastText()).toContain("Stage");
    expect(s.lastButtons().map((b) => b.callback_data)).toEqual([
      `set_mapping:${CHANNEL_ID}`,
      `remove_mapping:${CHANNEL_ID}`,
      `main_menu:${CHANNEL_ID}`,
      "settings_back",
    ]);
    expect(s.calls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
  });

  it("reports a channel that no longer exists", async () => {
    const s = await setup();

    await s.press("settings_channel:-1009999999999");

    expect(s.lastText()).toBe(l.settingsChannelNotFound);
  });

  it("sets a single-select mapping: property, join value, leave value", async () => {
    const s = await setup();

    await s.press(`set_mapping:${CHANNEL_ID}`);
    expect(s.lastText()).toBe(l.settingsSelectProperty);
    // Only custom single-select and text properties can be mapped.
    expect(s.lastButtons().map((b) => b.text)).toEqual(["Stage", "Note", l.settingsBtnCancel]);

    await s.press(s.button("Stage").callback_data!);
    expect(s.lastText()).toBe(l.settingsJoinValuePrompt);

    await s.press(s.button("Subscriber").callback_data!);
    expect(s.lastText()).toBe(l.settingsLeaveValuePrompt);

    await s.press(s.button("Left").callback_data!);
    expect(s.lastText()).toBe(l.settingsMappingSaved("Stage", "Subscriber", "Left"));
    expect((await s.config.getChannelConfig(CHANNEL_ID))?.propertyMapping).toEqual(savedMapping);
    expect(s.lastButtons()[0].callback_data).toBe(`sync_channel:${CHANNEL_ID}`);
  });

  it("sets a text mapping from two typed values", async () => {
    const s = await setup();

    await s.press(`select_prop:${CHANNEL_ID}:custom.note`);
    expect(s.lastText()).toBe(l.settingsJoinTextPrompt);

    await s.type("in channel");
    expect(s.lastText()).toBe(l.settingsLeaveTextPrompt);

    await s.type("  gone  ");
    expect(s.lastText()).toBe(l.settingsMappingSaved("Note", "in channel", "gone"));
    expect((await s.config.getChannelConfig(CHANNEL_ID))?.propertyMapping).toEqual({
      propertyKey: "custom.note",
      propertyName: "Note",
      joinValue: "in channel",
      joinLabel: "in channel",
      leaveValue: "gone",
      leaveLabel: "gone",
    });
  });

  it("a second message sent together with the leave value does not replace it", async () => {
    const s = await setup();
    await s.press(`select_prop:${CHANNEL_ID}:custom.note`);
    await s.type("in channel");

    // Telegraf handles updates of one batch concurrently: the second message
    // (here a pasted key) must not become the leave value.
    await Promise.all([s.type("gone"), s.type("sk_pasted_by_mistake")]);

    expect((await s.config.getChannelConfig(CHANNEL_ID))?.propertyMapping?.leaveValue).toBe("gone");
    const saved = s.texts().filter((t) => t === l.settingsMappingSaved("Note", "in channel", "gone"));
    expect(saved).toHaveLength(1);
    expect(s.texts().join("\n")).not.toContain("sk_pasted_by_mistake");
  });

  it("an expired join-value button asks to start again", async () => {
    const s = await setup();

    await s.press("jv:999999");

    const answer = s.calls.find((c) => c.method === "answerCallbackQuery");
    expect(answer?.payload.text).toBe(l.settingsSessionExpiredCb);
    expect((await s.config.getChannelConfig(CHANNEL_ID))?.propertyMapping).toBeUndefined();
  });

  it("removes the mapping", async () => {
    const s = await setup({ channels: [channel(CHANNEL_ID, "Coffee", "ws1", savedMapping)] });

    await s.press(`remove_mapping:${CHANNEL_ID}`);

    expect((await s.config.getChannelConfig(CHANNEL_ID))?.propertyMapping).toBeUndefined();
    expect(s.lastText()).toContain(l.settingsPropertyNotSet);
  });

  describe("the bot is removed from the channel right before the save", () => {
    // The channel disappears between the handler's read and its write, as when
    // a "bot removed" update is handled meanwhile.
    function removeBeforeNextSave(s: Awaited<ReturnType<typeof setup>>) {
      const update = s.config.updateChannelConfig.bind(s.config);
      vi.spyOn(s.config, "updateChannelConfig").mockImplementationOnce(async (id, addedAt, patch) => {
        await s.config.removeChannelConfig(id);
        return update(id, addedAt, patch);
      });
    }

    it("removing the mapping says the channel is gone", async () => {
      const s = await setup({ channels: [channel(CHANNEL_ID, "Coffee", "ws1", savedMapping)] });
      removeBeforeNextSave(s);

      await s.press(`remove_mapping:${CHANNEL_ID}`);

      expect(s.lastText()).toBe(l.settingsChannelNotFound);
      expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
    });

    it("choosing the leave value says the channel is gone", async () => {
      const s = await setup();
      await s.press(`set_mapping:${CHANNEL_ID}`);
      await s.press(s.button("Stage").callback_data!);
      await s.press(s.button("Subscriber").callback_data!);
      removeBeforeNextSave(s);

      await s.press(s.button("Left").callback_data!);

      expect(s.lastText()).toBe(l.settingsChannelNotFound);
      expect(s.texts()).not.toContain(l.settingsMappingSaved("Stage", "Subscriber", "Left"));
      expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();
    });

    it("typing the leave value says the channel is gone and ends the input", async () => {
      const s = await setup();
      await s.press(`select_prop:${CHANNEL_ID}:custom.note`);
      await s.type("in channel");
      removeBeforeNextSave(s);

      await s.type("gone");
      expect(s.lastText()).toBe(l.settingsChannelNotFound);
      expect(await s.config.getChannelConfig(CHANNEL_ID)).toBeUndefined();

      // The next message is no longer taken as a leave value.
      const sent = s.texts().length;
      await s.type("hello");
      expect(s.texts()).toHaveLength(sent);
    });
  });

  it("keeps the card when properties cannot be loaded", async () => {
    const s = await setup();
    s.crm.failWith("GET /workspaces/:ws/properties/contacts", 500);

    await s.press(`set_mapping:${CHANNEL_ID}`);

    expect(s.lastText()).toBe(l.settingsCouldNotLoadProps);
    expect(s.lastButtons()[0].callback_data).toBe(`set_mapping:${CHANNEL_ID}`);
  });

  it("explains when no property can be mapped", async () => {
    const s = await setup({ properties: [phone] });

    await s.press(`set_mapping:${CHANNEL_ID}`);

    expect(s.lastText()).toBe(l.settingsNoConfigurableProps);
  });

  it("does not write the CRM while setting a mapping", async () => {
    const s = await setup();

    await s.press(`set_mapping:${CHANNEL_ID}`);
    await s.press(s.button("Stage").callback_data!);
    await s.press(s.button("Subscriber").callback_data!);
    await s.press(s.button("Left").callback_data!);

    expect(s.crm.writes()).toEqual([]);
  });
});
