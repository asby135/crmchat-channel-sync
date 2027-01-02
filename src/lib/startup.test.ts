import { describe, it, expect, vi, afterEach } from "vitest";
import { BOT_COMMANDS, redactBotToken, runMain, setCommandsSafely } from "./startup.js";

afterEach(() => vi.restoreAllMocks());

// 2027-01-02: at start, setMyCommands timed out (ETIMEDOUT), main() rejected,
// `main().catch(console.error)` logged it and the process exited with code 0.
// Railway's "restart on failure" saw a success and the bot stayed down.
describe("setCommandsSafely", () => {
  it("sets the command menu", async () => {
    const setMyCommands = vi.fn().mockResolvedValue(true);

    await setCommandsSafely({ setMyCommands });

    expect(setMyCommands).toHaveBeenCalledWith(BOT_COMMANDS);
  });

  it("does not stop the start when Telegram does not answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const setMyCommands = vi.fn().mockRejectedValue(
      Object.assign(new Error("request to https://api.telegram.org/bot123456:AAsecret/setMyCommands failed"), {
        code: "ETIMEDOUT",
      }),
    );

    await expect(setCommandsSafely({ setMyCommands })).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).not.toContain("AAsecret");
  });
});

describe("runMain", () => {
  it("exits with code 1 when the start fails, so the host restarts the bot", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();

    await runMain(() => Promise.reject(new Error("getMe timed out")), exit);

    expect(exit).toHaveBeenCalledWith(1);
  });

  it("does not print the bot token from a failed request", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await runMain(
      () => Promise.reject(new Error("request to https://api.telegram.org/bot123456:AAsecret-_x/getMe failed")),
      vi.fn(),
    );

    const printed = error.mock.calls.flat().join(" ");
    expect(printed).not.toContain("AAsecret");
    expect(printed).toContain("bot<token>");
  });

  it("leaves the process alone when main finishes", async () => {
    const exit = vi.fn();

    await runMain(() => Promise.resolve(), exit);

    expect(exit).not.toHaveBeenCalled();
  });
});

describe("redactBotToken", () => {
  it("masks every token in a text", () => {
    expect(redactBotToken("a /bot1:AB_c-d/ b bot22:xyz c")).toBe("a /bot<token>/ b bot<token> c");
  });
});
