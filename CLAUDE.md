# Channel Parser Bot

## Skill routing

When the user's request matches an available skill, ALWAYS invoke it using the Skill
tool as your FIRST action. Do NOT answer directly, do NOT use other tools first.
The skill has specialized workflows that produce better results than ad-hoc answers.

Key routing rules:
- Product ideas, "is this worth building", brainstorming → invoke office-hours
- Bugs, errors, "why is this broken", 500 errors → invoke investigate
- Ship, deploy, push, create PR → invoke ship
- QA, test the site, find bugs → invoke qa
- Code review, check my diff → invoke review
- Update docs after shipping → invoke document-release
- Weekly retro → invoke retro
- Design system, brand → invoke design-consultation
- Visual audit, design polish → invoke design-review
- Architecture review → invoke plan-eng-review
- Save progress, checkpoint, resume → invoke checkpoint
- Code quality, health check → invoke health

## Testing

- Framework: vitest. CI runs `pnpm typecheck`, `pnpm build`, `pnpm migrate` and `pnpm test` on every push.
- Locally `pnpm test` fails with "vitest: command not found": the colon in the folder name `Group:Channel Sync` breaks PATH. Run `node node_modules/vitest/vitest.mjs run` and `node node_modules/typescript/bin/tsc --noEmit` instead.
- Database tests need `TEST_DATABASE_URL`. Start the test database with `pnpm db:test:up` (postgres:16 in Docker on port 5433), then set `TEST_DATABASE_URL=postgres://bot:bot@localhost:5433/bot_test`. Without it they are skipped locally; in CI a missing database fails the run.
