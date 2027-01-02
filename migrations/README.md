# Migrations

Plain SQL files, applied in name order by `pnpm migrate` (`src/db/migrate.ts`).
Railway runs it as the bot service's pre-deploy command
(`node dist/db/migrate-cli.js`).

- Name files `NNNN_what_it_does.sql`, for example `0001_channels.sql`. A new
  file must sort after every file already applied.
- History is append-only. Never edit, rename or delete a file after it was
  applied anywhere: the runner refuses to start. Fix forward with a new file.
- Each file runs in its own transaction. Do not write `BEGIN`, `COMMIT`,
  `ROLLBACK` or `SAVEPOINT` (function bodies between `$$` are fine), and do not
  use `CONCURRENTLY`, which cannot run inside a transaction. The runner refuses
  such files.
- No statement timeout. Each file gets `lock_timeout` 5 s and is retried
  3 times, so a DDL never queues behind the running bot and stalls it.
- During a deploy the old and the new version run side by side. A migration may
  only add things the old version can ignore (tables, nullable columns, small
  indexes). Removals and renames go into a later deploy, once no running
  version uses the old shape.
- Only one runner works at a time (advisory lock). A second one waits up to
  5 minutes, then fails with "Another migration is still running".
