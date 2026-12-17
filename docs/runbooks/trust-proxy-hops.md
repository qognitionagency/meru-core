# Runbook — how many proxies sit in front of the Render API (`TRUST_PROXY_HOPS`)

**Reader:** Jonas or an engineer acting for the operator, with the Render dashboard, read access to the **dev** database, and a login on the **dev** API.
Plan task 0.7. **Measured:** 2026-12-17 with unauthenticated `curl` against `meru-core-api-dev.onrender.com`; the exact count could **not** be
established without credentials, so section 3 is the authenticated procedure.

## 1. What the code does

- `src/main.ts:35-38` sets Express `trust proxy` to `TRUST_PROXY_HOPS` (integer 1 to 3, default **1**, refused at boot outside that range,
  `src/config/configuration.ts:42`). `render.yaml` does not set it, so Render runs the default 1 `[UNVERIFIED: the value in the Render env group meru-secrets]`.
- `req.ip` then feeds three things: the global rate limiter key (`main.ts:143`), the sign-in attempt limiter (`attemptSource(req.ip)` in
  `local.strategy.ts:63`, stored in `auth_attempts.source`), and the `ipWhitelist` policy (`policy.guard.ts:65`).
- **No unauthenticated endpoint echoes the caller's address.** The only places `req.ip` is returned or stored are authenticated or server-side: the
  error log line (`http-exception.filter.ts:233`, server log only), session rows, `auth_attempts`, and the `PolicyGuard` refusal message (which needs an `ipWhitelist` policy).
  So the hop count cannot be read directly from outside.

## 2. What could be measured without credentials, and what it shows

Method: on dev `/api/v1/health`, read the `ratelimit-remaining` header, which reports the caller's rate-limit bucket (limit 100 per 60 s). Eleven requests, in order:

| Request | `ratelimit-remaining` |
|---|---|
| 3 plain requests | 99, 98, 97 |
| `X-Forwarded-For: 9.9.9.9`, then `8.8.8.8` twice, then `7.7.7.7, 6.6.6.6` | 96, 95, 94, 93 |
| 1 plain request | 92 |
| 2 requests forced over IPv6 (`curl -6`), 1 forced over IPv4 (`curl -4`) | 91, 90, 89 |

Findings:
1. **A caller-supplied `X-Forwarded-For` does not choose the bucket.** Good: the trusted position is not client-controlled, so the count is not too high.
2. **The IPv4 and IPv6 requests from this one machine, which are different client addresses, shared one bucket.** So the key is not the caller's address. It is an
   address belonging to the infrastructure in front of the API. With the default of 1, Express takes the address the last proxy saw, which is that proxy's upstream (here a Cloudflare edge,
   response headers show `server: cloudflare` and a `cf-ray`, then Render's own origin proxy). **At least two hops sit in front of the API; the setting is probably too low.**
   `[UNVERIFIED: the exact number. Two is the likely value (Cloudflare, then Render's load balancer) but a request through that chain was never seen from inside the app.]`
3. **What that means if true:** every caller arriving through the same Cloudflare edge shares one rate-limit bucket (100 per minute for everybody), and the sign-in limiter counts failed
   attempts against that shared address, so one attacker's wrong passwords count against everyone else's source and can lock them out. Anton to confirm; this is a security-relevant finding, not a tidy-up.
4. **Separate finding, from reading the code:** `src/iam/session-context.util.ts:54-59` stores the **first** `X-Forwarded-For` entry as the session IP, ignoring `trust proxy`.
   A client can write any value there. Session device lists and any audit use of that IP are forgeable. Owner: Luke, gate: Anton.

## 3. Authenticated procedure (dev only; every step writes only to dev)

Preconditions: you know your own public IP (from your network provider's page, not from a script that sends it to a third party). A dev account you own whose email exists in the dev
database (`auth_attempts` is written **only for an email that exists**, `local.strategy.ts:70-73`). `psql` and the dev **owner** URL: print the host first and stop unless it reads
`ep-calm-dew-bd0oeiv2` (see `environments.md`).

**Read first, this writes:** each wrong-password attempt counts toward a lockout of that account from that source. Use **one** attempt per round, and an account you can unlock.

Round A, current setting (expect 1):
```bash
API=https://meru-core-api-dev.onrender.com/api/v1
curl -sS --max-time 150 -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d '{"email":"<your dev account email>","password":"deliberately-wrong"}' -o /dev/null -w '%{http_code}\n'   # expect 401
psql "$DEV_OWNER_URL" -c 'SELECT source, kind, outcome, "createdAt" FROM auth_attempts ORDER BY "createdAt" DESC LIMIT 3;'
```
| What `source` shows | Meaning | Action |
|---|---|---|
| Your own public IP (IPv6 shown as a `/64`) | Hops is already right | Go to round C to prove it is not too high, then set the same value on production. |
| An address in Cloudflare's published ranges (`https://www.cloudflare.com/ips-v4`, `ips-v6`) | Hops too low, as predicted | Round B. |
| Some other infrastructure address | A hop you did not expect | Raise by one and repeat B; the value that returns your own address is the count. |
| No new row | The email does not exist, or the request was refused first | Use a real dev account; check the 401/429 in the output. |

Round B: in the Render dashboard, `meru-core-api-dev` -> Environment -> set `TRUST_PROXY_HOPS=2` -> Save, **Manual Deploy -> Restart** (a changed group value does not redeploy by itself; see `render-deploy.md`
section 10 "Wrong env value"). Wait for `GET $API/health/ready` to return `ready` (first call after a restart can take about a minute). Repeat Round A. Expect `source` = your IP.

Round C, the spoof check (must run at the value you intend to ship):
```bash
curl -sS --max-time 150 -X POST "$API/auth/login" -H 'Content-Type: application/json' -H 'X-Forwarded-For: 203.0.113.9' \
  -d '{"email":"<your dev account email>","password":"deliberately-wrong"}' -o /dev/null -w '%{http_code}\n'
psql "$DEV_OWNER_URL" -c 'SELECT source, "createdAt" FROM auth_attempts ORDER BY "createdAt" DESC LIMIT 1;'
```
`source` must be **your** IP, not `203.0.113.9`. If it is `203.0.113.9`, the value is one too high: lower it by one and repeat A and C. **Pick the smallest value where A returns your own IP and C does not return the forged one.**

Then: set that value on production the same way (production write: name the environment, change `TRUST_PROXY_HOPS`, rollback = unset it and restart, confirmation from the operator),
and re-run the rate-limit check from section 2: an IPv4 and an IPv6 request from one machine should now use **different** buckets.

Unlock the dev account afterwards if it was locked (`POST /platform/users/:id/unlock` in `src/iam/platform.controller.ts:104`, platform admin only, writes an `auth.login.unlocked` audit row).
Record the result and the chain you found in `environments.md` and in plan task 0.7.

## 4. Rollback

Unset `TRUST_PROXY_HOPS` on the service and restart: back to 1. Nothing else changed. The `auth_attempts` rows you wrote are harmless and are pruned by the daily `auth-attempts-prune` job (which does not run on the free plan).

**Escalation:** hop count and Render: Jonas. Lockout and session-IP behaviour: Anton. Code: Luke, gated by Owen.
