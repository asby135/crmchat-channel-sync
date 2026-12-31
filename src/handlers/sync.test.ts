import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildFullName, bulkSync, type SyncResult } from "./sync.js";
import { ApiError, CrmChatClient } from "../api/client.js";
import { installFakeCrm, manyContacts } from "../test-support/bot-harness.js";

// ── Mock sleep to speed up tests ──────────────────────────────────────

vi.mock("../lib/rate-limiter.js", () => ({
  sleep: vi.fn(() => Promise.resolve()),
}));

// ── Helpers ───────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: { "Content-Type": "application/json" },
  });
}

function singlePage<T>(data: T[]) {
  return { data, hasMore: false, cursors: { next: null, previous: null } };
}

function makeParticipantsResponse(
  users: Array<{
    id: number;
    firstName?: string;
    lastName?: string;
    username?: string;
    deleted?: boolean;
  }>,
) {
  return {
    result: {
      _: "channels.channelParticipants",
      count: users.length,
      participants: users.map((u) => ({
        _: "channelParticipant",
        userId: u.id,
        date: 1700000000,
      })),
      users: users.map((u) => ({
        _: "user",
        id: u.id,
        firstName: u.firstName,
        lastName: u.lastName,
        username: u.username,
        deleted: u.deleted,
      })),
    },
  };
}

function makeEmptyParticipantsResponse() {
  return {
    result: {
      _: "channels.channelParticipants",
      count: 0,
      participants: [],
      users: [],
    },
  };
}

function makeContact(telegramId: number, name: string) {
  return {
    id: `contact-${telegramId}`,
    fullName: name,
    workspaceId: "ws1",
    ownerId: "owner1",
    telegram: { id: telegramId, username: `user${telegramId}` },
  };
}

// ── Setup ─────────────────────────────────────────────────────────────

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

const defaultOptions = {
  workspaceId: "ws1",
  accountId: "acc1",
  channelId: 12345,
  accessHash: "abc123",
};

// ── buildFullName tests ───────────────────────────────────────────────

describe("buildFullName", () => {
  it("returns first and last name joined", () => {
    expect(buildFullName("John", "Doe")).toBe("John Doe");
  });

  it("returns only first name when last is undefined", () => {
    expect(buildFullName("John", undefined)).toBe("John");
  });

  it("returns fallback when both are undefined", () => {
    expect(buildFullName(undefined, undefined, 12345)).toBe("User 12345");
  });

  it("returns fallback when both are empty strings", () => {
    expect(buildFullName("", "", 12345)).toBe("User 12345");
  });
});

// ── bulkSync tests ────────────────────────────────────────────────────

describe("bulkSync", () => {
  it("creates all contacts when none exist", async () => {
    const users = [
      { id: 100, firstName: "Alice", lastName: "A", username: "alice" },
      { id: 200, firstName: "Bob", lastName: "B", username: "bob" },
      { id: 300, firstName: "Carol", lastName: "C", username: "carol" },
    ];

    fetchSpy
      // listProperties (required custom props check)
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      // listContacts (paginated, returns empty)
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      // callTelegramRaw - first page with 3 participants
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      // createContact for Alice
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice A") }),
      )
      // createContact for Bob
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(200, "Bob B") }),
      )
      // createContact for Carol
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(300, "Carol C") }),
      );

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client });

    expect(result).toEqual({
      created: 3,
      existing: 0,
      private: 0,
      failed: 0,
      total: 3,
    });
  });

  it("skips existing contacts", async () => {
    const users = [
      { id: 100, firstName: "Alice", username: "alice" },
      { id: 200, firstName: "Bob", username: "bob" },
      { id: 300, firstName: "Carol", username: "carol" },
    ];

    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      // listContacts returns one existing contact (Bob)
      .mockResolvedValueOnce(
        jsonResponse(singlePage([makeContact(200, "Bob B")])),
      )
      // callTelegramRaw
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      // createContact for Alice
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice") }),
      )
      // createContact for Carol
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(300, "Carol") }),
      );

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client });

    expect(result).toEqual({
      created: 2,
      existing: 1,
      private: 0,
      failed: 0,
      total: 3,
    });
  });

  it("counts deleted users as private", async () => {
    const users = [
      { id: 100, firstName: "Alice", username: "alice" },
      { id: 200, firstName: "Ghost", deleted: true },
    ];

    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      // createContact for Alice only
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice") }),
      );

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client });

    expect(result).toEqual({
      created: 1,
      existing: 0,
      private: 1,
      failed: 0,
      total: 2,
    });
  });

  it("counts failed contact creation and continues", async () => {
    const users = [
      { id: 100, firstName: "Alice", username: "alice" },
      { id: 200, firstName: "Bob", username: "bob" },
      { id: 300, firstName: "Carol", username: "carol" },
    ];

    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      // Alice: success
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice") }),
      )
      // Bob: failure (500)
      .mockResolvedValueOnce(
        jsonResponse({ error: "Internal error" }, 500),
      )
      // Carol: success
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(300, "Carol") }),
      );

    const client = new CrmChatClient("sk_test");

    // Suppress console.error for expected failure
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await bulkSync({ ...defaultOptions, client });
    consoleSpy.mockRestore();

    expect(result).toEqual({
      created: 2,
      existing: 0,
      private: 0,
      failed: 1,
      total: 3,
    });
  });

  it("handles empty channel", async () => {
    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(makeEmptyParticipantsResponse()));

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client });

    expect(result).toEqual({
      created: 0,
      existing: 0,
      private: 0,
      failed: 0,
      total: 0,
    });
  });

  it("fires onProgress callback with correct counts", async () => {
    // Create exactly 3 users (less than 200 so progress fires at the end)
    const users = [
      { id: 100, firstName: "Alice" },
      { id: 200, firstName: "Bob" },
      { id: 300, firstName: "Carol" },
    ];

    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice") }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(200, "Bob") }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(300, "Carol") }),
      );

    const client = new CrmChatClient("sk_test");
    const progressCalls: Array<[number, number]> = [];
    const onProgress = (synced: number, total: number) => {
      progressCalls.push([synced, total]);
    };

    await bulkSync({ ...defaultOptions, client, onProgress });

    // Should fire at least once (at the end since total < 200)
    expect(progressCalls.length).toBeGreaterThan(0);
    // The last call should be [3, 3]
    expect(progressCalls[progressCalls.length - 1]).toEqual([3, 3]);
  });

  it("applies property mapping when creating contacts", async () => {
    const users = [{ id: 100, firstName: "Alice" }];

    fetchSpy
      // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(singlePage([])))
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse(users)))
      .mockResolvedValueOnce(
        jsonResponse({ data: makeContact(100, "Alice") }),
      );

    const client = new CrmChatClient("sk_test");
    await bulkSync({
      ...defaultOptions,
      client,
      propertyMapping: {
        propertyKey: "custom.stage",
        propertyName: "Stage",
        joinValue: "subscriber",
        joinLabel: "Subscriber",
        leaveValue: "unsubscribed",
        leaveLabel: "Unsubscribed",
      },
    });

    // Verify the createContact call included custom field
    // The 4th fetch call (index 3) is the createContact
    const createCall = fetchSpy.mock.calls[3];
    const body = JSON.parse(createCall[1].body);
    expect(body.custom).toEqual({ stage: "subscriber" });
  });

  it("uses channelParticipantsSearch filter so megagroups can paginate past 200 (regression)", async () => {
    // channels.getParticipants with `channelParticipantsRecent` is server-capped
    // at ~200 results regardless of offset. Using `channelParticipantsSearch`
    // with empty q is the full-enumeration pattern. Lock in the filter choice
    // so it can't silently drift back.
    fetchSpy
      .mockResolvedValueOnce(jsonResponse(singlePage([])))                  // listProperties
      .mockResolvedValueOnce(jsonResponse(singlePage([])))                  // listContacts
      .mockResolvedValueOnce(jsonResponse(makeParticipantsResponse([       // MTProto
        { id: 1, firstName: "Solo", username: "solo" },
      ])))
      .mockResolvedValueOnce(jsonResponse({ data: makeContact(1, "Solo") })); // createContact

    const client = new CrmChatClient("sk_test");
    await bulkSync({ ...defaultOptions, client });

    // Third fetch call (index 2) is the MTProto getParticipants invocation.
    const mtprotoCall = fetchSpy.mock.calls[2];
    const body = JSON.parse(mtprotoCall[1].body);
    expect(body.params.filter).toEqual({ _: "channelParticipantsSearch", q: "" });
  });

  // Regression (T2a): contacts past 2,000 were missed by the dedup read, so a
  // subscriber already in the CRM was created again.
  function participantsFor(users: Parameters<typeof makeParticipantsResponse>[0]) {
    return (_method: string, params: Record<string, any>) =>
      params.offset === 0 ? makeParticipantsResponse(users).result : makeEmptyParticipantsResponse().result;
  }

  it("finds a subscriber who is contact number 2,400 and does not create a duplicate", async () => {
    const crm = installFakeCrm({
      contacts: manyContacts(2500),
      telegramCall: participantsFor([
        { id: 2400, firstName: "Late", username: "late" },
        { id: 9999, firstName: "New", username: "newbie" },
      ]),
    });

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client });

    expect(result).toMatchObject({ created: 1, existing: 1, failed: 0, total: 2 });
    const creates = crm.writes().filter((r) => r.method === "POST" && r.path === "/workspaces/ws1/contacts");
    expect(creates).toHaveLength(1);
    expect(creates[0].body).toMatchObject({ telegram: { id: 9999 } });
  });

  it("fails without creating anything when the contact list cannot be read to the end", async () => {
    const crm = installFakeCrm({
      contacts: manyContacts(300),
      telegramCall: participantsFor([{ id: 9999, firstName: "New" }]),
    });
    crm.failWith("GET /workspaces/:ws/contacts", 503);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const client = new CrmChatClient("sk_test");
    await expect(bulkSync({ ...defaultOptions, client })).rejects.toBeInstanceOf(ApiError);

    expect(crm.writes()).toEqual([]);
  });

  it("Stop during the contact read ends the sync before any subscriber is read", async () => {
    const stop = new AbortController();
    const crm = installFakeCrm({
      contacts: manyContacts(300),
      telegramCall: participantsFor([{ id: 9999, firstName: "New" }]),
    });
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (String(input).includes("/contacts")) stop.abort();
      return realFetch(input, init);
    });

    const client = new CrmChatClient("sk_test");
    const result = await bulkSync({ ...defaultOptions, client, signal: stop.signal });

    expect(result).toEqual({ created: 0, existing: 0, private: 0, failed: 0, total: 0 });
    expect(crm.requests.some((r) => r.path.includes("/call/"))).toBe(false);
    expect(crm.writes()).toEqual([]);
  });
});
