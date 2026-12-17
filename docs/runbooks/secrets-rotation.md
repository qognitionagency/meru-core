# Runbook — rotate secrets (names only; no values anywhere in this file)

**Reader:** the operator or Jonas, who needs to rotate a credential because it leaked, a person left, or a schedule says so. **Preconditions:** Render dashboard (env group `meru-secrets`, one per
environment), GitHub admin on `qognitionagency/meru-core`, and the vendor consoles named below. **No secret value is written in this file, and none may be pasted into a chat, ticket, CI log or doc.** Generate a new value
on your own machine (`openssl rand -base64 48`) and enter it straight into the dashboard.
**Written:** 2026-12-17 from `render-deploy.md` sections 1 and 3, `configuration.ts`, and `CLAUDE.md`. `[UNVERIFIED: the current value, age or location of any secret; I could read variable NAMES on Vercel only, not Render]`.

**Two rules before anything.**
1. **Rotating an encryption key is not rotation, it is data loss.** `DOCUMENT_ENCRYPTION_KEY` and `CREDENTIALS_ENCRYPTION_KEY` cannot be changed without making already-encrypted data unreadable; nothing records which key a stored file used.
   Do not touch either without Anton and `render-deploy.md` section 1.
2. **Every environment has its own secrets** (dev and production were minted separately on 2026-11-17). Rotate one environment at a time, dev first, and say which environment you are changing.
   A change to `meru-secrets` does not redeploy on its own: **Manual Deploy -> Restart** the service afterwards (`render-deploy.md` section 10).

## 1. Inventory: what exists, what rotating it does

| Name | Where it lives | If you rotate it | Safe to rotate? |
|---|---|---|---|
| `JWT_SECRET` | Render `meru-secrets` (dev, prod); also an older value on Vercel | Every issued access token is refused; **every user is signed out**. No data loss. | Yes, with notice. Fastest answer to "assume tokens leaked". |
| `CRON_SECRET` | Render `meru-secrets`; GitHub repo secret `CRON_SECRET` (used only by the manual `cron.yml` dispatch) | Callers of `/jobs/*` with the old value get 401. The Render crons read the same group so they follow automatically after restart. Update the GitHub secret by hand. | Yes. |
| `DATABASE_APP_URL` (role `meru_app`, direct endpoint, never `-pooler`) | Render `meru-secrets` | The API loses its database login until the new value is set. **Changing the role's password in Neon and updating Render must happen together**: expect a short outage. Never use `scripts/provision-rls-role.js` for this: it runs `ALTER ROLE` and takes a live API down. | Yes, in a planned window. |
| `DATABASE_URL` (owner role, `BYPASSRLS`) | Your own machine's `meru-core/.env`; only in Render if the migration route is used | Migrations from your machine stop until you update `.env`. Does not affect the running API if it is not in the group. | Yes. Rotate after anyone who held it leaves. |
| `IMMISTACK_DB_URL`, `IMMISTACK_DB_APP_URL`, `GOVX_DB_URL`, `GOVX_DB_APP_URL` | Render group / Vercel | Fallback-only today (the vertical split has no callers); `GOVX_DB_URL` names the **old** Neon project. | Check the target before touching. |
| `DOCUMENT_ENCRYPTION_KEY` | Render `meru-secrets` | **Existing encrypted documents become unreadable.** | **No**, see rule 1. |
| `CREDENTIALS_ENCRYPTION_KEY` (32+ characters, boot refuses shorter) | Render `meru-secrets` | Every stored connector credential fails to decrypt; tenants must re-enter them. | **No** without a re-entry plan. |
| `RESEND_API_KEY`, `RESEND_FROM` | Render `meru-secrets` | Mail stops until the new key is live. Create the new key in Resend, set it, restart, send a test, **then** revoke the old one. | Yes. See `email-delivery.md`. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (plus `AWS_S3_BUCKET`, `AWS_S3_ENDPOINT`, `AWS_REGION`, not secret) | Render `meru-secrets` | Uploads and downloads fail until updated. Create a second key pair in the storage provider, swap, restart, test a round trip, then delete the old pair. | Yes. |
| `OPENAI_API_KEY` | Render `meru-secrets` (unset today) | AI answers "not connected" until set. | n/a |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Render `meru-secrets` (unset today) | Billing endpoints answer 503. | n/a |
| Render account, GitHub account, Neon account, Resend account, Vercel account, DNS account for `immistack.com`, Hostinger | Vendor consoles | Not an env var. Each needs a named owner and two-factor sign-in. `[NEEDS DATA: who owns each, and which have 2FA]` | Review quarterly. |
| Application passwords: `platform@demo.com`, the three `sweep` accounts (one is `platform_admin`) | Production and dev databases; **the old sweep passwords are in git history (commit `f481743` in `meru-core-fe`)** | These are people-style credentials, not env vars. They have **not been confirmed rotated** (plan task 0.3). | **Yes, and urgently:** a `platform_admin` password in history is an open door until changed. `[NEEDS DATA: whether rotated]` |
| Private copies of environment files: `meru-core/.env.render-dev`, `.env.render-prod` (git-ignored), `.env.backup-preneon` (mode 644, an older copy) | This laptop | Not rotated by themselves; they are copies. Delete `.env.backup-preneon` once nothing needs it. | Tidy up. |

## 2. Procedure for a Render env-group secret (JWT_SECRET, CRON_SECRET, RESEND_API_KEY, AWS keys)

**This writes to the named environment. Production needs the operator's explicit confirmation; name the environment, the variable, and the rollback.**
1. Generate the new value locally; do not display it in a shared terminal.
2. Render dashboard -> Env Groups -> `meru-secrets` (dev or production) -> edit the variable -> Save. Keep the **old value** only where you need a rollback, in a password manager, not in a file.
3. Dashboard -> service (`meru-core-api` or `meru-core-api-dev`) -> Manual Deploy -> **Restart**. Wait for `GET <host>/api/v1/health/ready` to return `{"status":"ready","database":"up"}` (a sleeping free service takes about a minute).
4. Prove the new value works:
   - `JWT_SECRET`: sign in on the dashboard; a token issued before step 3 must now be refused (401).
   - `CRON_SECRET`: `curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $NEW" "<host>/api/v1/jobs/tick?scope=fast"` returns **200**, and the same call with the old value returns **401**. This is a write (it runs whatever jobs are due; it is idempotent) and on a sleeping free service takes about a minute. `GET /jobs/status` is not a test of this secret: it needs a platform-admin token.
   - mail: the test in `email-delivery.md`. Storage: upload and download a small file, compare checksums.
5. Revoke the old value at the vendor (Resend, AWS) only after step 4 passes.

| Result | Action |
|---|---|
| API does not come back (`ready` never appears, boot error in the Render log) | Put the old value back, restart. Boot refuses if `JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY` or `CREDENTIALS_ENCRYPTION_KEY` are missing or short; check the log for the variable named. |
| Everyone is signed out | Expected for `JWT_SECRET`. |
| 401 from crons after a `CRON_SECRET` change | The cron service was not redeployed; restart it too. |

## 3. After a suspected leak

1. Rotate the leaked secret now (section 2), in the environment it was used in; if unsure which, treat both.
2. If it was a database URL: rotate in Neon first, update Render in the same minute, restart.
3. If it was `JWT_SECRET`: rotating signs everyone out, which is the point. Also review recent sessions and the audit log for the period (session and audit routes, platform admin).
4. Write down what leaked, where, when, who knows; tell Anton. If customer data may have been exposed, the operator decides on notification with counsel (open item, plan Track L).
5. Git history: a secret committed to a repo stays in history. Rotate it; rewriting history is a separate decision (Owen and Anton).

## 4. Schedule

`[NEEDS DATA: the operator's policy.]` Suggested until one exists: JWT and cron secrets every 6 months and on any departure; vendor API keys on departure; database owner URL on departure; accounts reviewed quarterly.

**Escalation:** Render, Neon, deploys: Jonas (`platform`). Keys, leaks, anything touching encryption: Anton (`secops`). Notification and customer decisions: the operator. `[NEEDS DATA: out-of-hours contact]`
