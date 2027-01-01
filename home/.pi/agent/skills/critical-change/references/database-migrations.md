# Database migrations

Read for schema changes, backfills and data moves. Adapted from ECC
`skills/database-migrations` (github.com/affaan-m/ECC at bf100d5, MIT,
© 2026 Affaan Mustafa).

## Rules
- Every change is a migration file. A migration that has run in production is
  never edited; add a new one. Production rolls forward.
- Keep schema changes and data backfills in separate migrations.
- Each migration has a down path or is marked irreversible, with a recovery plan.
- Check lock modes and hold times on populated tables; set a lock timeout.
  A new NOT NULL column needs a compatible default, or: add nullable, backfill,
  then constrain.
- PostgreSQL: build indexes on existing large tables with
  `CREATE INDEX CONCURRENTLY`, outside a transaction; check that the migration
  tool allows that, and drop an invalid index left by a failed build.

## Expand, migrate, contract (rename, retype, split)
1. **Expand:** add the new column or table. Deploy code that reads the old and
   writes both atomically, on every write path (jobs, imports, admin tools).
   Drain old-only writers and their open transactions.
2. **Backfill** in bounded key ranges, one transaction per range, resumable and
   idempotent. Copy the current value inside the UPDATE, never from a value the
   application read earlier. Then require zero mismatches.
3. **Migrate:** read the new, keep writing both through the rollback window.
4. **Contract:** end the window, move constraints and dependencies, remove every
   old reader (including non-application ones), then drop in a later migration.
   Remove code first, drop the column in a later deploy.

After new-only writes begin, the old column is stale: rolling back to old
readers needs a reconciliation plan.
