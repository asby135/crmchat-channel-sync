import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  BotConfig,
  ChannelConfig,
  SessionData,
  StatEvent,
  DailyStats,
} from "./types.js";

export class ConfigStore {
  private filePath: string;
  private config: BotConfig;
  private _saveChain: Promise<void> = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath ?? process.env.CONFIG_PATH ?? "./data/config.json";
    this.config = { channels: {}, sessions: {}, stats: {} };
  }

  /** Await any in-flight save (useful for tests). */
  waitForSave(): Promise<void> {
    return this._saveChain;
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.filePath, "utf-8");
      this.config = JSON.parse(raw) as BotConfig;
    } catch (err: unknown) {
      if (err instanceof SyntaxError) {
        console.warn(
          `[ConfigStore] Corrupted config file at ${this.filePath}, initializing empty config`
        );
      }
      // File doesn't exist or is corrupted — start fresh
      this.config = { channels: {}, sessions: {}, stats: {} };
    }
  }

  /**
   * Write the whole config to disk. Rejects if this write fails, so the caller
   * can say so; the queue keeps going for later writes. The change stays in
   * memory and reaches the disk with the next successful save.
   */
  async save(): Promise<void> {
    const write = this._saveChain.then(() => this._doSave());
    this._saveChain = write.catch((err) => {
      console.error("[ConfigStore] Save failed:", err);
    });
    await write;
  }

  private async _doSave(): Promise<void> {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });

    const tmpPath = `${this.filePath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(this.config, null, 2), "utf-8");
    await rename(tmpPath, this.filePath);
  }

  // --- Channel configs ---
  //
  // Every method is async. A write resolves once it is on disk and rejects if
  // saving failed, so the callers work the same once this store is backed by
  // Postgres. Reads return copies: changing one never changes what is stored.

  async getChannelConfig(channelId: number): Promise<ChannelConfig | undefined> {
    return copy(this.config.channels[String(channelId)]);
  }

  /** Store a whole channel: only for connecting it. Later changes use updateChannelConfig. */
  async setChannelConfig(channelId: number, config: ChannelConfig): Promise<void> {
    this.config.channels[String(channelId)] = copy(config);
    await this.save();
  }

  /**
   * Change some fields of a channel, only while it is still the connection the
   * caller read: `addedAt` is that connection's. Returns false and writes
   * nothing if the channel is gone, or was removed and connected again
   * meanwhile (possibly to another workspace). Fields not named keep their
   * current value, even if they changed since the caller read the channel.
   */
  async updateChannelConfig(
    channelId: number,
    addedAt: string,
    patch: Partial<Omit<ChannelConfig, "channelId" | "addedAt">>,
  ): Promise<boolean> {
    const current = this.config.channels[String(channelId)];
    if (!current || current.addedAt !== addedAt) return false;
    this.config.channels[String(channelId)] = { ...current, ...copy(patch) };
    await this.save();
    return true;
  }

  /** Returns whether the channel was connected. */
  async removeChannelConfig(channelId: number): Promise<boolean> {
    const existed = String(channelId) in this.config.channels;
    delete this.config.channels[String(channelId)];
    await this.save();
    return existed;
  }

  async getAllChannelConfigs(): Promise<ChannelConfig[]> {
    return Object.values(this.config.channels).map((c) => copy(c));
  }

  // --- Sessions ---

  async getSession(chatId: number): Promise<SessionData | undefined> {
    return copy(this.config.sessions[String(chatId)]);
  }

  async setSession(chatId: number, session: SessionData): Promise<void> {
    this.config.sessions[String(chatId)] = copy(session);
    await this.save();
  }

  async removeSession(chatId: number): Promise<void> {
    delete this.config.sessions[String(chatId)];
    await this.save();
  }

  // --- Lookups ---

  async getChannelsByWorkspace(workspaceId: string): Promise<ChannelConfig[]> {
    return Object.values(this.config.channels)
      .filter((c) => c.workspaceId === workspaceId)
      .map((c) => copy(c));
  }

  // --- Stats (per-day counters keyed by YYYY-MM-DD UTC) ---

  /**
   * Increment the counter for `event` on today's UTC date. Best effort: a
   * failed save is logged and never fails the action being counted.
   */
  async incrementStat(event: StatEvent, now: Date = new Date()): Promise<void> {
    const key = isoDate(now);
    if (!this.config.stats) this.config.stats = {};
    const day = this.config.stats[key] ?? {};
    day[event] = (day[event] ?? 0) + 1;
    this.config.stats[key] = day;
    try {
      await this.save();
    } catch {
      // Already logged by save(); the count reaches disk with the next save.
    }
  }

  /**
   * Sum each stat over the trailing `days` UTC days, ending at `now` (inclusive).
   * `days = 7` returns the rolling week including today.
   */
  async rollupStats(days: number, now: Date = new Date()): Promise<Record<StatEvent, number>> {
    const out: Record<StatEvent, number> = {
      bot_started: 0,
      workspace_connected: 0,
      channel_connected: 0,
      sync_completed: 0,
    };
    const stats = this.config.stats ?? {};
    for (let i = 0; i < days; i++) {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - i);
      const day = stats[isoDate(d)];
      if (!day) continue;
      for (const k of Object.keys(out) as StatEvent[]) {
        out[k] += day[k] ?? 0;
      }
    }
    return out;
  }
}

function copy<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
// Re-export for tests / consumers that only import from store.
export type { DailyStats };
