# Restoring a backup onto another server

How to load a production backup into a second POS instance on another Ubuntu server
(Hyper-V VM running the POS in Portainer). Use it for either of two jobs:

- **Standby / test copy**: the other server gets production's data for testing or as a
  warm spare, while production keeps running.
- **Failover**: production is down and the other server takes over as the live POS.

The steps are the same up to step 5, where the two differ. For keeping the other server
supplied with fresh backups automatically, see [standby-snapshots.md](standby-snapshots.md).

## What a backup is (and isn't)

- A backup is one file, `pos-YYYYMMDD-HHMMSS.db`, made by **Settings → Database
  Backups**. It's a complete, consistent copy of the database. It holds every customer,
  sale, setting, employee and password.
- It does **not** hold uploaded files. Product photos, attachments, signatures and ID
  scans live in the stack's `uploads/` folder, and the database only stores their paths.
  Copy `uploads/` as well, or those files show as missing.
- **Never copy the live `pos.db`.** While the app runs, recent writes sit in
  `pos.db-wal`, so a raw copy can be missing data or be damaged. Use a `pos-*.db` backup
  file only. If you need one right now, take it with **Back up now**.

## 0. Before you start

You need:

- SSH (or console) access to both servers with `sudo`, and Portainer on the other server.
- On the other server, a POS stack already deployed from the same GitHub repo
  (`docker-compose.yml`, local `file:` database). Its code must be the **same commit as
  production or newer**. The app upgrades an older backup's tables on start, but older
  code doesn't know newer tables. Compare the build number shown in the app on both.
- `sqlite3` on the other server, used in step 5: `sudo apt install sqlite3`.

Find each stack's folder, the one that holds `data/` and `uploads/`. In Portainer,
open Stacks → the POS stack. Or, on the host, run:

```sh
docker ps --format '{{.Names}}'                     # e.g. pos_system_production-app-1
docker inspect <app container> | grep '"Source"'    # the folders mounted as /app/data and /app/uploads
```

Below, `PROD_STACK` is production's stack folder and `NEW_STACK` is the other server's.
The database is `<stack>/data/pos.db`, and the app's own backups are in
`<stack>/data/backups/`.

## 1. Get the backup file

Pick the newest backup that is known to be good. Any one of these works:

- **From the app**: production → Settings → Database Backups → **Download** on the
  backup. Then copy it to the other server, for example with WinSCP or
  `scp pos-20261130-020000.db user@NEW_HOST:/tmp/`.
- **From production's disk**:
  ```sh
  scp user@PROD_HOST:PROD_STACK/data/backups/pos-20261130-020000.db /tmp/
  ```
- **From the SMB copy folder**, if production copies backups to a share (`/mnt/pos-backups`
  on the host): copy the `pos-*.db` file from there. Ignore any `.partial` file; that's an
  unfinished copy.
- **From the standby pull folder**, if [standby-snapshots.md](standby-snapshots.md) is set up:
  `ls -1t /srv/pos-snapshots/db/pos-*.db | head -1`.

If production is down and its disk can't be reached, the share or the pull folder is your
source. The newest file there is your restore point, and anything entered after it is lost.

Check the file before going further:

```sh
sqlite3 /tmp/pos-20261130-020000.db 'PRAGMA quick_check;'                  # must print: ok
sqlite3 /tmp/pos-20261130-020000.db 'SELECT MAX(created_at) FROM transactions;'   # last sale, UTC
```

## 2. Get the uploads

```sh
# on the other server
sudo rsync -a --delete user@PROD_HOST:PROD_STACK/uploads/ /tmp/pos-uploads/
```

If you're using the standby pull folder, it's already in `/srv/pos-snapshots/uploads/`.
If production is unreachable and you have no copy, skip this step. The data still
restores, but older photos and attachments will be missing.

## 3. Stop the other server's POS

Portainer → Stacks → the POS stack on the other server → **Stop**. Everything below
changes files the app has open, so it must be stopped. Check with `docker ps` that the
app container is gone.

## 4. Swap the database in

```sh
cd NEW_STACK
STAMP=$(date +%Y%m%d-%H%M%S)

# Keep what is there now, so it can be put back (step 8)
sudo mkdir -p data/pre-load-$STAMP
sudo cp -a data/pos.db* data/pre-load-$STAMP/ 2>/dev/null || true

# The old -wal/-shm belong to the old database and must not be applied to the new one
sudo rm -f data/pos.db-wal data/pos.db-shm
sudo cp /tmp/pos-20261130-020000.db data/pos.db

# Uploads (skip if you have none)
sudo rsync -a --delete /tmp/pos-uploads/ uploads/
```

You don't need to fix ownership. The container's entrypoint gives `data/` and `uploads/`
to its `app` user on every start.

## 5. Before starting: standby or failover?

The restored database carries **production's settings**, so the moment the app starts it
runs production's background jobs: WooCommerce sync, rental reminder emails, backup copies
to the shared folder. It also uses production's Cloudinary account and SMTP login. Decide
which job this is **before** step 6.

### 5a. Standby / test copy: switch those off first

This turns off WooCommerce sync, email, rental reminders, the backup copy to the share and
Cloudinary. Save it as `standby-cleanup.sql`:

```sql
UPDATE settings SET value = '' WHERE key IN (
  'woo_url', 'woo_consumer_key', 'woo_consumer_secret',
  'email_smtp_host', 'email_smtp_user', 'email_smtp_pass',
  'backup_copy_dir', 'payables_refund_email',
  'cloudinary_cloud_name', 'cloudinary_api_key', 'cloudinary_api_secret');
UPDATE settings SET value = '0' WHERE key IN ('woo_sync_interval', 'rental_reminders_enabled');
```

```sh
sudo sqlite3 NEW_STACK/data/pos.db < standby-cleanup.sql
sudo sqlite3 NEW_STACK/data/pos.db "SELECT key, value FROM settings WHERE key IN ('woo_url','woo_sync_interval','email_smtp_host','backup_copy_dir','rental_reminders_enabled');"
# every value should be empty or 0 (a missing row is fine: it means off)
```

Clearing Cloudinary doesn't break images. Product photos already on Cloudinary keep their
full links and still show, and new uploads on the standby are saved on its own disk
instead of in production's account.

Also check:

- The stack's environment on the other server: leave `FLEETHUB_URL` blank unless it points
  at a test FleetHub. Leave `POS_BACKUP_COPY_DIR` unset, or set it to a different folder
  from production's share.
- RetailPOS Books, the website and FleetHub must **not** point at this server. The API keys
  in the restored database are production's, so anything holding them could post to the
  standby by mistake.
- Safest of all: block outbound internet from the standby's app container. Then nothing
  leaks even if a setting is missed.

### 5b. Failover: the other server becomes production

Leave the settings as they are, because the new live POS needs them. But first make sure
the **old production server can't come back on by itself**. In Portainer on the old
server, **Stop** the stack. If you can't reach it, power off the VM, or at least take it
off the network. Two live copies would split sales between two databases, and both would
sync WooCommerce and send emails.

Copy production's stack environment variables to this stack (Portainer → Stacks → the
stack → Environment variables): `CONSIGNMENT_ENABLED`, `FLEETHUB_URL`/`FLEETHUB_API_KEY`
and `POS_BACKUP_COPY_DIR`. For `POS_BACKUP_COPY_DIR`, also mount the SMB share on this
host as described in the manual (Settings → Database Backups → Copying backups to a
shared SMB folder).

## 6. Start it

Portainer → the stack → **Start**. A redeploy isn't needed unless you changed environment
variables in 5b, in which case use **Update the stack**. Watch the log in Portainer →
Containers → the app → Logs until you see `POS System running at http://localhost:3001`.

## 7. Check it

- **Sign in with a production username and password.** The restored database has
  production's employees, so the other server's old logins are gone.
- The latest sale under Transactions matches the backup's time (shown on the store clock).
- A product photo and a work-order or PO attachment open.
- Settings → Database Backups lists production's backup history, but those files stay on
  the old server. For a failover, click
  **Back up now** so the new server has its own first backup.

For a **failover**, also repoint everything that talked to the old server:

- The reverse proxy or DNS name the tills use, so the tills reach the new server. Tills
  sign in again either way.
- **RetailPOS Books**: change its POS server address. The POS API key is in the restored
  database, so the same key keeps working. Then run a full sync. Books may already hold
  sales made after the backup; those have to be re-entered in the POS (or voided in Books).
- **The website** (ecommerce-site): its POS URL setting. Same API keys.
- **FleetHub**: its POS connection, if it calls the POS.
- Re-enter in the POS anything done after the backup was taken: sales, payments,
  receipts and transfers.

## 8. Undo

The old database is in `NEW_STACK/data/pre-load-<stamp>/`. To put it back, stop the
stack and then run:

```sh
cd NEW_STACK
sudo rm -f data/pos.db data/pos.db-wal data/pos.db-shm
sudo cp -a data/pre-load-<stamp>/pos.db* data/
```

Then start the stack again.

## Alternative: restore from inside the app

The other server's own **Settings → Database Backups → Restore** can also load the file.
Copy the backup into `NEW_STACK/data/backups/` (the name must stay `pos-YYYYMMDD-HHMMSS.db`).
It then appears in the list as a found file. Click **Restore**, type `RESTORE`, and enter
your password on the other server. The app checks the file, backs up what's there as
**Before restore**, and restarts itself.

It's easier, but the app comes straight back up with production's settings, so its
background jobs start before you can run step 5a. Use it only for a **failover**, or on a
standby whose container has no outbound internet. Copy `uploads/` across separately
either way.
