import "dotenv/config";
import { Telegraf } from "telegraf";
import { ConfigStore } from "./config/store.js";
import { registerStartHandler } from "./handlers/start.js";
import { registerSyncHandler } from "./handlers/sync.js";
import { registerSettingsHandler } from "./handlers/settings.js";
import { registerAdminHandler } from "./handlers/admin.js";
import { registerMyChatMemberListener } from "./listeners/my-chat-member.js";
import { registerChatMemberListener } from "./listeners/chat-member.js";
import { t } from "./i18n/index.js";
import { describeErrorForLog, describeUpdateForLog } from "./lib/error-log.js";
import { runMain, setCommandsSafely } from "./lib/startup.js";

const token = process.env.BOT_TOKEN;
if (!token) throw new Error("BOT_TOKEN required");

const bot = new Telegraf(token, {
  telegram: { webhookReply: false },
});

// Default parse_mode: "HTML" for all outgoing text messages
bot.use((ctx, next) => {
  const tg = ctx.telegram;
  const origSend = tg.sendMessage.bind(tg);
  tg.sendMessage = ((chatId: number | string, text: string, extra?: object) =>
    origSend(chatId, text, { parse_mode: "HTML", ...extra })) as typeof tg.sendMessage;

  const origEdit = tg.editMessageText.bind(tg);
  tg.editMessageText = ((
    chatId: number | string | undefined,
    messageId: number | undefined,
    inlineMessageId: string | undefined,
    text: string,
    extra?: object,
  ) =>
    origEdit(chatId, messageId, inlineMessageId, text, {
      parse_mode: "HTML",
      ...extra,
    })) as typeof tg.editMessageText;

  return next();
});

const config = new ConfigStore();

async function main() {
  await config.load();

  // Register handlers
  registerStartHandler(bot, config);
  registerSyncHandler(bot, config);
  registerSettingsHandler(bot, config);
  registerAdminHandler(bot, config);
  registerMyChatMemberListener(bot, config);
  registerChatMemberListener(bot, config);

  // Replaces Telegraf's default handler, which logs the full update — including
  // an API key the user just pasted. Log identifiers only, and tell the user
  // something went wrong instead of leaving them with silence.
  bot.catch(async (err, ctx) => {
    console.error(
      `[bot] Unhandled error (${describeUpdateForLog(ctx.update)}):`,
      describeErrorForLog(err),
    );
    // Only reply in DMs: for chat_member updates ctx.chat is the customer's channel.
    if (ctx.chat?.type !== "private") return;
    try {
      await ctx.reply(t(ctx.from?.language_code).unexpectedError);
    } catch {
      // Replying failed too; nothing more to do.
    }
  });

  // Command menu in Telegram; a failure here must not keep the bot down.
  await setCommandsSafely(bot.telegram);

  // Before launch: in Telegraf 4.16 launch() only returns once the bot stops,
  // so handlers registered after it never took effect.
  // A signal before polling started has nothing to stop: just exit.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      try {
        bot.stop(signal);
      } catch {
        process.exit(0);
      }
    });
  }

  console.log("Channel Parser Bot starting...");
  await bot.launch({
    allowedUpdates: [
      "message",
      "callback_query",
      "my_chat_member",
      "chat_member",
    ],
  });
}

// A failed start (Telegram unreachable, unreadable config) exits with code 1,
// so Railway restarts the bot instead of treating the exit as a success.
void runMain(main);
