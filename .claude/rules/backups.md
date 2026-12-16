---
paths:
  - "routes/backups.js"
  - "lib/backup*.js"
  - "lib/restore.js"
---

# Database backups

### Database backups
Settings → Database Backups (`routes/backups.js` at `/api/backups`, `settings_backups`, never API keys; `lib/backups.js`, schedule rule in `lib/backupSchedule.js`). `VACUUM INTO` a `pos-YYYYMMDD-HHMMSS.db` (store clock) in `backups/` beside the database file (local `file:` databases only — not Turso), each run logged in `backups`; `server.js` calls `tick()` every minute (daily at `backup_time` or every `backup_every_hours`, `backup_last_scheduled_at` marks the slot); keep-last-N pruning only touches files matching that name pattern; optional `backup_copy_dir` copy (as `.partial`, then renamed). On Docker, `/app/backups-offsite` is bind-mounted from `POS_BACKUP_COPY_DIR` (an SMB share mounted on the host — manual has the steps). The synchronous driver blocks every request while a backup runs (~0.4 s per 136 MB measured). Restore: `POST /api/backups/restore` (`filename`, `from` local|copy, own `password`, `confirm: 'RESTORE'`) copies the file to `restore-staged.db`, checks it (quick_check, POS tables), takes a `pre_restore` backup, writes `restore-pending.json` and exits (Docker restarts it); `lib/restore.js` `applyPendingRestore()`, called at the top of database.js before the client opens, moves `pos.db` + `-wal`/`-shm` aside as `pos-before-restore-<stamp>.db` and renames the staged file in, writing `restore-last.json` (shown on the card). The Backups list merges `backups` rows with `pos-*.db` files on disk and in the copy folder (`kind: 'found'`); download/delete are by file name (`/api/backups/files/:filename`).
