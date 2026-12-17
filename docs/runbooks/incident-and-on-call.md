# Runbook — incident response and on-call

**Reader:** whoever is woken because the platform may be down, who did not build it. **Preconditions:** a browser signed in to the Render dashboard; a terminal with `curl`; for the later steps the Neon account (unknown, see
`backup-and-restore.md`) and a `platform_admin` login.
**State on 2026-12-17, stated plainly:** **no monitor, no error tracking and no alert exists** (`first-customer-readiness.md` row 24). **Who is paged is `[NEEDS DATA: a named person and a channel]`.**
This file is the design and the response; until the monitor in section 1 is created and a person is named, "on call" means the operator noticing, which is not a control.
Hosts: production API `https://meru-core-api.onrender.com`, dev `https://meru-core-api-dev.onrender.com`. A second, older backend `https://meru-core.vercel.app` still answers 200
and serves `app.immistack.com` (see [`vercel-vs-render-production.md`](vercel-vs-render-production.md)): **first work out which backend the affected user is on.**

## 1. The monitor to create (an operator action; nothing here exists yet)

| Setting | Value |
|---|---|
| URL | `GET https://meru-core-api.onrender.com/api/v1/health/ready` |
| Healthy | HTTP **200** and body contains `"database":"up"`. The route answers **503** when the database is unreachable (`src/health/health.controller.ts:81-95`), unlike `/health`, which answers 200 with the database down and so **must not** be the monitor target. |
| Interval / threshold | every 1 minute; page after **2 consecutive failures**; request timeout **at least 90 seconds** (a sleeping free-plan service takes about a minute to wake: a shorter timeout pages for nothing) |
| Second check | the same for `https://immistack.onrender.com/login` (HTTP 200) and `https://meru-dashboard.onrender.com/login` (HTTP 200) |
| Also watch `app.immistack.com` and `meru-core.vercel.app` | until the Vercel backend is retired, because customers may be on it: `https://app.immistack.com/login` 200, `https://meru-core.vercel.app/api/v1/health` body has `"database":"up"` |
| Who receives it | `[NEEDS DATA: a named person, a phone-capable channel, a backup person]` |
| Tool | `[NEEDS DATA: which monitor; any HTTP monitor that checks status and body works]` |

**Cost warning:** a monitor calling a free-plan service every minute keeps it awake (about 744 of the 750 shared free hours a month, so two awake free services exhaust the allowance and Render suspends them all).
The monitor is only compatible with a **paid production plan**; until then use a 5 to 10 minute interval on dev and accept that production sleeps. `[NEEDS DATA: the operator's plan choice]`

Alerts a human should wake for (symptoms users feel, not causes) once there is somewhere to send them:
1. `/health/ready` not 200 with `"database":"up"` for 2 consecutive checks.
2. A scheduled sign-in as a dedicated monitor account fails `[NEEDS DATA: such an account]`.
3. No successful `scope=fast` tick in 15 minutes once Render crons exist (`GET /jobs/status`, platform-admin token).
Everything else (queue depth, sanctions list age, unsent notifications older than 15 minutes) is a dashboard or a ticket, not a page.

## 2. First ten minutes (any alert, any reporter)

Run these in order and write the outputs in the incident note (section 5).

```bash
API=https://meru-core-api.onrender.com/api/v1
curl -sS --max-time 150 -o /dev/null -w 'ready HTTP %{http_code} in %{time_total}s\n' $API/health/ready
curl -sS --max-time 150 $API/health | head -c 500; echo
curl -sS --max-time 90 -o /dev/null -w 'old backend HTTP %{http_code}\n' https://meru-core.vercel.app/api/v1/health
```
| Output | Meaning | Next |
|---|---|---|
| `ready HTTP 200` and `"database":"up"` | The API and its database are fine. The fault is elsewhere (a frontend, mail, a customer's browser, or a different backend). | Section 3, rows "frontend" and "mail". |
| `ready HTTP 200` but only after 40 to 90 seconds | The free-plan service was asleep (normal, about 68 seconds measured). Not an outage; it is the plan. | Tell the reporter; if customers are affected the plan must change. |
| `ready HTTP 503` | The API is up and the **database is unreachable**. | Section 3, row "database". |
| curl times out at 150 s, or HTTP 502/503 from Render's edge | The service is down or crash-looping. | Section 3, row "API down". |
| `/health` says `"status":"degraded"` | A dependency is down; the 200 is misleading. | Read the body, section 3. |
| The user is on `app.immistack.com` and the Render API is healthy | They are on the **Vercel** backend. | Repeat the third command; its body must contain `"database":"up"`. Escalate to Jonas: this is the two-backend problem. |

## 3. Triage table

| Situation | Do this | Escalate |
|---|---|---|
| **API down** (timeout, 502/503) | Render dashboard -> `meru-core-api` -> **Logs**. Look for the last lines before the stop. Boot refusal names the variable (`JWT_SECRET`, `DOCUMENT_ENCRYPTION_KEY`, `CREDENTIALS_ENCRYPTION_KEY` missing or short; `-pooler` host; `BYPASSRLS` role). A bad deploy: Deploys -> a recent good deploy -> **Rollback** (`render-deploy.md` section 10). Then re-run section 2. | Jonas (platform). If the cause is a migration, stop and do not revert without reading its `down()`: `1757400000000` has an empty one. |
| **Database unreachable** (`ready` 503) | Check Neon's status page and the Neon console of the owning account `[NEEDS DATA: which account]`. Check that `DATABASE_APP_URL` was not changed recently (`secrets-rotation.md`). Do **not** restore anything over production. | Jonas. If data loss is suspected, Anton and the operator; restore only per `backup-and-restore.md` section 4. |
| **Suspected cross-firm data exposure** (one firm sees another's data) | Treat as the highest severity (the north-star metric is zero isolation incidents). Preserve evidence: the request ids (`meta.requestId` in responses) and times. If you can, **suspend the production services in the Render dashboard** (Suspend) so nothing more is read, and tell the operator. Do not fix in place and do not delete anything. | Anton immediately, then the operator. Notification duties go to counsel. |
| **Sign-in fails for everyone** | Is `ready` 200? If yes, a `JWT_SECRET` change or a restart signed users out; ask them to sign in again. A lockout: `POST /platform/users/:id/unlock` (platform admin). The shared-proxy limiter issue in [`trust-proxy-hops.md`](trust-proxy-hops.md) can lock out many users from one address. | Anton for lockouts at scale. |
| **Mail not arriving** | [`email-delivery.md`](email-delivery.md). Today only the Resend account owner can receive mail (no verified domain). | Jonas. |
| **Frontend 5xx or blank, API healthy** | Render dashboard -> the frontend service -> Logs; a `NEXT_PUBLIC_*` mistake needs a **rebuild**, not a restart. | Mira (frontend), Jonas. |
| **Jobs not running** (reminders, notifications, sanctions list stale) | Expected while on the free plan: no cron runs. Once paid: Render dashboard -> `meru-core-tick-fast` -> Events; `GET /api/v1/jobs/status` with a platform-admin token shows `lastError` per job. A manual one-off tick: the "Scheduled jobs" GitHub workflow (`render-deploy.md` section 9b). | Jonas. |
| **Everything must stop** | Render dashboard: Suspend all production services (five per `environments.md`). Reversible with Resume. | Operator decides. |

## 4. Severity and who to tell

| Severity | Definition | Tell within |
|---|---|---|
| 1 | Cross-firm data exposure, data loss, or production fully down while a customer relies on it | Operator now; Anton for exposure; counsel via the operator |
| 2 | One capability down for customers (sign-in, upload, mail), or degraded | Operator within 30 minutes |
| 3 | Internal only, or a dev-environment fault | Next working day |

Customer communication is written by the operator. `[NEEDS DATA: a status page or contact list, support hours, and an out-of-hours phone number]`.
Today there are no signed customers and no agreed uptime figure (nothing is measured), so no service level is promised in this file.

## 5. During and after

During: keep a running note (time, what you saw, what you changed, who you told). One change at a time; say each one out loud in the note. Never run a migration, restore, or `provision-rls-role.js` during an incident without the owner of that area.
After (within two working days, for severity 1 and 2): what happened, since when, for whom, how it was detected, what fixed it, what would have detected it sooner. Update the runbook that was missing or wrong **in the same change**. Findings go to Owen (code) and Anton (security).

**Escalation:** platform, Render, Neon, deploys: Jonas (`platform`). Isolation, auth, keys, exposure: Anton (`secops`). Code changes: Luke, gated by Owen (`quality`). Customer, money and legal: the operator. `[NEEDS DATA: names, phone numbers, and who covers when the operator is unreachable]`
