# Investigation and cutover plan — two production backends, one database

**Reader:** the operator, and Jonas/Anton/Owen acting for them. Preconditions: the Vercel dashboard (team `qognitionagencys-projects`),
the Render dashboard, and whoever controls DNS for `immistack.com`.
**Measured:** 2026-12-17, 06:37 to 06:45 IST, by Jonas, with unauthenticated `curl` GETs, `dig`, `vercel ls/inspect/env ls` (names only,
values are hidden by Vercel and were not read), `gh run list`, and the source in `meru-core`. **Nothing was changed.** Anything I could not
read is marked `[UNVERIFIED: ...]` or `[NEEDS DATA: ...]`.
**Why it matters:** workspace `CLAUDE.md` says the Vercel hosts return 402 and are historical. Today they do not. Two backends are
reachable on the internet and the evidence says they share one database.

## 1. What was measured

| Question | Vercel backend `meru-core.vercel.app` | Render production `meru-core-api.onrender.com` | Render dev `meru-core-api-dev.onrender.com` |
|---|---|---|---|
| `GET /api/v1/health` | **200**, `database: up`, capabilities **4 live / 10 unconfigured** | 200, `database: up`, **3 live / 11 unconfigured** | 200 (1 live / 13 unconfigured, measured earlier today) |
| `GET /api-json` paths / operations | **289 / 344** | **291 / 346** | **291 / 346** |
| `GET /api/v1/health/ready` (in source at `health.controller.ts:81`) | **404** `MER-RES-0001` (route does not exist) | 200 `ready` | 200 `ready` |
| `GET /tenants/resolve?host=demo.meru.com` | **200**, tenant `demo` "Demo Firm", `matchedBy: subdomain` | 404 | 404 |
| Last deploy | Production deploys 91 days old (2026-09-17); `vercel ls meru-core` shows only three, all `Ready` | `main`/`staging` at `1630214` (2026-11-17) | same |
| `server` header | `Vercel` (`x-vercel-id: bom1::sin1`) | `cloudflare` / `x-render-origin-server: Render` | same |
| Env var names set (Vercel `env ls production`) | 29 names incl. `DATABASE_URL`, `DATABASE_APP_URL`, `JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY`, `CRON_SECRET`, `BASE_DOMAIN`, `SKIP_CONFIG_PACK_LOADER` | n/a | n/a |
| Age of those variables | `DATABASE_URL`, `DATABASE_APP_URL` **98 days** (about 2026-09-10); `JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY`, `BASE_DOMAIN` **144 days**; `RESEND_API_KEY` 97 days | secrets minted fresh on 2026-11-17 (`CLAUDE.md` top block) | same |

**What these show.**
1. The Vercel backend is **alive, on older code**: 2 paths fewer, no `/health/ready`, its last deploy predates the whole Render move. It is not
   a stale 402 page.
2. It has **its own configuration**: a different capability count, `BASE_DOMAIN=meru.com` (the `demo` host resolves there and nowhere on Render),
   and different secrets (older `JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY`).
3. **Which database it uses is not directly readable** (Vercel hides the value). Circumstantial evidence says it is the same one as Render production:
   `DATABASE_URL` and `DATABASE_APP_URL` were set on Vercel about 2026-09-10, the day `CLAUDE.md` records the control plane moving to Neon
   endpoint `ep-small-darkness-aeyx0p5j`, and `docs/runbooks/environments.md` records that Render production uses that same endpoint. Its
   `/health` reports `database: up`. `[UNVERIFIED: that the Vercel DATABASE_URL still names ep-small-darkness-aeyx0p5j. Check: Vercel dashboard, project meru-core, Settings, Environment Variables, reveal DATABASE_URL, read the host only, compare with Render meru-secrets. Do not paste the value anywhere.]`
4. **The ImmiStack app on Vercel calls the Vercel API.** `https://app.immistack.com/login` returns 200 from Vercel (`x-matched-path: /login`); the only API URL in its
   compiled JavaScript bundle is `https://meru-core.vercel.app/api/v1`. The Render ImmiStack (`immistack.onrender.com`) calls `meru-core-api.onrender.com`; Render dev calls the dev API;
   `meru-dashboard.vercel.app` calls the Vercel API, `meru-dashboard.onrender.com` calls the Render production API.
   So **anyone who signs in at `app.immistack.com` is a customer of the Vercel backend, not the Render one.**
5. **DNS.** `app.immistack.com` is a CNAME to `f2382bab3a02bb8f.vercel-dns-017.com.` (A 64.29.17.65, 216.198.79.65). `www.immistack.com` is a CNAME to
   `immistack.com.` which resolves to 216.198.79.1 (Vercel). The `immistack.com` name servers are `aurora.dns-parking.com` and `nebula.dns-parking.com`
   `[NEEDS DATA: who owns that DNS account; the plan lists Hostinger, immistack.com expires 2027-05-19]`.
6. **Scheduler.** `.github/workflows/cron.yml` last ran 2026-11-16 (failed in 5 to 7 seconds, `CRON_SECRET` not set as a repo secret) and GitHub set it to
   `disabled_inactivity`. The repo has no Actions variables. `vercel.json` still declares two daily crons for the Vercel deployment; `[UNVERIFIED: whether they fire. Check Vercel, project meru-core, Settings, Cron Jobs, and the Logs tab for requests to /api/v1/jobs/tick.]`
7. CORS on the Render API already accepts `https://app.immistack.com` (built in `src/common/cors-origins.ts`; tested with an `Origin` header), so repointing that host needs no API change.

## 2. The risk of two backends writing one production database

Rated by what would hurt first.

| Risk | Mechanism | Evidence |
|---|---|---|
| **Customers are on the less safe build.** Every fix since 2026-09-17 (Wave 0 and 1) is absent from the backend that `app.immistack.com` uses. | Different code, same data. | 289 vs 291 paths; no `/health/ready`; deploy age. `[UNVERIFIED: the exact diff in behaviour; I did not diff commits]` |
| **Encrypted data split by key.** A document or stored credential encrypted by one backend cannot be read by the other. | `DOCUMENT_ENCRYPTION_KEY` and `CREDENTIALS_ENCRYPTION_KEY` differ between the two (ages above; Render secrets were minted fresh). Migration `1757400000000` erased the stored key material and is one-way. | `render-deploy.md` section 1 and 10. This is also open decision 1 in the plan (task 1.8). |
| **Sessions do not cross.** A token signed by one `JWT_SECRET` is refused by the other. | Different secrets. Moving `app.immistack.com` will sign everyone out. | secret ages. |
| **Jobs run from the wrong code, or not at all.** Any Vercel cron that still fires runs the old job code against the live database, while the Render side runs none (free plan). | `vercel.json` crons; no Render crons. | `cron.yml` history, section 1 item 6. |
| **Schema skew.** Old code against a schema with 52 migrations. It answers `/health` (a `SELECT 1`), which proves nothing about table-level queries. | 52 applied in production; Vercel build is older. | `[UNVERIFIED: that every route the Vercel backend serves still works against the current schema]` |
| **Nobody can say where a request went.** Audit entries, sessions, `auth_attempts` rows and emailed links come from whichever host handled the request. The lockout counters are shared (database); the per-IP rate limit is not (in memory per instance). | Shared DB, separate processes. | `auth-attempt-limiter.service.ts`, `main.ts`. `[UNVERIFIED: whether concurrent writers to the hash-chained audit log can fork the chain]` |
| **A restore or migration done "to production" fixes one and breaks the other.** | A migration that old code cannot run against, or a rollback that new code cannot. | process. |

None of this is proven to have caused damage. It is the state that makes the next incident unexplainable, and real client data must not be loaded into it.

## 3. Recommended cutover (do not perform without the confirmation below)

**Recommendation: Render is production. Retire the Vercel backend and repoint `app.immistack.com` and the dashboard host.** Reasons: it is the newer code, it is what the
runbooks, the migrations and the secrets minted on 2026-11-17 describe, the plan's Stage 0 is built on it, and keeping both is the risk table above.

**Confirmation required before any step that writes.** Name the environment (production), what changes (below), the rollback (section 4). Approval for one step is not approval for the next.

Before starting:
1. **Is any real person using `app.immistack.com` today?** Production holds 4 tenants and 7 users (`CLAUDE.md` 2026-11-17). `[NEEDS DATA: are any of them real customers]`. If yes, tell them: they will be signed out.
2. Read the Vercel `DATABASE_URL` host (section 1 item 3). If it names a **different** database from Render production, **stop**: that changes everything and needs Kyle and Anton before anything moves.
3. Take and verify a fresh backup ([`backup-and-restore.md`](backup-and-restore.md)).
4. Decide the encryption-key question (plan decision 1). If documents exist that were encrypted by the Vercel key, they are unreadable on Render; count them first (`render-deploy.md` section 1, the SELECT queries).
5. Lower the DNS TTL of `app.immistack.com` to 300 seconds at least one old-TTL period before the change. `[NEEDS DATA: current TTL and DNS account owner]`.

Steps (each one writes to a shared environment):
1. **Render dashboard:** service `immistack` (production) -> Settings -> Custom Domains -> add `app.immistack.com`. Render shows the DNS target to use. Do the same for the dashboard host only when it has its own hostname (`app.meru.com` is not owned; skip).
2. **DNS provider:** change the `app` CNAME from `f2382bab3a02bb8f.vercel-dns-017.com.` to the Render target. **Record the old value first** (it is written above).
3. **Wait for Render to issue the certificate** (dashboard shows Verified). Until then browsers will warn.
4. **Verify, do not assume:** `dig +short app.immistack.com CNAME` shows the Render target; `curl -sSI https://app.immistack.com/login` shows `server: cloudflare` and no `x-vercel-id`; the page's JS bundle names only `meru-core-api.onrender.com`; sign in with a test user; `GET https://meru-core-api.onrender.com/api/v1/health/ready` returns `ready`.
5. **Stop the Vercel backend from running against the database.** In the Vercel dashboard pause the `meru-core` production deployment or disable its cron jobs `[UNVERIFIED: the exact Vercel setting name; confirm in the dashboard]`. Do **not** delete the project or its environment variables: Vercel will not show the secret values again, so deleting them is irreversible.
6. Watch for 24 hours: Render logs for 5xx, `GET /jobs/status` once the scheduler exists, the monitor in [`incident-and-on-call.md`](incident-and-on-call.md).
7. After a week with no traffic on the Vercel API (Vercel project analytics), plan its removal as a separate decision.

**Update in the same change:** workspace `CLAUDE.md` section 4 table and top block, `meru-core/CLAUDE.md` top block (currently says "being settled"), `render-deploy.md` header and section 10, and `environments.md` section 4 (all currently say Vercel is 402/dead).

## 4. Rollback

| Situation | Action |
|---|---|
| Sign-in or the app fails on Render after the DNS change | Set the `app` CNAME back to `f2382bab3a02bb8f.vercel-dns-017.com.` (TTL is already short); un-pause the Vercel deployment. Users signed in on Render are signed out again (different secrets). |
| Rollback after Render has written data | Data stays (one database). Documents written with the Render key are unreadable by the Vercel backend. Do not roll back across that boundary without Anton. |
| Anything involving a migration | Not part of this cutover. If one is needed, `render-deploy.md` section 10 (`1757400000000` has an empty `down()`). |

What cannot be rolled back: signing users out, and any key decision from step 4 of "Before starting".

## 5. Operator actions this needs (human with dashboard access)

Reveal-and-compare the Vercel `DATABASE_URL` host; confirm the Vercel cron state; confirm whether any real user is on `app.immistack.com`; DNS access for `immistack.com`; the Render custom domain and the pause step; the
encryption-key decision. Also: `CLAUDE.md` says "both Vercel hosts historical"; correct it once this is settled, not before.
