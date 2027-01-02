import { Markup, type Telegraf } from "telegraf";
import type { ConfigStore } from "../config/store.js";
import { CrmChatClient } from "../api/client.js";
import { bulkSync, claimSync, releaseSync, stopSync, type SearchProgress } from "../handlers/sync.js";
import { localizeBotError } from "../lib/api-errors.js";
import { formatChannelSettings, channelSettingsKeyboard } from "../handlers/settings.js";
import { findDefaultStageMapping } from "../lib/default-mapping.js";
import { buildPromotionMenu } from "../lib/promotion-menu.js";
import type { ChannelConfig, PropertyMapping } from "../config/types.js";
import { resolveAccountAndAccessHash } from "../lib/resolve-channel.js";
import { t } from "../i18n/index.js";

// ── Exported helper (testable without Telegraf context) ──────────────

export function determineMyChatMemberAction(
  oldStatus: string,
  newStatus: string,
  chatType: string,
): "promoted" | "demoted" | "ignore" {
  const validChatTypes = ["channel", "supergroup", "group"];
  if (!validChatTypes.includes(chatType)) return "ignore";

  const adminStatuses = ["administrator", "creator"];
  const removedStatuses = ["left", "kicked"];

  const wasAdmin = adminStatuses.includes(oldStatus);
  const isNowAdmin = adminStatuses.includes(newStatus);
  const isNowRemoved = removedStatuses.includes(newStatus);

  if (!wasAdmin && isNowAdmin) return "promoted";
  if (isNowRemoved) return "demoted";

  return "ignore";
}

/**
 * One line per my_chat_member event, so a stalled setup can be traced from
 * logs alone: who added or removed the bot, where, and what the bot did about
 * it. Never includes API keys or message text.
 */
export function formatMyChatMemberLog(event: {
  chatId: number;
  chatType: string;
  title: string;
  fromId: number;
  oldStatus: string;
  newStatus: string;
  result: string;
}): string {
  return (
    `[my_chat_member] chat=${event.chatId} type=${event.chatType} ` +
    `title=${JSON.stringify(event.title)} from=${event.fromId} ` +
    `${event.oldStatus}->${event.newStatus} result=${event.result}`
  );
}

// ── Listener registration ────────────────────────────────────────────

export function registerMyChatMemberListener(
  bot: Telegraf,
  config: ConfigStore,
): void {
  bot.on("my_chat_member", async (ctx) => {
    const { old_chat_member, new_chat_member, chat, from } = ctx.myChatMember;
    const oldStatus = old_chat_member.status;
    const newStatus = new_chat_member.status;
    const chatType = chat.type;

    const action = determineMyChatMemberAction(oldStatus, newStatus, chatType);

    const channelId = chat.id;
    const channelTitle = "title" in chat ? chat.title : `Chat ${channelId}`;
    const lang = from.language_code;
    const l = t(lang);

    const log = (result: string) =>
      console.log(
        formatMyChatMemberLog({
          chatId: channelId,
          chatType,
          title: channelTitle,
          fromId: from.id,
          oldStatus,
          newStatus,
          result,
        }),
      );

    if (action === "ignore") {
      log("ignored");
      return;
    }

    if (action === "promoted") {
      // Ignore events where "from" is a bot (including ourselves)
      if (from.is_bot) {
        log("ignored_from_bot");
        return;
      }

      const session = await config.getSession(from.id);

      if (!session) {
        // The account that added the bot never connected a workspace. Usually
        // the customer connected from one Telegram account and added the bot
        // from another. If that account never opened the bot, the DM below
        // fails with 403 and nothing else records the attempt.
        try {
          await ctx.telegram.sendMessage(
            from.id,
            l.promotedNoSession(channelTitle),
          );
          log("no_session_dm_sent");
        } catch (err) {
          log(`no_session_dm_failed error=${JSON.stringify(String(err))}`);
        }
        return;
      }

      // Try to get workspace name and a default Lead/Closed mapping for
      // nicer onboarding (so the user doesn't have to open /settings to
      // start tracking joins/leaves on a fresh workspace).
      let workspaceName = session.workspaceId;
      let defaultMapping: PropertyMapping | undefined;
      try {
        const client = new CrmChatClient(session.apiKey);
        const [workspaces, properties] = await Promise.all([
          client.listWorkspaces(session.organizationId),
          client.listProperties(session.workspaceId).catch(() => []),
        ]);
        const ws = workspaces.find((w) => w.id === session.workspaceId);
        if (ws) workspaceName = ws.name;
        defaultMapping = findDefaultStageMapping(properties);
      } catch {
        // Fall back to workspace ID and no default mapping
      }

      // Save channel config now so /settings can find it even if user picks "Settings first"
      const channelConfig: ChannelConfig = {
        channelId,
        channelTitle,
        workspaceId: session.workspaceId,
        accountId: "",       // resolved later during sync
        accessHash: "",      // resolved later during sync
        apiKey: session.apiKey,
        propertyMapping: defaultMapping,
        addedAt: new Date().toISOString(),
      };
      await config.setChannelConfig(channelId, channelConfig);
      await config.incrementStat("channel_connected");
      log(`saved workspace=${session.workspaceId}`);

      const { text, extra } = buildPromotionMenu(channelConfig, workspaceName, l);
      await ctx.telegram.sendMessage(from.id, text, extra);
    }

    if (action === "demoted") {
      // Stop a running sync first: it would keep writing this channel's
      // subscribers to the CRM, and must stop even if the save below fails.
      stopSync(channelId);
      const wasTracked = await config.removeChannelConfig(channelId);
      const removed = wasTracked ? "removed" : "removed_untracked";
      // Don't try to DM bots (including ourselves)
      if (from.is_bot) {
        log(removed);
        return;
      }
      try {
        await ctx.telegram.sendMessage(from.id, l.demoted(channelTitle));
        log(removed);
      } catch (err) {
        log(`${removed} dm_failed error=${JSON.stringify(String(err))}`);
      }
    }
  });

  // ── Inline keyboard callbacks ────────────────────────────────────

  bot.action(/^sync_now:(-?\d+)$/, async (ctx) => {
    const channelId = Number(ctx.match[1]);
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    const lang = ctx.from?.language_code;
    const l = t(lang);

    const session = await config.getSession(chatId);
    if (!session) {
      await ctx.answerCbQuery();
      await ctx.editMessageText(l.syncNowSessionExpired);
      return;
    }

    // One sync per channel, shared with /sync: a second tap gets a toast.
    const abortController = claimSync(channelId);
    if (!abortController) {
      await ctx.answerCbQuery(l.syncAlreadyRunning);
      return;
    }

    let handedOff = false;
    try {
      // Inside the try: if Telegram rejects the answer, the finally frees the channel.
      await ctx.answerCbQuery();

      // Only adding the bot connects a channel. An old button must not bring
      // back a channel the bot was removed from, nor move one to the workspace
      // the person switched to since.
      const existingConfig = await config.getChannelConfig(channelId);
      if (!existingConfig || existingConfig.workspaceId !== session.workspaceId) {
        await ctx.editMessageText(l.syncChannelNotFound);
        return;
      }
      const channelTitle = existingConfig.channelTitle;

      // Show progress right away: the access-hash lookup below can take several
      // seconds, and with no visible change customers tapped again.
      const progressMsg = await ctx.editMessageText(
        l.syncProgressShort(channelTitle, 0, "?"),
      );

      const msgId =
        typeof progressMsg === "object" && "message_id" in progressMsg
          ? progressMsg.message_id
          : undefined;

      // Resolve account and accessHash
      const client = new CrmChatClient(session.apiKey);
      let accountId: string;
      let accessHash: string;
      try {
        const resolved = await resolveAccountAndAccessHash(
          client,
          session.workspaceId,
          channelId,
        );
        accountId = resolved.accountId;
        accessHash = resolved.accessHash;
      } catch (err) {
        // Every error now carries its own explanation and next step.
        const errMsg = err instanceof Error ? err.message : "Unknown error";
        const text =
          errMsg === "NO_ACTIVE_TG_ACCOUNT"
            ? localizeBotError(err, l)
            : l.syncNowResolveFailed(localizeBotError(err, l));
        await ctx.editMessageText(text);
        return;
      }

      // The lookup above takes seconds: write only what it found, so a mapping
      // changed meanwhile stays, and a channel removed or reconnected meanwhile
      // is left alone.
      // Same workspace, checked above: the session's key is the current one.
      const found = { accountId, accessHash, apiKey: session.apiKey };
      if (!(await config.updateChannelConfig(channelId, existingConfig.addedAt, found))) {
        await ctx.editMessageText(l.syncChannelNotFound);
        return;
      }

      let lastProgressEdit = 0;
      const onProgress = async (synced: number, total: number) => {
        if (!msgId) return;
        const now = Date.now();
        if (synced < total && now - lastProgressEdit < 2000) return;
        lastProgressEdit = now;
        try {
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            l.syncProgressShort(channelTitle, synced, total),
          );
        } catch {
          // Ignore edit errors (message not modified, etc.)
        }
      };

      const onSearchProgress: SearchProgress = async (found, reported) => {
        if (!msgId) return;
        const now = Date.now();
        if (now - lastProgressEdit < 2000) return;
        lastProgressEdit = now;
        try {
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            l.syncSearching(channelTitle, found, reported ?? "?"),
          );
        } catch {
          // Ignore edit errors (message not modified, etc.)
        }
      };

      // Run sync in background to avoid Telegraf 90s callback timeout.
      // From here the background task owns the claim and releases it when done.
      handedOff = true;
      void (async () => {
      try {
        const result = await bulkSync({
          client,
          workspaceId: session.workspaceId,
          accountId,
          channelId,
          accessHash,
          signal: abortController.signal,
          onProgress,
          onSearchProgress,
        });

        // Stopped (the bot was removed): report it as stopped, keep the old state.
        const wasStopped = abortController.signal.aborted;
        if (!wasStopped) {
          // Only the sync's own fields, and only if this connection is still the
          // channel's. The subscribers are in the CRM either way, so a failed
          // save is logged and the result is still reported.
          try {
            const stillConnected = await config.updateChannelConfig(channelId, existingConfig.addedAt, {
              lastSyncAt: new Date().toISOString(),
              subscriberCount: result.total,
            });
            if (stillConnected) await config.incrementStat("sync_completed");
          } catch (err) {
            console.error(`[sync_now] Could not save the sync result for channel ${channelId}:`, err);
          }
        }

        const completionText = [
          wasStopped ? l.syncStopped(channelTitle) : l.syncComplete(channelTitle),
          l.syncNewContacts(result.created),
          l.syncExisting(result.existing),
          l.syncPrivate(result.private),
          l.syncFailedCount(result.failed),
          l.syncCheckCrm,
        ].join("\n");

        if (msgId) {
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            completionText,
          );
        }
      } catch (err) {
        console.error(`[sync_now] Error syncing channel ${channelId}:`, err);
        const errorText = l.syncFailed(channelTitle, localizeBotError(err, l));
        if (msgId) {
          try {
            await ctx.telegram.editMessageText(
              chatId,
              msgId,
              undefined,
              errorText,
            );
          } catch {
            // Ignore
          }
        }
      } finally {
        releaseSync(channelId, abortController);
      }
      })(); // end background sync IIFE
    } finally {
      // Any exit before the background task took over must free the channel.
      if (!handedOff) releaseSync(channelId, abortController);
    }
  });

  bot.action(/^settings_first:(-?\d+)$/, async (ctx) => {
    const channelId = Number(ctx.match[1]);
    const lang = ctx.from?.language_code;
    const l = t(lang);
    await ctx.answerCbQuery();

    const ch = await config.getChannelConfig(channelId);
    if (!ch) {
      await ctx.editMessageText(l.settingsChannelNotFound);
      return;
    }

    await ctx.editMessageText(formatChannelSettings(ch, l), {
      ...channelSettingsKeyboard(channelId, l),
    });
  });

  bot.action(/^not_now:(-?\d+)$/, async (ctx) => {
    const lang = ctx.from?.language_code;
    const l = t(lang);
    await ctx.answerCbQuery();
    await ctx.editMessageText(l.notNowMsg);
  });
}
