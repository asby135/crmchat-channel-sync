/**
 * Bot start-up helpers.
 *
 * A failed start must end the process with a non-zero code: Railway restarts
 * a service only "on failure", and a clean exit after an error left the bot
 * down (2027-01-02, setMyCommands timed out at start).
 */
import type { Telegram } from "telegraf";
import { describeErrorForLog } from "./error-log.js";

export const BOT_COMMANDS = [
  { command: "start", description: "Connect your CRMChat account" },
  { command: "sync", description: "Sync channel subscribers" },
  { command: "settings", description: "Configure property mappings" },
];

/** Telegram API URLs carry the bot token: /bot<id>:<secret>/method. */
export function redactBotToken(text: string): string {
  return text.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<token>");
}

/** The command menu is a nicety: failing to set it must not stop the bot. */
export async function setCommandsSafely(telegram: Pick<Telegram, "setMyCommands">): Promise<void> {
  try {
    await telegram.setMyCommands(BOT_COMMANDS);
  } catch (err) {
    console.warn("[bot] Could not set the command menu, starting anyway:", redactBotToken(describeErrorForLog(err)));
  }
}

/** Run the bot's main function; any failure exits with code 1 so the host restarts it. */
export async function runMain(
  main: () => Promise<void>,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  try {
    await main();
  } catch (err) {
    console.error("[bot] Start failed:", redactBotToken(describeErrorForLog(err)));
    exit(1);
  }
}
