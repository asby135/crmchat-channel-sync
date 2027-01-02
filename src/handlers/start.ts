import { Markup, type Telegraf } from "telegraf";
import { CrmChatClient, ApiAuthError } from "../api/client.js";
import type { Workspace } from "../api/types.js";
import type { ConfigStore } from "../config/store.js";
import { isInTextInputFlow } from "./settings.js";
import { t } from "../i18n/index.js";
import { buildPromotionMenu } from "../lib/promotion-menu.js";

// ── Pending picker cache (for workspace picker flow) ────────────────

// Workspaces are cached with the key so paging doesn't refetch every org.
const pendingPickers = new Map<number, { apiKey: string; workspaces: Workspace[] }>();

// ── Workspace picker (paginated) ─────────────────────────────────────

/**
 * Telegram rejects inline keyboards over 100 buttons ("reply markup is too
 * long"), and an agency-scale API key can see more workspaces than that.
 * Ten per page plus a three-button nav row stays well under the limit no
 * matter how many workspaces the key has.
 */
export const WORKSPACE_PAGE_SIZE = 10;

export function buildWorkspacePicker(
  workspaces: Workspace[],
  page: number,
  l: ReturnType<typeof t>,
): { text: string; extra: object; page: number } {
  const sorted = [...workspaces].sort((a, b) => a.name.localeCompare(b.name));
  const totalPages = Math.max(1, Math.ceil(sorted.length / WORKSPACE_PAGE_SIZE));
  const current = Math.min(Math.max(0, page), totalPages - 1);

  const rows = sorted
    .slice(current * WORKSPACE_PAGE_SIZE, (current + 1) * WORKSPACE_PAGE_SIZE)
    .map((ws) => [Markup.button.callback(ws.name, `pick_ws:${ws.id}:${ws.organizationId}`)]);

  if (totalPages > 1) {
    const nav = [];
    if (current > 0) nav.push(Markup.button.callback("◀️", `ws_page:${current - 1}`));
    nav.push(Markup.button.callback(l.pickWorkspacePage(current + 1, totalPages), "noop"));
    if (current < totalPages - 1) {
      nav.push(Markup.button.callback("▶️", `ws_page:${current + 1}`));
    }
    rows.push(nav);
  }

  const text =
    totalPages > 1
      ? `${l.pickWorkspace}\n\n${l.pickWorkspaceCount(sorted.length)}`
      : l.pickWorkspace;

  return { text, extra: { ...Markup.inlineKeyboard(rows) }, page: current };
}

// ── Exported helper (testable without Telegraf context) ──────────────

export async function validateApiKey(
  apiKey: string,
): Promise<{ workspaces: Workspace[] } | { error: string }> {
  let client: CrmChatClient;
  try {
    client = new CrmChatClient(apiKey);
  } catch {
    return { error: "Invalid API key. Check Settings > API Keys in CRMChat." };
  }

  let orgs;
  try {
    orgs = await client.listOrganizations();
  } catch (err) {
    if (err instanceof ApiAuthError) {
      return { error: "Invalid API key. Check Settings > API Keys in CRMChat." };
    }
    return { error: "Could not reach CRMChat API. Please try again." };
  }

  if (!orgs.length) {
    return { error: "No organizations found for this API key." };
  }

  // Aggregate workspaces across ALL organizations the API key can see.
  // Picking only orgs[0] hid workspaces in newly-created orgs (bug: bot
  // silently auto-selected the wrong workspace instead of showing a picker).
  const workspaces: Workspace[] = [];
  try {
    const perOrg = await Promise.all(orgs.map((o) => client.listWorkspaces(o.id)));
    for (const list of perOrg) workspaces.push(...list);
  } catch {
    return { error: "Could not reach CRMChat API. Please try again." };
  }

  if (!workspaces.length) {
    return { error: "No workspaces found for this organization." };
  }

  return { workspaces };
}

/** Create session for a specific workspace (used after picker or single-workspace auto-select) */
export async function createSession(
  config: ConfigStore,
  chatId: number,
  apiKey: string,
  workspace: Workspace,
  organizationId: string,
): Promise<void> {
  await config.setSession(chatId, {
    apiKey,
    workspaceId: workspace.id,
    organizationId,
    authenticatedAt: new Date().toISOString(),
  });
  await config.incrementStat("workspace_connected");
  console.log("[start] Session created for workspace:", workspace.name);
}

// Keep backward compat for tests
export async function validateAndCreateSession(
  apiKey: string,
  config: ConfigStore,
  chatId: number,
): Promise<{ workspaceName: string } | { error: string }> {
  const result = await validateApiKey(apiKey);
  if ("error" in result) return result;

  const workspace = result.workspaces[0];
  await createSession(config, chatId, apiKey, workspace, workspace.organizationId);
  return { workspaceName: workspace.name };
}

// ── Localized error mapping ─────────────────────────────────────────

function localizeError(error: string, lang: string | undefined): string {
  const l = t(lang);
  const map: Record<string, string> = {
    "Invalid API key. Check Settings > API Keys in CRMChat.": l.invalidApiKey,
    "Could not reach CRMChat API. Please try again.": l.apiUnreachable,
    "No organizations found for this API key.": l.noOrganizations,
    "No workspaces found for this organization.": l.noWorkspaces,
  };
  return map[error] ?? error;
}

// ── Main menu rendering (shared by /start and main_menu_global) ─────

type MainMenuRender = (text: string, extra: object) => Promise<unknown>;

async function renderMainMenu(
  config: ConfigStore,
  session: { apiKey: string; workspaceId: string; organizationId: string },
  lang: string | undefined,
  render: MainMenuRender,
): Promise<void> {
  const l = t(lang);

  // Resolve workspace name once for all branches.
  let workspaceName = session.workspaceId;
  try {
    const apiClient = new CrmChatClient(session.apiKey);
    const workspaces = await apiClient.listWorkspaces(session.organizationId);
    const ws = workspaces.find((w) => w.id === session.workspaceId);
    if (ws) workspaceName = ws.name;
  } catch {
    // keep fallback
  }

  const channels = await config.getChannelsByWorkspace(session.workspaceId);
  const switchRow = [Markup.button.callback(l.switchWorkspaceBtn, "switch_workspace")];

  if (channels.length === 0) {
    await render(l.mainMenuNoChannels(workspaceName), {
      ...Markup.inlineKeyboard([switchRow]),
    });
    return;
  }

  if (channels.length === 1) {
    const { text, extra } = buildPromotionMenu(channels[0], workspaceName, l);
    await render(text, extra);
    return;
  }

  const channelRows = channels.map((ch) => [
    Markup.button.callback(ch.channelTitle, `main_menu:${ch.channelId}`),
  ]);
  await render(l.mainMenuPickChannel, {
    ...Markup.inlineKeyboard([...channelRows, switchRow]),
  });
}

// ── Handler registration ─────────────────────────────────────────────

export function registerStartHandler(bot: Telegraf, config: ConfigStore): void {

  /** Shared logic for handling an API key (deep link or text input) */
  async function handleApiKey(
    apiKey: string,
    chatId: number,
    lang: string | undefined,
    reply: (text: string, extra?: object) => Promise<unknown>,
  ) {
    const l = t(lang);
    const result = await validateApiKey(apiKey);

    if ("error" in result) {
      await reply(localizeError(result.error, lang));
      return;
    }

    // Always show the picker with ALL workspaces across every org the API
    // key can see, even when there's only one. The user asked to confirm
    // the target workspace explicitly so the bot never silently picks the
    // wrong one.
    pendingPickers.set(chatId, { apiKey, workspaces: result.workspaces });
    const { text, extra } = buildWorkspacePicker(result.workspaces, 0, l);
    await reply(text, extra);
  }

  // /start command (with or without deep-link payload)
  bot.start(async (ctx) => {
    const chatId = ctx.chat.id;
    const payload = ctx.startPayload?.trim();
    const lang = ctx.from?.language_code;
    const l = t(lang);
    await config.incrementStat("bot_started");

    // Flow A: deep link with API key
    if (payload && payload.startsWith("sk_")) {
      await handleApiKey(payload, chatId, lang, (text, extra) => ctx.reply(text, extra));
      return;
    }

    // Flow B: no deep link
    const session = await config.getSession(chatId);
    if (session) {
      await renderMainMenu(config, session, lang, (text, extra) =>
        ctx.reply(text, extra),
      );
    } else {
      await ctx.reply(l.welcome);
    }
  });

  // Global "Main menu" — branches on how many channels exist for the
  // current workspace: zero shows the "add me as admin" prompt, one
  // jumps straight into that channel's promotion menu, many shows a picker.
  bot.action("main_menu_global", async (ctx) => {
    const chatId = ctx.chat?.id;
    const lang = ctx.from?.language_code;
    const l = t(lang);
    await ctx.answerCbQuery();
    if (!chatId) return;

    const session = await config.getSession(chatId);
    if (!session) {
      await ctx.editMessageText(l.settingsSessionExpired);
      return;
    }

    await renderMainMenu(config, session, lang, (text, extra) =>
      ctx.editMessageText(text, extra),
    );
  });

  // Workspace picker page turn
  bot.action(/^ws_page:(\d+)$/, async (ctx) => {
    const chatId = ctx.chat?.id;
    const l = t(ctx.from?.language_code);
    await ctx.answerCbQuery();
    if (!chatId) return;

    const pending = pendingPickers.get(chatId);
    if (!pending) {
      await ctx.editMessageText(l.settingsSessionExpired);
      return;
    }

    const { text, extra } = buildWorkspacePicker(pending.workspaces, Number(ctx.match[1]), l);
    await ctx.editMessageText(text, extra);
  });

  // Page indicator button in the picker nav row does nothing
  bot.action("noop", (ctx) => ctx.answerCbQuery());

  // Workspace picker callback
  bot.action(/^pick_ws:(.+):(.+)$/, async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const lang = ctx.from?.language_code;
    const l = t(lang);

    const workspaceId = ctx.match[1];
    const organizationId = ctx.match[2];
    const apiKey = pendingPickers.get(chatId)?.apiKey;

    await ctx.answerCbQuery();

    if (!apiKey) {
      await ctx.editMessageText(l.settingsSessionExpired);
      return;
    }

    pendingPickers.delete(chatId);

    // Fetch workspace name
    let ws: Workspace | undefined;
    try {
      const client = new CrmChatClient(apiKey);
      const workspaces = await client.listWorkspaces(organizationId);
      ws = workspaces.find((w) => w.id === workspaceId);
    } catch {
      await ctx.editMessageText(l.apiUnreachable);
      return;
    }
    if (!ws) {
      await ctx.editMessageText(l.noWorkspaces);
      return;
    }
    // Outside the try: a failed save is not "API unreachable", it goes to bot.catch.
    await createSession(config, chatId, apiKey, ws, organizationId);
    await ctx.editMessageText(l.connectedToWorkspace(ws.name));
  });

  // Switch workspace callback
  bot.action("switch_workspace", async (ctx) => {
    const chatId = ctx.chat?.id;
    if (!chatId) return;
    const lang = ctx.from?.language_code;
    const l = t(lang);

    await ctx.answerCbQuery();
    await config.removeSession(chatId);
    await ctx.editMessageText(l.switchWorkspaceMsg);
  });

  // Text handler: capture API key input (must call next() for non-matching messages)
  bot.on("text", async (ctx, next) => {
    const text = ctx.message.text.trim();
    if (!text.startsWith("sk_")) return next();

    // Don't intercept if user is in a settings text-input flow
    if (isInTextInputFlow(ctx.chat.id)) return next();

    const chatId = ctx.chat.id;
    const lang = ctx.from?.language_code;
    await handleApiKey(text, chatId, lang, (t, extra) => ctx.reply(t, extra));
  });
}
