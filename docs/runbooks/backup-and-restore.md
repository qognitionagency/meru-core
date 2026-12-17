# Runbook — back up and restore the production database

**Reader:** the operator or Jonas, at any hour, who did not build this. **Preconditions:** a Mac with `/opt/homebrew/opt/postgresql@18/bin/{pg_dump,pg_restore,psql}`, the owner connection
string `DATABASE_URL` for the target in `~/dev/meru/meru-core/.env` (never print it), at least 2 GB free disk (`df -h /`; the plan records about 2.5 GB), and for the Neon steps access to the Neon account that
owns production. **That account is not known** (`environments.md` section 8): `[NEEDS DATA: the Neon account and project that own endpoint ep-small-darkness-aeyx0p5j, its plan, its history window]`.
Until that is answered, **the dump is the only restore path this machine has**, and there is no point-in-time restore.
**State on 2026-12-17:** one production dump from 2026-11-17 18:49 IST (50 migrations, before Wave 0); restored once into a local throwaway Postgres; **never restored into Neon**; no schedule; no off-machine copy.
Source for those facts: `environments.md` section 8 and `first-customer-readiness.md` row 7.

> **The dump holds real personal data and credential hashes.** Mode 600, never in iCloud, never in a chat, ticket or CI log. Encrypt it before it leaves this machine (step 6).
> Every step below that **writes** says so. Production is only ever **read** by section 1; nothing in this file restores over production.

## 1. Take a backup (read-only against production)

```bash
cd ~/dev/meru/_backups && umask 077
set -a; . ~/dev/meru/meru-core/.env; set +a                       # DATABASE_URL into this shell only
echo "$DATABASE_URL" | sed -E 's#^[^@]*@([^/?]*).*#target host: \1#'   # MUST print ep-small-darkness-aeyx0p5j... (production). Anything else: stop.
TS=$(date -u +%Y%m%dT%H%M%SZ)
/opt/homebrew/opt/postgresql@18/bin/pg_dump "$DATABASE_URL" -Fc -f prod-full-$TS.dump && echo "$TS" > LATEST
ls -l prod-full-$TS.dump                                           # expect a few MB, mode -rw-------
/opt/homebrew/opt/postgresql@18/bin/pg_restore -l prod-full-$TS.dump | grep -c 'TABLE DATA'   # expect about 78 (80+ once new tables exist)
```
| Output | Meaning / action |
|---|---|
| `target host` is not the production endpoint | You loaded the wrong `.env`. Stop; do not dump. |
| `pg_dump: error: connection ... failed` | Neon unreachable or the string is wrong. Check `https://meru-core-api.onrender.com/api/v1/health/ready`. If `ready`, the owner string is stale: stop and escalate. |
| File is 0 bytes, or `TABLE DATA` count is far below 78 | The dump failed part way. Delete it, do not touch `LATEST`, retry once, then escalate. |
| `pg_dump` version mismatch error | Server is Postgres 18.x; use the `postgresql@18` binary named above, not the system one. |

After ADR 0028 milestone 2 exists, add `--exclude-table-data='app.context_hmac_keys'` (schema-qualified, or it silently excludes nothing).

## 2. Row-count comparison (the proof that a backup is real)

A dump that has never been opened is a request, not a backup. Record the live counts **at the time of the dump**, restore into a throwaway database (section 3), and compare.

```bash
# production side: READ-ONLY. Use the OWNER url (BYPASSRLS), or the counts are filtered by row-level security and read as zero.
Q='SELECT (SELECT count(*) FROM tenants) tenants, (SELECT count(*) FROM users) users, (SELECT count(*) FROM sessions) sessions,
 (SELECT count(*) FROM audit_logs) audit_logs, (SELECT count(*) FROM watchlist_entries) watchlist_entries,
 (SELECT count(*) FROM universal_entities) universal_entities, (SELECT count(*) FROM document_versions) document_versions,
 (SELECT count(*) FILTER (WHERE "encryptionKey" IS NOT NULL) FROM document_versions) doc_versions_with_key,
 (SELECT count(*) FROM migrations) migrations, (SELECT count(*) FROM config_packs) config_packs;'
/opt/homebrew/opt/postgresql@18/bin/psql "$DATABASE_URL" -X -A -F ' | ' -c "$Q" | tee ~/dev/meru/_backups/counts-prod-$TS.txt
```
Run the same `-c "$Q"` against the restored copy (section 3, step 4) and `diff` the two lines. Table and column names are from the entities; `[UNVERIFIED: that "encryptionKey" still exists on document_versions after migration 1757400000000; if psql says the column does not exist, drop that one term and record why]`.

| Result | Action |
|---|---|
| Every number equal | Backup verified. Write the date, file name, counts file and your name at the bottom of `first-customer-readiness.md` row 7. |
| Production counts are higher by a small number | Rows were written between the count and the dump. Take the counts and the dump within one minute of each other and repeat. |
| Restored counts are lower, or a table is empty | The restore dropped data (often a role missing, section 3). The backup is **not** verified. Fix and repeat. |

## 3. Restore, rehearsal form (writes only to a throwaway local database)

This is the form that has been proved (2026-11-17). Never restore over a live environment.

1. Start a throwaway Postgres 18 on a free port with a data directory under `~/dev/meru/_backups/tmp-restore/` (`initdb`, `pg_ctl -o "-p 55432" start`).
2. Create the roles the dump grants to: `cloud_admin`, `neon_superuser`, `neon_service`, `neondb_owner`, `meru_app`, `neon_auth`. Create database `neondb`.
3. `pg_restore -h 127.0.0.1 -p 55432 -U <superuser> -d neondb --exit-on-error -1 ~/dev/meru/_backups/prod-full-$TS.dump` (one transaction; expect exit 0 and no output).
4. Run the section 2 query against `postgresql://<superuser>@127.0.0.1:55432/neondb`; compare.
5. Stop the instance (`pg_ctl stop`) and **delete `tmp-restore/`**: it contains real data.

| Failure | Action |
|---|---|
| `role "meru_app" does not exist` (or another role) | Step 2 was skipped. Create it and restart from step 1 with an empty directory. |
| Exits non-zero part way | Because of `-1`, nothing was applied. Read the first error, fix, restart clean. |

## 4. Restore into Neon (never tried; do this before you need it, not during an incident)

**This writes to a shared system.** Name the environment, name what changes, get the operator's confirmation each time.
1. In the Neon console of the account that owns production, create a **new branch or a new database**, never the live one.
2. `pg_restore` the dump into it as that branch's owner role. `[UNVERIFIED: that the roles meru_app and neon_auth must exist or the GRANTs fail; create them first if so]`.
3. Run the section 2 comparison against the new branch.
4. Only then, and only with the operator's confirmation, repoint `DATABASE_APP_URL` and `DATABASE_URL` in the Render group `meru-secrets` to the new branch and **Manual Deploy -> Restart** `meru-core-api`. Check `GET /api/v1/health/ready` returns `ready` and the body says `"database":"up"`.
5. Rollback: put the old two values back and restart. Keep the old database untouched until the new one has run clean for a day.

**What a restore of the 2026-11-17 dump would do:** undo migrations `1757400000000` and `1757500000000` and everything written after 18:49 IST that day, and **put the exposed old encryption key material back**. That is Anton's decision, never a reflex (`render-deploy.md` section 10).

## 5. Neon history (only if the plan has it)

`meru-dev` keeps 6 hours of history, so a bad dev change inside six hours can be undone with a branch restore in the Neon console. Whether production has any history is `[NEEDS DATA]` because its project is not visible to the signed-in CLI.

## 6. Get the copy off this laptop (not done)

One file on one machine is not a backup policy. Minimum: encrypt (`age` or `gpg`, key held by two people, **not stored beside the file**) and copy to storage the operator controls in a different account. `[NEEDS DATA: where, who holds the key, and a schedule; weekly until the first customer, daily after real data enters]`. Delete the plaintext `*.dump` once the encrypted copy is verified by decrypting it.

## 7. Real client data

Once real client data is loaded this stops being optional: a verified restore into Neon (section 4) and an encrypted off-machine copy must exist **first** (plan task 0.5). Retention and erasure against the write-once audit log is an open counsel question (plan task 2.21).

**Escalation:** backup, restore, Render, Neon: Jonas (`platform`). Key material and anything that touches encryption keys: Anton (`secops`). Approval to restore into a customer-facing environment: the operator. `[NEEDS DATA: a phone number or channel for out-of-hours]`
