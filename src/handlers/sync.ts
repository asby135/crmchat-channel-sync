import { Markup, type Telegraf } from "telegraf";
import { CrmChatClient, RateLimitError } from "../api/client.js";
import type { Contact, CreateContactInput } from "../api/types.js";
import type { ConfigStore } from "../config/store.js";
import type { PropertyMapping } from "../config/types.js";
import { sleep } from "../lib/rate-limiter.js";
import { resolveOwnerIdIfRequired } from "../lib/resolve-owner.js";
import { localizeBotError } from "../lib/api-errors.js";
import { toMtprotoChannelId } from "../lib/telegram.js";
import { resolveAccountAndAccessHash } from "../lib/resolve-channel.js";
import { t } from "../i18n/index.js";

// ── Active syncs (one per channel) ───────────────────────────────────

/**
 * Channels with a sync in flight. A channel is claimed the moment its sync
 * button is tapped, before the multi-second access-hash lookup, and released
 * when the sync ends. Without this, a second tap during the lookup started a
 * second handler that hijacked the Stop button and, if it landed a moment
 * later, launched a parallel sync that created duplicate contacts.
 * Shared by /sync and the "Sync now" button after the bot is added.
 */
const activeSyncs = new Map<number, AbortController>();

/** Claim a channel for syncing. Returns null if a sync is already running for it. */
export function claimSync(channelId: number): AbortController | null {
  if (activeSyncs.has(channelId)) return null;
  const controller = new AbortController();
  activeSyncs.set(channelId, controller);
  return controller;
}

/** Release a claim. A no-op unless `controller` still owns the channel. */
export function releaseSync(channelId: number, controller: AbortController): void {
  if (activeSyncs.get(channelId) === controller) activeSyncs.delete(channelId);
}

/**
 * Ask the running sync to stop. The claim stays until that sync actually
 * winds down, so a new one can't start on top of it.
 */
export function stopSync(channelId: number): boolean {
  const controller = activeSyncs.get(channelId);
  if (!controller) return false;
  controller.abort();
  return true;
}

// ── Flood / rate-limit retry helpers ─────────────────────────────────

const MAX_RETRIES = 3;

function extractFloodWaitSeconds(err: unknown): number | null {
  if (err instanceof RateLimitError) return err.retryAfter;
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/FLOOD_WAIT_(\d+)/);
  if (match) return Number(match[1]);
  if (msg.includes("FLOOD_WAIT")) return 30; // fallback
  return null;
}

async function withFloodRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const waitSec = extractFloodWaitSeconds(err);
      if (waitSec !== null && attempt < MAX_RETRIES - 1) {
        console.warn(
          `[withFloodRetry] Flood wait ${waitSec}s, retrying (attempt ${attempt + 1}/${MAX_RETRIES})`,
        );
        await sleep(waitSec * 1000);
        continue;
      }
      throw err;
    }
  }
  // Unreachable but satisfies TS
  throw new Error("withFloodRetry: exhausted retries");
}

// ── Types ─────────────────────────────────────────────────────────────

export interface SyncResult {
  created: number;
  existing: number;
  private: number;
  failed: number;
  total: number;
}

interface TelegramParticipant {
  _: string;
  userId: number;
  date?: number;
}

interface TelegramUser {
  _: string;
  id: number;
  firstName?: string;
  lastName?: string;
  username?: string;
  deleted?: boolean;
  bot?: boolean;
}

interface ChannelParticipantsResult {
  _: string;
  count: number;
  participants: TelegramParticipant[];
  users: TelegramUser[];
}

// ── Participant fetching ──────────────────────────────────────────────

const PARTICIPANTS_PAGE = 200;

/**
 * One-letter search queries tried when the empty query doesn't return the
 * whole channel. Telegram matches them against first name, last name and
 * username, so a subscriber is reached if any of those contains the letter.
 * Names in other scripts or made only of emoji are not covered; good enough
 * per product decision.
 */
export const SEARCH_LETTERS = [
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
];

type RawCaller = Pick<CrmChatClient, "callTelegramRaw">;

/** Subscribers found so far during the letter sweep, and Telegram's reported total. */
export type SearchProgress = (found: number, reported: number | undefined) => void | Promise<void>;

/** Every page of channelParticipantsSearch for one query. */
async function searchParticipants(
  client: RawCaller,
  workspaceId: string,
  accountId: string,
  channel: Record<string, unknown>,
  q: string,
): Promise<{ participants: TelegramParticipant[]; users: TelegramUser[] }> {
  const participants: TelegramParticipant[] = [];
  const users: TelegramUser[] = [];
  let offset = 0;

  while (true) {
    const page = (await withFloodRetry(() =>
      client.callTelegramRaw(workspaceId, accountId, "channels.getParticipants", {
        channel,
        filter: { _: "channelParticipantsSearch", q },
        offset,
        limit: PARTICIPANTS_PAGE,
        hash: "0",
      }),
    )) as ChannelParticipantsResult;

    if (q === "") {
      console.log(`[bulkSync] MTProto page: type=${page._}, participants=${page.participants?.length ?? 0}`);
    }
    if (!page.participants || page.participants.length === 0) break;

    participants.push(...page.participants);
    users.push(...(page.users ?? []));

    if (page.participants.length < PARTICIPANTS_PAGE) break;
    offset += PARTICIPANTS_PAGE;
    await sleep(2000); // rate limit between MTProto calls
  }

  return { participants, users };
}

/** Subscriber count Telegram reports for the channel, or undefined if unavailable. */
async function fetchParticipantsCount(
  client: RawCaller,
  workspaceId: string,
  accountId: string,
  channel: Record<string, unknown>,
): Promise<number | undefined> {
  try {
    const full = (await withFloodRetry(() =>
      client.callTelegramRaw(workspaceId, accountId, "channels.getFullChannel", { channel }),
    )) as { fullChat?: { participantsCount?: number } };
    return full.fullChat?.participantsCount;
  } catch (err) {
    console.warn(`[bulkSync] getFullChannel failed, sweeping letters anyway:`, String(err));
    return undefined;
  }
}

/**
 * Empty query first; if that came back with only full pages and Telegram says
 * the channel has more subscribers, sweep SEARCH_LETTERS and merge by user id.
 * Small channels (a partial first page) never make an extra request.
 */
export async function fetchAllParticipants(
  client: RawCaller,
  workspaceId: string,
  accountId: string,
  channel: Record<string, unknown>,
  signal?: AbortSignal,
  onSearchProgress?: SearchProgress,
): Promise<{ participants: TelegramParticipant[]; users: Map<number, TelegramUser> }> {
  const participants = new Map<number, TelegramParticipant>();
  const users = new Map<number, TelegramUser>();
  const add = (batch: { participants: TelegramParticipant[]; users: TelegramUser[] }) => {
    for (const u of batch.users) users.set(u.id, u);
    for (const p of batch.participants) {
      if (!participants.has(p.userId)) participants.set(p.userId, p);
    }
  };

  add(await searchParticipants(client, workspaceId, accountId, channel, ""));
  const baseline = participants.size;

  // A partial page means the empty query already returned everything.
  if (baseline === 0 || baseline % PARTICIPANTS_PAGE !== 0) {
    return { participants: [...participants.values()], users };
  }

  await sleep(2000);
  const reported = await fetchParticipantsCount(client, workspaceId, accountId, channel);
  if (reported !== undefined && reported <= baseline) {
    return { participants: [...participants.values()], users };
  }

  console.log(
    `[bulkSync] Empty query returned ${baseline} of ${reported ?? "?"}; sweeping ${SEARCH_LETTERS.length} letters`,
  );
  // The sweep takes minutes on a big channel; without this the customer
  // stares at "0/?" and assumes the bot hung.
  await onSearchProgress?.(participants.size, reported);
  for (const letter of SEARCH_LETTERS) {
    if (signal?.aborted) break;
    await sleep(2000);
    const before = participants.size;
    const batch = await searchParticipants(client, workspaceId, accountId, channel, letter);
    add(batch);
    console.log(
      `[bulkSync] q="${letter}": ${batch.participants.length} found, +${participants.size - before} new, total ${participants.size}`,
    );
    await onSearchProgress?.(participants.size, reported);
    if (reported !== undefined && participants.size >= reported) break;
  }
  console.log(
    `[bulkSync] Letter sweep done: ${participants.size} of ${reported ?? "?"} (empty query alone: ${baseline})`,
  );

  return { participants: [...participants.values()], users };
}

// ── Pure helpers ──────────────────────────────────────────────────────

export function buildFullName(
  firstName?: string,
  lastName?: string,
  telegramId?: number,
): string {
  const first = firstName?.trim() ?? "";
  const last = lastName?.trim() ?? "";

  if (first && last) return `${first} ${last}`;
  if (first) return first;
  if (last) return last;
  return `User ${telegramId ?? 0}`;
}

function buildProgressBar(ratio: number, width = 8): string {
  const filled = Math.round(ratio * width);
  return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

// ── Core sync function ────────────────────────────────────────────────

export async function bulkSync(options: {
  client: CrmChatClient;
  workspaceId: string;
  accountId: string;
  channelId: number;
  accessHash: string;
  propertyMapping?: PropertyMapping;
  onProgress?: (synced: number, total: number) => void | Promise<void>;
  onSearchProgress?: SearchProgress;
  signal?: AbortSignal;
}): Promise<SyncResult> {
  const {
    client,
    workspaceId,
    accountId,
    channelId,
    accessHash,
    signal,
    propertyMapping,
    onProgress,
    onSearchProgress,
  } = options;

  const result: SyncResult = {
    created: 0,
    existing: 0,
    private: 0,
    failed: 0,
    total: 0,
  };

  // 0. FETCH REQUIRED PROPERTIES: so we can set defaults on new contacts
  console.log(`[bulkSync] Starting sync for channel ${channelId}`);
  const properties = await client.listProperties(workspaceId);
  console.log(`[bulkSync] Fetched ${properties.length} properties`);
  const requiredCustomDefaults: Record<string, string> = {};
  for (const prop of properties) {
    if (prop.required && prop.key.startsWith("custom.")) {
      const shortKey = prop.key.replace(/^custom\./, "");
      // Use first option for select types, empty string for text
      const defaultVal = prop.options?.[0]?.value ?? "";
      if (defaultVal) {
        requiredCustomDefaults[shortKey] = defaultVal;
      }
    }
  }

  // Workspaces that mark Owner required reject creates that omit ownerId.
  const ownerId = await resolveOwnerIdIfRequired(client, workspaceId, properties);
  if (ownerId) {
    console.log(`[bulkSync] Workspace requires ownerId, assigning contacts to ${ownerId}`);
  }

  // 1. BATCH DEDUP: fetch all existing contacts, build Set of telegram IDs
  console.log(`[bulkSync] Fetching existing contacts for dedup...`);
  let existingContacts: Awaited<ReturnType<CrmChatClient["listContacts"]>>;
  try {
    existingContacts = await client.listContacts(workspaceId, { signal });
  } catch (err) {
    // Stop pressed while reading: nothing was created yet, report a stopped sync.
    if (signal?.aborted) {
      console.log(`[bulkSync] Aborted by user while reading existing contacts`);
      return result;
    }
    throw err;
  }
  console.log(`[bulkSync] Found ${existingContacts.length} existing contacts`);
  const existingTelegramIds = new Set<number>();
  const existingUsernames = new Set<string>();
  for (const contact of existingContacts) {
    if (contact.telegram?.id) {
      existingTelegramIds.add(contact.telegram.id);
    }
    if (contact.telegram?.username) {
      existingUsernames.add(contact.telegram.username.toLowerCase());
    }
  }

  // 2. FETCH SUBSCRIBERS via MTProto.
  //
  // `channelParticipantsSearch` with an empty query enumerates a megagroup
  // fully (up to ~10K), but on a broadcast channel Telegram stops at ~200, the
  // same list admins see in the "Subscribers" tab. When that happens we sweep
  // one-letter queries (a–z, а–я) and merge the results, on the hypothesis that
  // a non-empty search reaches past the visible 200. See searchParticipants.
  console.log(`[bulkSync] Fetching channel participants via MTProto...`);
  const channel = { _: "inputChannel", channelId: toMtprotoChannelId(channelId), accessHash };
  const merged = await fetchAllParticipants(
    client,
    workspaceId,
    accountId,
    channel,
    signal,
    onSearchProgress,
  );
  const allParticipants = merged.participants;
  const userMap = merged.users;

  result.total = allParticipants.length;
  console.log(`[bulkSync] Total participants: ${result.total}, existing dedup set: ${existingTelegramIds.size}`);

  // 3. FOR EACH SUBSCRIBER: create or skip
  let processed = 0;

  for (const participant of allParticipants) {
    if (signal?.aborted) {
      console.log(`[bulkSync] Aborted by user at ${processed}/${result.total}`);
      break;
    }

    const user = userMap.get(participant.userId);

    // No user data or deleted user -> private
    if (!user || !user.id || user.deleted) {
      result.private++;
      processed++;
      if (onProgress) await onProgress(processed, result.total);
      continue;
    }

    // Skip bots
    if (user.bot) {
      result.private++;
      processed++;
      if (onProgress) await onProgress(processed, result.total);
      continue;
    }

    // Already exists in CRM — fast check from batch dedup set
    if (
      existingTelegramIds.has(user.id) ||
      (user.username && existingUsernames.has(user.username.toLowerCase()))
    ) {
      result.existing++;
      processed++;
      if (onProgress) await onProgress(processed, result.total);
      continue;
    }

    // Build contact input
    const fullName = buildFullName(user.firstName, user.lastName, user.id);
    const input: CreateContactInput = {
      fullName,
      telegram: {
        id: user.id,
        username: user.username || undefined,
      },
    };
    if (ownerId) input.ownerId = ownerId;

    // Set required custom property defaults + property mapping
    if (Object.keys(requiredCustomDefaults).length > 0 || propertyMapping) {
      input.custom = { ...requiredCustomDefaults };
      if (propertyMapping) {
        const key = propertyMapping.propertyKey.replace(/^custom\./, "");
        input.custom[key] = propertyMapping.joinValue;
      }
    }

    try {
      await withFloodRetry(() => client.createContact(workspaceId, input));
      result.created++;
      // Add to set to prevent duplicates within the same batch
      existingTelegramIds.add(user.id);
    } catch (err) {
      result.failed++;
      console.error(
        `[bulkSync] Failed to create contact for user ${user.id}:`,
        err,
      );
    }

    processed++;
    if (onProgress) onProgress(processed, result.total);

    // Rate limit between CRM API create calls
    await sleep(100);
  }

  return result;
}

// ── Bot handler registration ──────────────────────────────────────────

export function registerSyncHandler(bot: Telegraf, config: ConfigStore): void {
  // /sync command: list configured channels for the user to pick
  bot.command("sync", async (ctx) => {
    const chatId = ctx.chat.id;
    const lang = ctx.from?.language_code;
    const l = t(lang);
    const session = await config.getSession(chatId);

    if (!session) {
      await ctx.reply(l.syncNeedConnect);
      return;
    }

    const channels = await config.getChannelsByWorkspace(session.workspaceId);
    if (channels.length === 0) {
      // The step where a stalled setup surfaces: workspace connected, no channel saved.
      console.log(
        `[sync] No channels for chat=${chatId} workspace=${session.workspaceId}`,
      );
      await ctx.reply(l.syncNoChannels);
      return;
    }

    const buttons = channels.map((ch) =>
      Markup.button.callback(
        ch.channelTitle,
        `sync_channel:${ch.channelId}`,
      ),
    );

    await ctx.reply(l.syncPickChannel, {
      ...Markup.inlineKeyboard(buttons, { columns: 1 }),
    });
  });

  // sync_channel callback: triggered from /sync picker, sync_now, or force re-sync
  bot.action(/^(?:force_)?sync_channel:(-?\d+)$/, async (ctx) => {
    const channelId = Number(ctx.match[1]);
    const chatId = ctx.chat?.id;
    if (!chatId) return;

    const lang = ctx.from?.language_code;
    const l = t(lang);

    const channelConfig = await config.getChannelConfig(channelId);
    if (!channelConfig) {
      await ctx.answerCbQuery();
      await ctx.editMessageText(l.syncChannelNotFound);
      return;
    }

    // Prevent accidental re-sync: offer force button instead
    if (channelConfig.lastSyncAt && !ctx.match[0].startsWith("force_sync_channel:")) {
      await ctx.answerCbQuery();
      const alreadyText = l.syncAlreadySynced(
        channelConfig.channelTitle,
        channelConfig.subscriberCount ?? 0,
      );
      const hitBroadcastCap = channelConfig.subscriberCount === 200;
      await ctx.editMessageText(
        hitBroadcastCap ? `${alreadyText}\n${l.syncBroadcastCapNote}` : alreadyText,
        { ...Markup.inlineKeyboard([
          Markup.button.callback(l.syncForceButton, `force_sync_channel:${channelId}`),
        ]) },
      );
      return;
    }

    const abortController = claimSync(channelId);
    if (!abortController) {
      await ctx.answerCbQuery(l.syncAlreadyRunning);
      return;
    }

    let handedOff = false;
    try {
      // Inside the try: if Telegram rejects the answer, the finally frees the channel.
      await ctx.answerCbQuery();
      const client = new CrmChatClient(channelConfig.apiKey);
      const channelTitle = channelConfig.channelTitle;

      // Show progress right away. The access-hash lookup below pages through the
      // account's chats and can take several seconds; with no visible change,
      // customers tapped again.
      const stopBtn = Markup.inlineKeyboard([
        Markup.button.callback(l.syncStopBtn, `stop_sync:${channelId}`),
      ]);
      const progressMsg = await ctx.editMessageText(
        l.syncProgress(channelTitle, 0, "?", buildProgressBar(0)),
        stopBtn,
      );

      // Determine message ID for editing
      const msgId =
        typeof progressMsg === "object" && "message_id" in progressMsg
          ? progressMsg.message_id
          : undefined;

      // Resolve accountId and accessHash if missing (e.g. saved at promotion time before sync_now)
      let { accountId, accessHash } = channelConfig;
      if (!accountId || !accessHash) {
        try {
          const resolved = await resolveAccountAndAccessHash(
            client,
            channelConfig.workspaceId,
            channelId,
          );
          accountId = resolved.accountId;
          accessHash = resolved.accessHash;
        } catch (err) {
          await ctx.editMessageText(
            l.syncFailed(channelTitle, localizeBotError(err, l)),
          );
          return;
        }
        // Persist so we don't have to resolve again. The lookup takes seconds:
        // if the bot was removed meanwhile, don't sync a channel that is gone.
        if (!(await config.updateChannelConfig(channelId, channelConfig.addedAt, { accountId, accessHash }))) {
          await ctx.editMessageText(l.syncChannelNotFound);
          return;
        }
      }


      let lastProgressEdit = 0;
      const onProgress = async (synced: number, total: number) => {
        if (!msgId) return;
        // Throttle edits: update at most every 2 seconds, plus always on completion
        const now = Date.now();
        if (synced < total && now - lastProgressEdit < 2000) return;
        lastProgressEdit = now;
        const ratio = total > 0 ? synced / total : 0;
        const bar = buildProgressBar(ratio);
        try {
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            l.syncProgress(channelTitle, synced, total, bar),
            stopBtn,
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
            stopBtn,
          );
        } catch {
          // Ignore edit errors (message not modified, etc.)
        }
      };

      // Run sync in background to avoid Telegraf 90s callback timeout.
      // From here the background task owns the claim and releases it when done.
      handedOff = true;
      void (async () => {
      let result: SyncResult | null = null;
      let syncErr: unknown = null;
      try {
        result = await bulkSync({
          client,
          workspaceId: channelConfig.workspaceId,
          accountId,
          channelId: channelConfig.channelId,
          accessHash,
          signal: abortController.signal,
          propertyMapping: channelConfig.propertyMapping,
          onProgress,
          onSearchProgress,
        });

        // Stopped before any subscriber was read: keep the last known count.
        const stoppedBeforeRead = abortController.signal.aborted && result.total === 0;
        if (!stoppedBeforeRead) {
          // Only the sync's own fields, and only if this connection is still
          // the channel's: settings changed meanwhile stay, a removed or
          // reconnected channel is left alone.
          // The subscribers are in the CRM either way: a failed save is logged
          // and the result is still reported, not turned into "sync failed".
          try {
            const stillConnected = await config.updateChannelConfig(channelId, channelConfig.addedAt, {
              lastSyncAt: new Date().toISOString(),
              subscriberCount: result.total,
            });
            if (stillConnected) await config.incrementStat("sync_completed");
          } catch (err) {
            console.error(`[sync] Could not save the sync result for channel ${channelId}:`, err);
          }
        }
      } catch (err) {
        syncErr = err;
        console.error(`[sync] Error syncing channel ${channelId}:`, err);
      }

      releaseSync(channelId, abortController);

      // Edit the final message (isolated from sync error handling — a failed
      // final edit should not be misreported as a sync failure)
      if (!msgId) return;

      try {
        if (result) {
          const wasStopped = abortController.signal.aborted;
          // total === 200 is the tell-tale signature of hitting the Telegram
          // broadcast-channel admin-visibility cap: our pagination loop returns
          // exactly the first page and then nothing. Surface the note so the
          // user knows it's a Telegram policy limit, not a sync failure, and
          // that ongoing chat_member tracking is unaffected.
          const hitBroadcastCap = !wasStopped && result.total === 200;
          const completionText = [
            wasStopped ? l.syncStopped(channelTitle) : l.syncComplete(channelTitle),
            l.syncNewContacts(result.created),
            l.syncExisting(result.existing),
            l.syncPrivate(result.private),
            l.syncFailedCount(result.failed),
            l.syncCheckCrm,
            ...(hitBroadcastCap ? [l.syncBroadcastCapNote] : []),
          ].join("\n");
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            completionText,
            { reply_markup: { inline_keyboard: [] } },
          );
        } else {
          const errorText = l.syncFailed(channelTitle, localizeBotError(syncErr, l));
          await ctx.telegram.editMessageText(
            chatId,
            msgId,
            undefined,
            errorText,
            { reply_markup: { inline_keyboard: [] } },
          );
        }
      } catch (editErr) {
        console.error(`[sync] Final edit failed for channel ${channelId}:`, editErr);
      }
      })(); // end background sync IIFE
    } finally {
      // Any exit before the background task took over (failed lookup, failed
      // edit) must free the channel, or it stays "already running" until restart.
      if (!handedOff) releaseSync(channelId, abortController);
    }
  });

  // Stop sync callback
  bot.action(/^stop_sync:(-?\d+)$/, async (ctx) => {
    stopSync(Number(ctx.match[1]));
    await ctx.answerCbQuery();
  });
}

