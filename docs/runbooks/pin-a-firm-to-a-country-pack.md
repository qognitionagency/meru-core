# Runbook: pin a firm to a country pack

**Reader:** the operator, signed in as a `platform_admin`, who has to attach one firm to one country's pack (for
example an Australian immigration firm to `au-immigration`), check that it took, or undo it.
**Written:** 2026-12-17 (Jonas), from `src/tenant/controllers/config-pack.controller.ts`,
`src/tenant/services/config-pack.service.ts`, `src/tenant/services/vertical-pack.service.ts` and ADR 0037
(`docs/adr/0037-country-pack-pin-at-provisioning.md`), read at commit `ba5225d`. **Nothing here was run against any
host.** Every expected output below is read from the code, not observed; where I could not tell, it says
`[UNVERIFIED]`.

## Why this exists

No firm was ever pinned. Nothing in the code creates a pin except the call below, and neither firm-creation path takes
a country. A firm with no pin is served the **base** `immigration` pack, which binds no stage, so the payment gate
(ADR 0030), the VAC rule and the Australian workflows apply to **nobody**, and nothing says so. Pinning is what turns
them on for a firm.

**What is and is not built (2026-12-17).** Built and committed: the gate fails closed on an unreadable pin, and logs
a WARNING audit row `payment_gate.not_armed` for a firm with no country pin. **Not built, being built now (ADR 0037):**
a country field at firm creation with the pin written in the same transaction; the read-only preview route; the
dashboard's pinned / none / missing badge; the refusal of writes for an unpinned firm
(`COUNTRY_PACK_ENFORCEMENT`, default `off`). Until those ship, **pinning is this manual call, one firm at a time, and a
new firm is created unpinned.**

## Before you start

1. **Name the environment.** Dev is `https://meru-core-api-dev.onrender.com`, production is
   `https://meru-core-api.onrender.com` (`environments.md` section 1). A pin on production changes what a real firm
   sees and arms money controls for it in one step.
2. **Production only, three conditions. All three, every time.**
   - **The read-only preview has been read** (ADR 0037 D2). The preview route
     (`GET /platform/tenants/:id/country-pack-preview?country=AU`) is **not built yet**. Until it is, the preview is
     read-only: `GET /tenants` (the firm list) and `GET /config-packs/pin/<tenantId>` for each firm. The counts the
     route will return (records whose stage is not a step of the overlay's workflow; records at a gated step with no
     raised charge; charges whose `atStep` is a base-pack step name) need a read-only database session, which needs
     the operator's explicit approval. `[NEEDS DATA: those queries are not written; Luke's route will return them]`
   - **The operator has named the country for each firm** after seeing the preview. Do not infer it from the firm's
     name, its `country:XX` entitlement (a firm admin can change that, and pack resolution never reads it), or
     anything else.
   - **The operator has confirmed in the message that asks for the pin**, naming the environment, the firm, the pack
     and the rollback (the last section). Approval for one firm is not approval for the next.
3. **Tell the firm first.** What changes for it is under "What pinning changes".
4. **You need:** a `platform_admin` login on that environment, and the firm's tenant id. Your token goes in `$TOKEN`
   from your own login; never paste it into a ticket, a chat or a log. The commands below use `<placeholders>`.

## 1. Find the pack

```bash
API=https://meru-core-api-dev.onrender.com          # or the production API, per "Before you start"
curl -sS -H "Authorization: Bearer $TOKEN" "$API/api/v1/config-packs?vertical=immigration"
```

The response is the standard envelope; the packs are in `data`. Pick the row whose `code` is `au-immigration`
(`code` is unique). Write down its `id` and `version`, and check:

- `isActive` is `true`. **An inactive pack is silently ignored** and the firm is served the base pack.
- `vertical` is `immigration`, the same as the firm's. A pin to a pack of another vertical is also ignored.
- The country is in the stored `schema` (`schema.country` is `"AU"`; it is not a column). `[UNVERIFIED: exact path read
  from the loader, not from a live row]`.
- `version` is the version you expect. On disk at `ba5225d`: `au-immigration` **2.11.0**, `ca-`, `uk-` and
  `nz-immigration` **2.7.0**, `immigration` **2.13.0**. The loader is skipped at boot
  (`SKIP_CONFIG_PACK_LOADER=true`), so the stored row can be older than the file. **The gate arms only when the stored
  pack carries the stage binding.** If the stored version is lower than the file, the pack has not been reloaded
  (`environments.md` section 6): that is a separate, deliberate action that changes behaviour for every pinned firm,
  not part of this runbook. `[UNVERIFIED: which version dev and production hold]`

## 2. Pin

```bash
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  "$API/api/v1/config-packs/pin/<tenant-uuid>" \
  -d '{"configPackId":"<pack-uuid-from-step-1>","pinnedVersion":"<that-pack-version>","pinnedBy":"<your-user-uuid>"}'
```

- **`pinnedBy` is required** (a string of at most 100 characters, "user id recorded as having pinned this"); the DTO
  has no default (`src/tenant/dto/config-pack.dto.ts`, `PinConfigPackDto`). `pinnedVersion` must be semver. `overrides`
  is optional; leave it out. The code does not check that `pinnedBy` is you.
- Expected: **201**, with the pin row (`tenantId`, `configPackId`, `pinnedVersion`, `pinnedBy`, `overrides`,
  `pinnedAt`) in `data`. Pinning the same pack again **updates** the existing row; it does not add a second one.
- **Audit.** Because the target firm is not your own tenant, the call runs through `runAsGod`, which writes a
  CRITICAL row on the firm before the work and refuses if it cannot (`config-pack.controller.ts` `forTenant`).
- **The route does not check what you pinned.** It looks the pack up by id and stops: not that it is active, not that
  it is of the firm's vertical, not that `pinnedVersion` equals the pack's version. So a 201 proves nothing. Go to
  step 3.
- A 403 from a non-`platform_admin` token, a 404 for an unknown pack id (including a non-UUID id), and a 400 for a bad
  body are the refusals I can read from the code. `[UNVERIFIED: not exercised]`

## 3. Check it took

```bash
curl -sS -H "Authorization: Bearer $TOKEN" "$API/api/v1/config-packs/pin/<tenant-uuid>"
curl -sS -H "Authorization: Bearer $TOKEN" "$API/api/v1/config-packs/effective/<tenant-uuid>/au-immigration"
```

- The first lists the firm's pins, newest first, each with its pack. Expect exactly the pin you made, whose pack is
  active and of the firm's vertical. **If there are several pins, the newest one whose pack is active and of the
  same vertical wins** (`vertical-pack.service.ts`, `pinnedFor`). Nothing stops a second pin to a different pack (the
  one-pin-per-vertical rule is ADR 0037 D1 and is not built).
- The second answers 404 "is not pinned to this tenant" if there is no pin for that code.
- **What the firm actually runs on is the proof, not the pin row.** As the firm's own user (or in a support session),
  `GET /config-packs/me/navigation` should now show the overlay's navigation. Then, once the stored pack carries the
  binding, walk **one case through a gated stage as that firm** on the same environment: raise a charge, settle it,
  move the case; then try a move with no charge and waive it as a firm admin. **A passing spec is not a running gate.**
  `[UNVERIFIED: I have not walked this; the expected refusal is 409 MER-RES-0006 with reason charge_not_raised]`
- After pinning, `payment_gate.not_armed` should stop appearing for that firm. It is logged once per process, so a
  restart is needed to see it again if it was wrong. `[UNVERIFIED]`

## What pinning changes for the firm

(ADR 0037 D2.) On the next read:

- **Navigation, fees, document types, workflows, templates and alert rules switch to the overlay.**
- **The payment gate and the no-skipping rule arm at once.** A case at a gated step with no raised charge cannot move
  on until staff raise a charge or a firm admin waives it with a reason. The AU pack gates `signup_payment`, `apf` and
  `lodgement_fee`, and **no fee in the pack names `signup_payment` or `apf`**
  (`first-customer-readiness.md` row 40): expect `charge_not_raised` there until charges are raised by hand.
- **Charges already raised under base step names (`lodgement`, `document_collection`, `intake`, `dha_processing`) are
  not counted against overlay steps.** They are not rewritten, because a ledger row's step is history.
- **Workflows already materialised stay as they were** until the operator re-materialises them
  (`POST /workflows/pack/materialise`), and instances in flight keep their definitions.
- **`pinnedVersion` is a label, not a lock.** The firm is served the pack's current row, and a pack upgrade overwrites
  that row in place, so the firm follows the overlay's newest version (ADR 0037 D4). The Swagger text on the pin route
  that says it "version-pins a tenant so pack updates do not silently change its behaviour" is wrong.
- Overlays for CA, GB and NZ bind **no stage**, so a firm pinned to one has no payment gate. That is a limitation of
  those packs, not a fault.

## Roll back

```bash
curl -sS -o /dev/null -w "%{http_code}\n" -X DELETE -H "Authorization: Bearer $TOKEN" \
  "$API/api/v1/config-packs/pin/<tenant-uuid>/<pack-uuid>"      # expect 204
```

The base pack is served again on the next read. A 404 means that pack is not pinned to that firm. Charges, waivers and
audit rows created while the firm was pinned stay, because they are history. **Unpinning makes the firm "missing"
again:** once `COUNTRY_PACK_ENFORCEMENT` is `on` (not built yet; default `off`), an unpinned immigration firm is refused
writes (409 `MER-TENANT-0016`, reads still work), so do not unpin a live firm on an enforcing environment without a
plan to re-pin it. Changing a firm's country is a re-pin: create the new pin, check it, then delete the old one.

## When it does not work

| You see | It means | Do |
|---|---|---|
| 201, but navigation is unchanged | The pack is inactive, of another vertical, or the pin is older than another valid pin | Step 3's list: read `isActive`, `vertical` and the order. Fix the pin; do not reload packs to compensate. |
| Navigation changed, a gated move is not refused | The stored pack is older than the file and lacks the stage binding | Compare stored `version` to the file (step 1). A reload is a separate, confirmed action: `environments.md` section 6. |
| 403 on the pin call | The token is not `platform_admin` | Sign in as the operator. Do not use a firm token. |
| 503 `MER-SRV-0005` on a payment or stage move after pinning | The pin table could not be read; the gate now refuses rather than serve the base pack | Check the API's database health (`/api/v1/health` must say `"database":"up"`), then escalate to Jonas. |

**Escalation:** deploys, Render, packs: Jonas (`platform`). Anything that looks like a firm seeing another firm's data:
Anton (`secops`) at once. The decision of which country a firm is in: the operator.
