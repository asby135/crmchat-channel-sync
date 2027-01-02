import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { writeFile, rm, mkdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigStore } from "./store.js";
import type { ChannelConfig, SessionData } from "./types.js";

function tmpConfigPath(): string {
  return join(
    tmpdir(),
    `config-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`
  );
}

const ADDED_AT = "2026-12-01T00:00:00.000Z";

function makeChannelConfig(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    channelId: -1001234567890,
    channelTitle: "Test Channel",
    workspaceId: "ws-1",
    accountId: "acc-1",
    accessHash: "0",
    apiKey: "key-1",
    addedAt: ADDED_AT,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionData> = {}): SessionData {
  return {
    apiKey: "sess-key-1",
    workspaceId: "ws-1",
    organizationId: "org-1",
    authenticatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("ConfigStore", () => {
  let filePath: string;
  let store: ConfigStore;

  beforeEach(async () => {
    filePath = tmpConfigPath();
    store = new ConfigStore(filePath);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.waitForSave();
    try {
      await rm(filePath, { force: true });
      await rm(`${filePath}.tmp`, { force: true });
    } catch {
      // ignore
    }
  });

  it("loads from non-existent file -> empty config", async () => {
    await store.load();
    expect(await store.getAllChannelConfigs()).toEqual([]);
    expect(await store.getChannelConfig(123)).toBeUndefined();
    expect(await store.getSession(456)).toBeUndefined();
  });

  it("set channel config -> persists to file", async () => {
    await store.load();
    const config = makeChannelConfig({ channelId: 100 });
    await store.setChannelConfig(100, config);
    await store.waitForSave();

    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.channels["100"]).toEqual(config);
  });

  it("get channel config -> returns what was set", async () => {
    await store.load();
    const config = makeChannelConfig({ channelId: 200 });
    await store.setChannelConfig(200, config);

    expect(await store.getChannelConfig(200)).toEqual(config);
  });

  it("remove channel config -> gone from file", async () => {
    await store.load();
    const config = makeChannelConfig({ channelId: 300 });
    await store.setChannelConfig(300, config);
    await store.waitForSave();

    expect(await store.getChannelConfig(300)).toEqual(config);

    await store.removeChannelConfig(300);
    await store.waitForSave();

    expect(await store.getChannelConfig(300)).toBeUndefined();

    const raw = await readFile(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    expect(parsed.channels["300"]).toBeUndefined();
  });

  it("remove channel config -> says whether the channel was connected", async () => {
    await store.load();
    await store.setChannelConfig(310, makeChannelConfig({ channelId: 310 }));

    expect(await store.removeChannelConfig(310)).toBe(true);
    expect(await store.removeChannelConfig(310)).toBe(false);
  });

  it("update channel config -> changes only the fields given, keeps the rest", async () => {
    await store.load();
    const mapping = {
      propertyKey: "custom.stage", propertyName: "Stage",
      joinValue: "in", joinLabel: "In", leaveValue: "out", leaveLabel: "Out",
    };
    await store.setChannelConfig(320, makeChannelConfig({ channelId: 320, propertyMapping: mapping }));

    expect(await store.updateChannelConfig(320, ADDED_AT, { subscriberCount: 7 })).toBe(true);

    const saved = JSON.parse(await readFile(filePath, "utf-8")).channels["320"];
    expect(saved.subscriberCount).toBe(7);
    expect(saved.propertyMapping).toEqual(mapping);
    expect(saved.workspaceId).toBe("ws-1");
  });

  it("update channel config -> dropping the mapping removes it from the file", async () => {
    await store.load();
    await store.setChannelConfig(330, makeChannelConfig({
      channelId: 330,
      propertyMapping: {
        propertyKey: "k", propertyName: "K", joinValue: "a", joinLabel: "a", leaveValue: "b", leaveLabel: "b",
      },
    }));

    await store.updateChannelConfig(330, ADDED_AT, { propertyMapping: undefined });

    const saved = JSON.parse(await readFile(filePath, "utf-8")).channels["330"];
    expect(saved).toBeDefined();
    expect("propertyMapping" in saved).toBe(false);
  });

  it("update channel config -> a channel that is gone stays gone", async () => {
    await store.load();
    await store.setChannelConfig(1, makeChannelConfig({ channelId: 1 }));

    expect(await store.updateChannelConfig(340, ADDED_AT, { subscriberCount: 1 })).toBe(false);

    expect(await store.getChannelConfig(340)).toBeUndefined();
    expect(JSON.parse(await readFile(filePath, "utf-8")).channels["340"]).toBeUndefined();
  });

  it("update channel config -> a channel connected again since the read is left alone", async () => {
    await store.load();
    await store.setChannelConfig(360, makeChannelConfig({ channelId: 360, workspaceId: "ws-2", addedAt: "2027-01-02T10:00:00.000Z" }));

    // A writer that read the earlier connection (ADDED_AT) finishes now.
    expect(await store.updateChannelConfig(360, ADDED_AT, { subscriberCount: 99, accountId: "old" })).toBe(false);

    const saved = JSON.parse(await readFile(filePath, "utf-8")).channels["360"];
    expect(saved.subscriberCount).toBeUndefined();
    expect(saved.accountId).toBe("acc-1");
  });

  it("a failed save rejects for its caller, and later saves still work", async () => {
    await store.load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const doSave = vi.spyOn(store as unknown as { _doSave: () => Promise<void> }, "_doSave");
    doSave.mockRejectedValueOnce(new Error("disk full"));

    await expect(store.setChannelConfig(370, makeChannelConfig({ channelId: 370 }))).rejects.toThrow("disk full");
    doSave.mockRejectedValueOnce(new Error("disk full"));
    await expect(store.removeSession(1)).rejects.toThrow("disk full");

    await store.setSession(5, makeSession());
    const saved = JSON.parse(await readFile(filePath, "utf-8"));
    expect(saved.sessions["5"]).toBeDefined();
    // The change that failed to save reaches the disk with the next save.
    expect(saved.channels["370"]).toBeDefined();
  });

  it("a failed save never fails a stat count", async () => {
    await store.load();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(store as unknown as { _doSave: () => Promise<void> }, "_doSave")
      .mockRejectedValueOnce(new Error("disk full"));

    await expect(store.incrementStat("bot_started")).resolves.toBeUndefined();
    expect((await store.rollupStats(1)).bot_started).toBe(1);
  });

  it("reads and writes are copies: changing one never changes what is stored", async () => {
    await store.load();
    const mapping = {
      propertyKey: "k", propertyName: "K", joinValue: "a", joinLabel: "a", leaveValue: "b", leaveLabel: "b",
    };
    const input = makeChannelConfig({ channelId: 350, propertyMapping: { ...mapping } });
    await store.setChannelConfig(350, input);
    input.propertyMapping!.joinValue = "changed after set";

    const read = (await store.getChannelConfig(350))!;
    read.propertyMapping!.joinValue = "changed after get";
    (await store.getChannelsByWorkspace("ws-1"))[0].channelTitle = "changed in list";
    (await store.getAllChannelConfigs())[0].workspaceId = "changed in all";

    const patch = { propertyMapping: { ...mapping, leaveValue: "c" } };
    await store.updateChannelConfig(350, ADDED_AT, patch);
    patch.propertyMapping.leaveValue = "changed after update";

    const session = makeSession();
    await store.setSession(9, session);
    session.apiKey = "changed after set";
    (await store.getSession(9))!.workspaceId = "changed after get";

    const stored = (await store.getChannelConfig(350))!;
    expect(stored.propertyMapping).toEqual({ ...mapping, leaveValue: "c" });
    expect(stored.channelTitle).toBe("Test Channel");
    expect(stored.workspaceId).toBe("ws-1");
    expect(await store.getSession(9)).toEqual(makeSession({ authenticatedAt: session.authenticatedAt }));
  });

  it("getAllChannelConfigs -> returns all", async () => {
    await store.load();
    const c1 = makeChannelConfig({ channelId: 1 });
    const c2 = makeChannelConfig({ channelId: 2 });
    await store.setChannelConfig(1, c1);
    await store.setChannelConfig(2, c2);

    const all = await store.getAllChannelConfigs();
    expect(all).toHaveLength(2);
    expect(all).toContainEqual(c1);
    expect(all).toContainEqual(c2);
  });

  it("getChannelsByWorkspace -> filters correctly", async () => {
    await store.load();
    const c1 = makeChannelConfig({ channelId: 1, workspaceId: "ws-A" });
    const c2 = makeChannelConfig({ channelId: 2, workspaceId: "ws-B" });
    const c3 = makeChannelConfig({ channelId: 3, workspaceId: "ws-A" });
    await store.setChannelConfig(1, c1);
    await store.setChannelConfig(2, c2);
    await store.setChannelConfig(3, c3);

    const wsA = await store.getChannelsByWorkspace("ws-A");
    expect(wsA).toHaveLength(2);
    expect(wsA).toContainEqual(c1);
    expect(wsA).toContainEqual(c3);

    const wsB = await store.getChannelsByWorkspace("ws-B");
    expect(wsB).toHaveLength(1);
    expect(wsB).toContainEqual(c2);

    expect(await store.getChannelsByWorkspace("ws-none")).toEqual([]);
  });

  describe("Session CRUD", () => {
    it("set and get session", async () => {
      await store.load();
      const session = makeSession();
      await store.setSession(999, session);

      expect(await store.getSession(999)).toEqual(session);
    });

    it("remove session", async () => {
      await store.load();
      const session = makeSession();
      await store.setSession(999, session);
      expect(await store.getSession(999)).toEqual(session);

      await store.removeSession(999);
      expect(await store.getSession(999)).toBeUndefined();
    });

    it("session persists to file", async () => {
      await store.load();
      const session = makeSession();
      await store.setSession(555, session);
      await store.waitForSave();

      const raw = await readFile(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      expect(parsed.sessions["555"]).toEqual(session);
    });
  });

  it("corrupted JSON file -> logs warning, returns empty config", async () => {
    const dir = join(filePath, "..");
    await mkdir(dir, { recursive: true });
    await writeFile(filePath, "{bad json!!", "utf-8");

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await store.load();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Corrupted config file")
    );
    expect(await store.getAllChannelConfigs()).toEqual([]);

    warnSpy.mockRestore();
  });

  it("atomic write (file exists after save)", async () => {
    await store.load();
    await store.setChannelConfig(1, makeChannelConfig({ channelId: 1 }));
    await store.waitForSave();

    expect(existsSync(filePath)).toBe(true);
    // tmp file should not remain
    expect(existsSync(`${filePath}.tmp`)).toBe(false);
  });
});
