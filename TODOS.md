# TODOS

## P3: Full dashboard settings page for Channel / Chat Sync
- **What:** Build a dedicated settings page in CRMChat dashboard with channel list, property mapping UI, sync status widget, and inline channel config expansion.
- **Why:** Moves channel management from Telegram bot UI to the dashboard for a more integrated experience. Design spec is complete (wireframe, interaction states, responsive, a11y) in the CEO plan file.
- **Effort:** M (human: ~2 days / CC: ~30 min)
- **Depends on:** Config migration from local JSON to CRM API storage (new `/channel-sync-configs` endpoint needed)
- **Context:** Full design review completed 2026-04-11. Wireframe, component mapping, interaction state table, and responsive specs in `~/.gstack/projects/asby135-crmchat-channel-sync/ceo-plans/2026-04-10-channel-parser-bot.md`. Deferred because all config currently works through the Telegram bot's /settings command, and adding a dashboard page requires API-backed config storage.

## P2: Auth code flow for deep links
- **What:** Upgrade API key auth to short-lived auth codes (5-min expiry, one-time use)
- **Why:** API keys exposed in Telegram chat history when using deep links. Auth codes eliminate credential exposure.
- **Effort:** M (human: ~2 days / CC: ~20 min)
- **Depends on:** CRMChat dashboard integration (Phase 2)
- **Context:** Currently accepted risk for MVP. Should ship before broad user rollout. Requires new CRMChat API endpoint for code generation + exchange.

## P1: Fix ownerId validation order in CRM API contact create
- **What:** In `apps/backend/src/api/routers/contacts.ts`, `validateContactProperties()` create-mode injects `data[prop.key] = null` for every required property missing from the body — including `ownerId`. Validation then rejects the null as "Property is required", even though the handler applies `body.ownerId ?? context.user.id` 100 lines later. Fix: exclude server-defaulted properties from the null injection (or seed `ownerId` with the context user before validating).
- **Why:** Any workspace that marks the Owner contact property required 400s on every contact create, for every API client — the channel-parser bot, Zapier, dashboard bulk import. Hit in production 2026-08-20 across Dennis | Market Mastery, VolleyFamily, KRYPTO XY.
- **Effort:** S (human: ~1 hour / CC: ~10 min)
- **Repo:** `CRMChat Main/crm` (not this one)
- **Context:** The bot ships a workaround in `src/lib/resolve-owner.ts` that sends an explicit ownerId picked from workspace members. That workaround can be deleted once the API validates before applying its own defaults. The bot cannot reproduce the API's intended default (owner = authenticated user) because there is still no `/me` endpoint for API-key clients.

## P2: Escape user-controlled text interpolated into HTML messages
- **What:** `index.ts` sets `parse_mode: "HTML"` on every outgoing message, and i18n strings interpolate channel titles and contact names directly (17 call sites in `src/i18n/en.ts` alone). Nothing is escaped. A channel named `Маркетинг & Продажи` or `A <> B` produces invalid HTML and Telegram rejects the send with "can't parse entities".
- **Why:** The customer sees nothing at all — not a broken message, no message. It hits hardest on error paths, where the message is the only thing telling them what to fix.
- **Effort:** S (human: ~2 hours / CC: ~15 min)
- **Context:** Pre-existing, spotted while localizing error messages 2026-08-21. Fix is an `escapeHtml` helper applied to interpolated values at the i18n boundary, plus a test with a title containing `&` and `<`.

## P2: Reject repeated contact creation in the CRM API
- **What:** Let `POST` contact accept an `Idempotency-Key` header, the way notes already do in `apps/backend/src/api/routers/activities/create.ts`, or refuse a second contact with the same `telegram.id` in one workspace. Then send the key from the bot.
- **Why:** CRMChat accepts two contacts with one Telegram ID. The bot serializes creation per person and waits after a timeout, which makes duplicates rare but not impossible: a timed-out request can still finish after the next search.
- **Effort:** S (human: ~1 day / CC: ~10 min)
- **Repo:** `CRMChat Main/crm` (not this one), then a small change here
- **Depends on:** Shared contact function in this repo (task T2d of the ad join attribution plan)
- **Context:** Found by the outside review of `~/.gstack/projects/asby135-crmchat-channel-sync/ceo-plans/2026-12-25-ad-join-attribution.md`, 2026-12-30. Existing duplicates must be handled before a uniqueness rule can be switched on. The header is the simpler start.

## P3: Several bots for creating invite links
- **What:** Let a channel have extra platform bots as admins and spread invite link creation over them.
- **Why:** All customers share one bot and its hourly limit on creating links. When it is reached, visitors still get to the channel through the fallback link, but their joins are not matched to an ad.
- **Effort:** M (human: ~3 days / CC: ~20 min)
- **Depends on:** Ad join attribution release 1; the real limit measured in task T1
- **Context:** Start when the alert at 70% of the limit fires. TG Tracker's docs state 1,200 links per hour per bot and describe extra bots for volume; we have not measured it. `chat_member` updates must still be handled once, not once per bot. The customer has to add each extra bot to the channel.

## P3: Continue a bulk sync after a deploy
- **What:** After a restart, pick up an interrupted `/sync` where it stopped instead of asking the customer to start again.
- **Why:** A deploy during a large sync ends it. Starting again is safe but begins from zero, so owners of large channels may wait twice.
- **Effort:** M (human: ~2 days / CC: ~15 min)
- **Depends on:** `sync_runs` table (task T2b of the ad join attribution plan)
- **Context:** Progress and the lease will already be in `sync_runs`. Missing: a stable position in the subscriber list. `src/handlers/sync.ts` collects it by paging and one-letter searches, so the finished letters or the collected IDs have to be stored.

## P3: Ad join tracking without a CRMChat workspace
- **What:** Decide whether to offer join tracking for Meta to channel owners who do not use CRMChat: own sign-up, billing and limits instead of a workspace and API key.
- **Why:** Today the tracking is a CRMChat module, so someone without CRMChat cannot use it. Join tracking alone works without a CRM.
- **Pros:** A larger market: any channel owner who buys ads.
- **Cons:** Without CRM there are no sale events, so it competes with TG Tracker and others on price alone. Needs accounts, payments and limits outside CRMChat, and a data model not keyed by workspace.
- **Effort:** L (human: ~2 weeks / CC: ~2 hours), plus a new CEO review
- **Depends on:** Ad join attribution release 1 live; real requests from people without CRMChat
- **Context:** Raised by the owner during the design review of `~/.gstack/projects/asby135-crmchat-channel-sync/ceo-plans/2026-12-25-ad-join-attribution.md`, 2026-12-30. CEO decision 0 chose "CRMChat module, not standalone SaaS". Revisit when several such requests arrive, not before.

## P2: Bulk sync trusts a username over a Telegram ID
- **What:** In the duplicate check of `bulkSync` (`src/handlers/sync.ts`), treat a subscriber as existing only when the Telegram ID matches, or when the username matches a contact that has no Telegram ID. A username match on a contact with a different Telegram ID is not the same person.
- **Why:** Today a subscriber is skipped as "existing" if any contact has the same username, even when that contact's Telegram ID belongs to someone else. Usernames change hands on Telegram. The person never lands in the CRM and the sync reports it as existing.
- **Effort:** S (human: ~2 hours / CC: ~10 min)
- **Context:** Reproduced by the Codex review of branch `t2a-ci-regression-tests`, 2026-12-30: contact 2,001 had the same username and another Telegram ID, and the new subscriber was counted as existing. Reading all contacts (that branch) makes the case more likely, because contacts past 2,000 are now compared too. The shared contact function of the ad tracking plan (task T2d) compares usernames as well, so fix the rule there too.

## P3: Read contacts page by page in bulk sync instead of keeping the whole list
- **What:** Let `bulkSync` build its sets of Telegram IDs and usernames page by page (an async iterator or an `onPage` callback on `paginateAll`) instead of holding every full contact object.
- **Why:** The duplicate check now reads the whole workspace. Full contacts with all custom fields are kept in memory only to take two fields from each. A workspace with 100,000 contacts can need 100 MB or more per running sync, in the one process that serves every customer.
- **Effort:** S (human: ~3 hours / CC: ~15 min)
- **Context:** Found by the performance and red team reviews of branch `t2a-ci-regression-tests`, 2026-12-30. Not urgent while customer workspaces are small; do it before the first very large customer or together with T2d.

## P3: Migrations that run outside a transaction
- **What:** Let a migration file opt out of the runner's transaction (a first-line marker such as `-- migrate:no-transaction`), limited to one statement, for `CREATE INDEX CONCURRENTLY` and similar.
- **Why:** The runner refuses `CONCURRENTLY` because it wraps every file in a transaction. A plain `CREATE INDEX` on a large live table blocks the bot's writes to it while the index builds.
- **Effort:** S (human: ~3 hours / CC: ~15 min)
- **Depends on:** a table big enough that a plain index build hurts.
- **Context:** From the review of branch `t2b-1-db-foundation`, 2027-01-02. A failed concurrent build leaves an INVALID index; such a file should drop it first (`DROP INDEX CONCURRENTLY IF EXISTS`). Keep the statement-level checks in `src/db/migrate.ts` for every other file.

## P3: Railway settings in the repository (railway.json)
- **What:** Commit `railway.json` with the pre-deploy command, draining time and restart policy, so they are reviewed and versioned like code.
- **Why:** Today they live only in the Railway dashboard. A re-created service or a new environment silently loses the pre-deploy migration, and the bot would start on a schema it does not know.
- **Effort:** S (human: ~1 hour / CC: ~10 min)
- **Context:** From the review of branch `t2b-1-db-foundation`, 2027-01-02. Deferred because a config file overrides the dashboard's build and start settings, which are not visible from the repo: copy them from Railway first. Until then the startup check planned in T2b-2 (schema matches the code, else exit) is the guard.

## P1: Check that a channel button belongs to the person who taps it
- **What:** `settings_channel`, `remove_mapping`, `set_mapping`, `select_prop`, `sync_channel`, `force_sync_channel` and `stop_sync` take a channel ID from the button and never check that it belongs to the workspace of the tapper's session. `sync_channel` needs no session at all. Check `ch.workspaceId === session.workspaceId` in each and answer "channel not found" otherwise, with one test per button.
- **Why:** After a workspace switch, an old menu changes or syncs a channel of the other workspace. `set_mapping` also lists the CRM properties of the channel's workspace with its stored key. Whether Telegram accepts callback data that matches no button is not confirmed; if it does, anyone who knows a channel ID can do this.
- **Effort:** S (human: ~3 hours / CC: ~20 min)
- **Context:** Pre-existing, found in the T2b-2a review 2027-01-02 by Codex and Claude. "Sync now" got this check in T2b-2a; the other buttons did not, to keep 2a to the async store.

## P2: One my_chat_member update per channel at a time
- **What:** Adding the bot awaits two CRM requests and then writes the whole channel. A removal handled meanwhile is undone, and two overlapping additions overwrite each other. Serialize my_chat_member handling per channel, or drop a pending addition when a newer update for the channel arrives.
- **Why:** The bot ends up tracking a channel it was removed from.
- **Effort:** S (human: ~3 hours / CC: ~20 min)
- **Context:** Pre-existing, T2b-2a review 2027-01-02. Fits T2b-2c, where setup state moves into the database.

## P2: A config file that cannot be read must not be replaced by an empty one
- **What:** `ConfigStore.load()` starts from an empty config on any error (permissions, I/O, a truncated file), and the first write then overwrites the real file. It also does not check the file's shape. Rethrow everything except a missing file, copy a corrupt file aside, validate the shape.
- **Why:** All sessions and channels would be lost. In T2b-2b this file is the import source for Postgres, so an empty read would import nothing and mark the import done.
- **Effort:** S (human: ~2 hours / CC: ~15 min)
- **Context:** Pre-existing, T2b-2a review 2027-01-02. Handle inside the T2b-2b import.

## P2: "Sync now" ignores the channel's mapping
- **What:** `sync_now` in `my-chat-member.ts` calls `bulkSync` without `propertyMapping`, while `/sync` passes it. Subscribers synced from the button after adding the bot do not get the stage set by the default mapping.
- **Why:** The first sync, the one most customers run, skips the property the mapping is for.
- **Effort:** S (human: ~1 hour / CC: ~10 min)
- **Context:** Pre-existing, noticed in the T2b-2a review 2027-01-02. Check first whether leaving the mapping out was on purpose.

## P3: A join and a leave of the same person handled at once
- **What:** Telegraf handles one batch of updates concurrently. A join and a leave of the same user in `chat-member.ts` can both look the contact up and then both create or update it: a duplicate contact or the wrong final stage.
- **Why:** Rare (needs both updates in one batch), but the result is wrong data in the CRM.
- **Effort:** S (human: ~2 hours / CC: ~15 min)
- **Context:** Pre-existing, T2b-2a review 2027-01-02. A per-user queue in the listener is enough.
