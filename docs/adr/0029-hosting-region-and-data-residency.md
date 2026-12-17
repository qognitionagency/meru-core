# 0029 — Hosting region and data residency: United States, disclosed country by country, and kept movable

**Status:** Proposed — 2026-11-17. **Amended 2026-11-17** after Anton's security review (round 1: APPROVE WITH
CONDITIONS, Z-C1–Z-C6 written into the decisions; round 2: **APPROVE**, see §7). Not merged. Records a founder decision of 2026-11-18 and its
consequences. Owner: Kyle (architect). Implementation: Luke (config, pack, schema, the register loader and the
read route), Jonas (the sub-processor register's contents, storage, compute and email regions, backups). Claims:
Ruth (`brand-guard`) and Theo own every sentence a customer reads about location. Legal wording: counsel, not this
ADR. Gates: **Owen (`quality`)** on the code; **Anton (`secops`)** on the disclosure facts, and he is the checker
for the AI provider gate (D5).

**Line numbers** were read on 2026-11-17 in a working tree with large uncommitted changes on branch
`wave0/back-online`. `packages/config-packs/verticals/immigration.json` is itself modified in that set, so **no
pack edit in this ADR lands before the Wave 0 commit**.

---

## 0. In plain words (for the founder)

- **Meru stores customer data in the United States**, and tells partners and firms so, in writing, before they
  sign. It never says "data stays in Australia". That has been the physical reality since the database moved to
  Ohio on 2026-09-10. Only the paperwork said otherwise.
- **"Stored in the US" is not the whole answer, and the disclosure must not pretend it is.** Data also goes
  wherever Qognition's staff work when they look at it, and wherever the AI provider processes it. Each of those
  countries is named. A country we have not confirmed blocks the disclosure from being published, rather than
  being left out.
- **Meru staff can technically read any record**, with the database owner password or the Neon console. The
  disclosure says so, and says how that access is controlled (ADR 0028 D5).
- **One file currently claims Australian residency** (the immigration pack). Nothing reads it, and it is removed.
  The live false location claim is actually on the marketing site, and it says **Singapore**. Ruth corrects it.
- **One list, kept by Jonas, is the source for every location statement**: which provider holds or processes the
  data, in which country, and when that was last checked against the provider itself, not against our settings.
- **The exact legal wording is counsel's job.** This ADR lists the facts the wording has to state.
- **AI providers count as places data goes.** No AI feature is switched on for any firm until its provider is on
  the list with its country, and its terms on training and retention are on file. Anton checks each one.
- **The region can be moved later** without rewriting the product. §4 lists what would make us do it.

---

## 1. Context — what the code and config say today

| Fact | Evidence |
|---|---|
| The API is configured for Render's Ohio region | `meru-core/render.yaml:100, 153, 173` (`region: ohio`), with the reasoning at `:68-70` |
| The live database is Neon `ep-small-darkness-aeyx0p5j`, `us-east-2` (Ohio), since the 2026-09-10 cutover | `meru-core/CLAUDE.md` §8.3 table; workspace `CLAUDE.md` §12 |
| `GOVX_DB_URL` still names the old project in `ap-southeast-1` (Singapore) | `meru-core/CLAUDE.md` §8.3 table |
| The previous host ran in Vercel `sin1` (Singapore); every Vercel host now answers HTTP 402 | `meru-core/CLAUDE.md` §8.3 |
| **Object storage provider and region are not known.** `AWS_*` variables are set; the S3 driver honours a custom endpoint, so the bucket may be on Supabase or R2, where `AWS_REGION` says nothing about location | `src/storage/providers/s3.provider.ts:59-68`; workspace `CLAUDE.md` §12. `meru-core/CLAUDE.md` §11 says Supabase was chosen; workspace `CLAUDE.md` says no `SUPABASE_*` variable exists. `[NEEDS DATA: storage provider, bucket and region, read from the provider's console]` |
| **Two different defaults for `AWS_REGION`.** The Joi schema defaults it to `ap-south-1` (Mumbai), and so does `configuration().aws.region`; the S3 driver separately defaults to `us-east-1` | `src/config/configuration.ts:45`, `:186`; `src/storage/providers/s3.provider.ts:65`. `[UNVERIFIED: which value the S3 driver receives when AWS_REGION is unset. ConfigModule validates with this schema (src/config/config.module.ts:14), and Nest normally exposes Joi defaults through ConfigService.get, which would make it Mumbai, not Virginia.]` Either way an unset region silently becomes a foreign one |
| The platform AI fallback reads `OPENAI_API_KEY` only; a firm may connect its own OpenAI-compatible endpoint, which receives **embeddings as well as chat**, with a hardcoded embeddings model name | `src/ai/ai.service.ts:224-226, 359-363, 400-401, 674-720` |
| ADR 0003's proposed default provider is DeepSeek | `docs/adr/0003-ai-provider-abstraction.md`, Proposed |
| The immigration pack declares `compliance.dataResidency: "AU"`; the GRC pack declares `"AE"` | `packages/config-packs/verticals/immigration.json:763`; `verticals/grc.json:384` |
| The schema accepts any two-letter string | `packages/config-packs/_schema/pack.schema.ts:307`; `config-pack.schema.json:603` |
| **No runtime code reads `dataResidency`.** `RetentionService` declares it and reads only `retentionYears` | `src/audit/retention.service.ts:9-12, 64-68`; grep of `meru-core/src` and `meru-core-fe` (excluding `node_modules`), 2026-11-17 |
| **No app code asserts Australian residency.** ImmiStack, GovX and dashboard app code carry no residency claim | Anton's grep of both repos, 2026-11-17 |
| Production's stored packs are older than disk, because `SKIP_CONFIG_PACK_LOADER=true` | workspace `CLAUDE.md` §5, §16. `[UNVERIFIED: production config_packs contents today]` |
| **The live false location claim is on the marketing site, and it says Singapore.** The sub-processor list names Vercel "Singapore (sin1)", and Neon and Supabase "as configured" (no country) | `meru-core-fe/immistack-marketing/legal/entity.ts:51, 61-68` |
| The marketing privacy page says personal information is not disclosed overseas "except to the service providers listed below"; that list leaves out Render, the AI provider and staff access from abroad | `meru-core-fe/immistack-marketing/pages/Privacy.tsx:60-62` |
| The marketing security page claims "there is no path that … skips the record", "encryption at rest for … stored documents" and "per-tenant row-level isolation at the storage layer". The first is false while owner-level database access exists; application-level document encryption is broken (`meru-core/AGENTS.md` §2.3); stored files are isolated by key prefix, not row-level security | `meru-core-fe/immistack-marketing/pages/Security.tsx:45-46, 54-55`; `meru-core/CLAUDE.md` §5.1b |
| A product requirements document instructs "any residency claim must say Singapore" | `meru-core-fe/docs/MERU-BRD-PRD-TRD.md:228` (C-8), `:552` (NFR-12) |
| The marketing build's claims gate bans "data sovereignty" but not Australian-hosting phrasing | `meru-core-fe/immistack-marketing/scripts/check-claims.mjs:30-95` |
| ADR 0013 flagged the `"AU"` contradiction against a Singapore database and left it open | `docs/adr/0013-immistack-vertical-database.md:378, 415` |

So `"AU"` is a claim nothing enforces and the infrastructure contradicts, and the marketing site makes a
different false claim. That is the workspace `CLAUDE.md` §7.3 failure in configuration and copy: a plausible
value that reads as a fact.

---

## 2. Decisions

### D1 — Production customer data is stored in the United States, and every country it is stored, processed or accessed in is disclosed before anyone signs.

The founder's decision (2026-11-18). The compute (Render, Ohio) and the database (Neon, `us-east-2`) are already
there. Object storage, email, logs and backups must be in the United States too, or each must be named separately
in the disclosure (D4). **Storage is not the only place data goes**: the countries Qognition's operators work
from, and the country each enabled AI provider processes in, are disclosed on the same footing. A country in which
data is stored, processed or accessed that is not disclosed is a defect, not a configuration choice.

### D2 — `dataResidency` is removed from the vertical packs. Where Meru hosts is a deployment fact; what a customer is told comes from the register.

- **Packs.** Delete `compliance.dataResidency` from `verticals/immigration.json:763` and `verticals/grc.json:384`,
  and bump each pack's `version` (pack rule 4). The country overlays do not declare it (grep, 2026-11-17).
- **Schema.** `pack.schema.ts:307` stays `optional()` for one release so a stored older pack still validates. The
  loader logs a deprecation warning when a pack carries it. The next schema change removes it, with
  `npm run packs:schema` in the same commit (pack rule 1).
- **Retention.** Remove `dataResidency` from `ComplianceSection` in `retention.service.ts:11`. Retention keeps
  following `retentionYears`.
- **`HOSTING_COUNTRY` is the deployment's primary region, nothing more (Z-C2).** A new setting, ISO 3166-1
  alpha-2, validated in the Joi schema in `src/config/configuration.ts`, **required when `NODE_ENV=production`**
  (boot refuses without it). Value `US`. It lives in `render.yaml`'s environment next to `region: ohio`, so the two
  are edited together. **Boot also refuses when `HOSTING_COUNTRY` is not a country the register (D6) lists for
  stored data**, so the two cannot drift apart silently. It is **never shown to a customer on its own**.
- **Exposure (Z-C2).** One authenticated read, `GET /tenant/hosting`, returns the register's view, not one code:
  `{ primaryHostingCountry, locations: [{ country, activity: 'stored' | 'processed' | 'accessed', provider,
  purpose, verifiedAt }], pending: [{ provider, activity }], complete }`. `complete` is false whenever any row the
  disclosure needs is pending. The onboarding screen and a partner's branded app render the disclosure from this
  and never hard-code a country. When `complete` is false they show "disclosure incomplete" and do **not** collect
  the acknowledgement (D4), because acknowledging an incomplete disclosure is the §7.3 failure again. Unset in a
  non-production environment means `primaryHostingCountry: null`, rendered as "not stated", never as a country.
- **Production is not fixed by editing disk.** The stored packs change only after a pack reload (workspace
  `CLAUDE.md` §16 names the one call). Until then the production row may still carry `"AU"`. Nothing reads it,
  but it must not be quoted.

### D3 — The retention service and backups follow the same disclosure.

- Retention duties do not change. `retentionYears: 7` stays where it is. `[NEEDS DATA: counsel to confirm the
  source of the 7-year figure for migration agents' records]`
- Backups are copies of personal data and sit wherever the provider keeps them. Neon's point-in-time history
  follows the project's region `[UNVERIFIED: Neon stores PITR history in the project's region]`. Any backup Jonas
  adds in roadmap Phase 1 is kept in the United States or is a register row. `[NEEDS DATA: Neon plan and recovery
  window]`
- ADR 0028 D10 already flags that retention reads every tenant, including partner and platform tenants. The
  hosting decision does not change that.

### D4 — What the disclosure must contain. The facts are fixed here; the wording is counsel's.

`[NEEDS DATA: counsel's wording under APP 8 (cross-border disclosure), whether storage by a contracted provider
and access by Qognition staff abroad are each a "use" or a "disclosure", and what the firm in turn must tell its
own clients under APP 1 and APP 5. This ADR does not attempt any of these.]`

The firm collects from applicants, so the APP 1 and APP 5 duties sit with the firm. Meru's job is to give the firm
accurate facts to put in its own privacy policy and collection notice. The disclosure must state every one of
these. **A missing row is the same defect as a wrong one, and a row still reading `[NEEDS DATA]` blocks
publication (Z-C1).**

| # | Fact | Source of truth |
|---|---|---|
| 1 | **Where customer data goes, by country (Z-C1):** stored in the **United States**; accessed by Qognition staff from `[NEEDS DATA: countries where Qognition's operators work; roadmap risk 9 records an Indian company]`; processed by each enabled AI provider in its country `[NEEDS DATA: per D5]`; plus any other country a register row names. Never "stored and processed in the United States" alone | the register (D6) |
| 2 | Each provider that holds or processes customer data: name, what it does, country | the register: Render (application, Ohio), Neon (database, `us-east-2`), storage `[NEEDS DATA]`, Resend (email) `[NEEDS DATA: Resend's data region for this account]`, Stripe where used, every enabled AI provider (D5), logging and error tracking once chosen (Phase 1) `[NEEDS DATA]` |
| 3 | Who can access the data from where: Qognition's operators, and their countries; a partner's staff, from the partner's country. **A partner always sees its firms' directory and usage data** (firm names, plan, status, user counts, activity; ADR 0028 D4). **A partner reaches a firm's client records only under a firm-granted, time-limited, logged grant** (ADR 0028 D5) | ADR 0028; staff locations |
| 4 | **Qognition holds owner-level database access (Z-C4 iii)**: the database owner credential and the hosting console can read every record outside the app and outside the audit log; who holds them, and that any use outside a migration is a recorded break-glass event | ADR 0028 D5 "The owner-credential path" `[NEEDS DATA: holders]` |
| 5 | The data includes sensitive information (health and criminal-record details in visa applications), which carries stricter collection and disclosure rules | counsel decides how it is described |
| 6 | **The providers are US companies subject to US legal process (Z-C4 ii)**, and may be compelled to produce data under US law. Nothing in the disclosure implies otherwise | counsel |
| 7 | **Breach notification (Z-C4 i):** Meru tells the partner, and the partner tells the firm, within a stated number of hours of becoming aware of a suspected breach, with enough detail for the firm to make its own assessment under the Notifiable Data Breaches scheme (the firm has 30 days to assess) | the partner agreement and the firm order form `[NEEDS DATA: hours]`. There is no breach runbook today (Jonas, Phase 1) |
| 8 | Who is responsible for what: the firm for its clients' information, the partner for its firms under its contract, Meru for the platform `[NEEDS DATA: counsel]` | partner agreement (roadmap Phase 8) |
| 9 | What is **not** true: D8's list | Ruth's claims register |
| 10 | That the region may change, and how customers are told before it does | D7 |

Applicants outside Australia may bring other regimes into play (India's DPDP Act, GDPR, UK GDPR).
`[NEEDS DATA: counsel]`

**Where it appears:** the partner agreement and the firm order form, before signing (founder); the firm's
onboarding screen, as an acknowledgement recorded the way assent is recorded, with `isSignature: false`
(workspace `CLAUDE.md` §7.4), collected only when `complete` is true (D2); the public privacy page and
sub-processor list; and **every partner-branded app**. A partner's rebrand must not remove it (roadmap risk 5).
ADR 0031 carries that as a constraint.

### D5 — AI provider gate: no AI feature is switched on for any firm until its provider's register row is complete. Anton is the checker (Z-C6).

ADR 0033 owns the mechanism (provider registry, per-partner and per-firm policy). Until it lands, and after, this
is a **hard gate**:
1. **Named first, terms on file.** A provider receives firm data only after its register row carries **processing
   country, a no-training term and a retention term**, each with its source and date verified, and that country
   appears in the disclosure. **Anton checks the row before any AI feature is switched on for any firm.**
2. **Platform default in the United States**, matching D1. `[NEEDS DATA: the platform provider's contractual
   processing region and its no-training and no-retention terms]`
3. **No DeepSeek, or any provider processing in a country the disclosure does not name, for firm personal data**,
   until counsel clears it and the disclosure names it. That overrides ADR 0003's proposed default for this data.
4. **A firm's own connected provider** (`PUT /integrations/connectors/openai`) is the firm's choice and the firm's
   disclosure. **It receives embeddings as well as chat**, under a hardcoded embeddings model name
   (`ai.service.ts:359-363, 400-401`), and the firm's disclosure must cover both. Meru records which credential
   answered: the `source` provenance, logged at `ai.service.ts:704` and `:741`.
5. **Fail closed.** A provider with no stated country is not "probably US". It is not used.

The founder's gate stands alongside this: AI form-filling also needs counsel's clearance and a registered agent
signing off each output. That is ADR 0033's and ADR 0027's, not this one's.

### D6 — One sub-processor register is the source for every location statement and for `GET /tenant/hosting`. Each location is read from the provider, not from our configuration.

- **Machine-readable, reviewed like code.** The register is a schema-validated data file in `meru-core` (Luke
  chooses the path and the loader; Jonas owns the contents), read at boot and served by `GET /tenant/hosting`. The
  human-readable table in `meru-core/docs/` and the marketing list are generated or copied from it. A change to a
  location is a pull request, so Owen sees it and Ruth sees the claim it changes.
- **Columns:** provider, purpose, data held, activity (`stored`, `processed`, `accessed`), country and region,
  **how the location was established** (the provider's console, contract or documentation, named), contract terms,
  and **date verified**.
- **Location is read from the provider (Z-C3).** A row's country comes from the provider's own console,
  contract or documentation, never from an environment variable. `AWS_REGION`, `region: ohio` and endpoint
  hostnames are configuration; they can disagree with the provider and still look right.
- **A row that cannot be verified reads `[NEEDS DATA]`, sets `complete: false`, and blocks the claim.** It is
  never dropped and never filled with a likely value.
- **Staff access is a row**, one per country Qognition's operators work from.
- `[UNVERIFIED: how a staging deployment avoids serving production's register as its own. Staging may also run
  NODE_ENV=production, so the switch must be explicit configuration, not inferred; Luke and Jonas choose it.]`

### D7 — The region stays changeable: region lives only in configuration and the register, and nothing in the data model assumes one.

Rules that keep it so:
1. **No silent region defaults (Z-C3).** Both defaults are removed: the Joi schema's `ap-south-1`
   (`configuration.ts:45`, and `configuration().aws.region` at `:186`) and the S3 driver's `us-east-1`
   (`s3.provider.ts:65`). When S3 is the configured driver, an unset `AWS_REGION` is a boot error. **This rule is a
   guard against silent defaults, not proof of location**: with a custom endpoint the region string may not
   describe where the bytes are. Location comes from the register (D6).
2. **Storage keys carry no region**: `tenants/<tenantId>/…` (`storage.service.ts:1038-1046`, and ADR 0028 D10
   keeps them that way), so a bucket copies to another region prefix by prefix.
3. **Customers are told before a move**, under the notice period the contract sets `[NEEDS DATA: contract]`.
4. **A pack may later say what a regulator requires.** If a country or a contract ever demands local hosting, the
   pack gains `compliance.residencyRequirement` and provisioning refuses a tenant whose requirement differs from
   `HOSTING_COUNTRY` (409, fail closed). Not built now, because nothing requires it yet.

**What moves, for a full move to another region:**

| Component | Today | To move it | Seam that already exists |
|---|---|---|---|
| Database | Neon `us-east-2` | new Neon project in the target region; dump and restore, or logical replication; re-provision `meru_app` and ADR 0028's two login roles with their `DATABASE_APP_URL`, `DATABASE_PARTNER_URL` and `DATABASE_GRANT_URL` (direct, never `-pooler`); re-insert the `app.context_hmac_keys` row matching `DB_CONTEXT_HMAC_KEY` (ADR 0028 W7), or both restricted logins see nothing; `rls:verify` against all three and `cross-tenant.sh` green; switch the owner `DATABASE_URL` | connection strings only; runbook `provision-a-database.md` |
| File storage | `[NEEDS DATA]` | bucket in the target region; copy objects by tenant prefix; switch storage variables | `StorageDriverRegistry` (workspace `CLAUDE.md` §16) |
| Compute | Render `ohio` | change `region` in the three `render.yaml` services and `HOSTING_COUNTRY` together; redeploy `[UNVERIFIED: Render offers an Australian region]` | `render.yaml` |
| AI providers | platform key, plus per-firm connectors | provider or region per D5 | `clientFor` (`ai.service.ts:674`) |
| Backups | Neon history, plus Phase 1 dumps | follow the database; re-run a restore drill in the new region | runbook (Phase 1) |
| Email, logs, error tracking | `[NEEDS DATA]` | per provider | the register (D6) |
| The register and the disclosure | US rows | every changed row re-verified from the provider, new dates; customers told first (rule 3) | D6 |
| `GOVX_DB_URL` | Singapore | GovX is paused; before it resumes, the project is moved or deleted `[NEEDS DATA: whether the govx database holds any real data]` | ADR 0013 |

**A partial move** (one partner's firms in Australia, the rest in the US) is per-tenant database routing. ADR
0013's `forVertical()` seam exists and has no callers. It would be generalised to route by region, and ADR 0028's
logins would be provisioned per region. That is a new ADR when a trigger fires.

### D8 — What must never be claimed (Z-C5). This is the list Ruth's claims register and `check-claims.mjs` enforce.

**Location**
- "Data stays in Australia", "stored in Australia", "Australian-hosted", "onshore data/hosting/storage",
  "sovereign" or "sovereignty". The "onshore" pattern is scoped to hosting words, because "onshore" is real visa
  vocabulary (`immigration.json:1647`).
- "Your data never leaves [any country]", while staff access from abroad or AI processing is undisclosed.
- Any single-country statement standing in for the register's full list.

**Access**
- "No one at Meru can see your data", "zero-access", "Meru cannot access". Owner-level access makes these false.
- "There is no path that … skips the record" (`Security.tsx:45-46`), while the owner credential and the Neon
  console exist.
- "Your partner can never see your clients' records", as an absolute. Partners can, under a firm grant. Say "only
  with your firm's time-limited approval, recorded in your log".
- "US law does not apply", or anything implying US authorities cannot compel access.

**Encryption and isolation**
- "Encryption at rest for … stored documents" (`Security.tsx:54`), until the storage provider's encryption is
  verified `[NEEDS DATA]`; application-level document encryption is broken.
- "Per-tenant row-level isolation at the storage layer" (`Security.tsx:55`). Database rows are isolated by
  row-level security; stored files by key prefix. Do not conflate the two.

**Transport**
- Any claim that connections between the platform and its own services are authenticated, or "TLS … between the
  platform and its own services" stated as a security property, while the application's database connection does
  not verify the server's certificate (`meru-core/src/app.module.ts:107`, `rejectUnauthorized: false`; ADR 0028
  §10). Encrypted in transit is true; authenticated is not, yet.

**AI**
- "AI never trains on your data" or "no retention", until the provider's terms are in the register (D5).

**Certifications and process**
- Any certification (already banned), and any breach-notification time not contracted (D4 row 7).

---

## 3. Options rejected

| Option | Why not |
|---|---|
| Host in Australia now | The founder decided otherwise. The live database is already in Ohio, an Australian region on the chosen providers is unconfirmed, and moving now spends roadmap Phase 1 on a move nobody has contracted for |
| Keep `"AU"` in the pack | It is false, and it is exactly the claim the founder banned |
| Change it to `"US"` in the pack | That puts a deployment fact into a vertical's vocabulary, and the next move would leave it false again, which is how `"AU"` came to be wrong |
| **Serve `HOSTING_COUNTRY` alone as the disclosure** (this ADR's first draft) | One configured value, verified against nothing, reads as a fact: the same failure that made `"AU"` wrong (Anton Z-2). It also leaves out staff access and AI processing |
| Read storage location from `AWS_REGION` | With a custom endpoint the region string describes nothing (Anton Z-3), and today it silently defaults to a foreign region |
| Per-tenant or per-partner regions now | Size L, and no customer has asked. Kept as the trigger-driven path in D7 |
| Let each partner write its own location statement | A rebrand could drop or soften it, and a partner's false claim can land on Meru (roadmap risk 5) |

---

## 4. Consequences, and what would make this wrong later

**Consequences.** Every customer-facing statement about location has one source and one owner, and that source
lists every country, not only the servers'. **Nothing can be published until the pending rows are filled:** staff
countries, storage, email, and each AI provider. That is deliberate. AI features wait on named providers with
terms on file, checked by Anton, as well as on counsel. A firm that requires Australian hosting cannot buy today,
and sales must say so rather than discover it in a security review. The disclosure states that Meru staff can
technically read records; some buyers will ask about that, and ADR 0028 D5 is the answer.

**The claims change goes first (Z-C5).** `check-claims.mjs` gains D8's location and access patterns, and
`Security.tsx:45-46, 54-55` (including its TLS wording), `legal/entity.ts:51, 62-64` and `Privacy.tsx:60-62` are
corrected through Ruth and Theo **before any partner conversation that points at the site**. That is a claims change, not a code change, and
it may go before this ADR is merged. The product requirements document's "must say Singapore" lines
(`MERU-BRD-PRD-TRD.md:228, 552`) are corrected by Felix or Theo. This ADR edits none of them.

**Triggers that reopen this ADR:**

| Trigger | Likely response |
|---|---|
| Counsel advises that disclosure is not enough for immigration data, or for the sensitive information in it | move to an Australian region (D7 full move), if one exists on the chosen providers |
| Counsel advises that staff access from abroad needs more than disclosure | change where operators work from, or how they reach data (ADR 0028 D5) |
| A signed or near-signed partner, a firm, or a government panel requires Australian hosting | partial move (per-partner region), new ADR |
| A regulator or the migration agents' Code of Conduct sets a location requirement `[NEEDS DATA: counsel]` | `residencyRequirement` in the AU pack (D7 rule 4), then a move |
| A second country with a localisation law (for example if GovX resumes for UAE or Saudi banks) | per-region deployment for that pack |
| A required AI capability is only available from a provider processing elsewhere | D5: disclose it, or decline it |
| A buyer's security review rejects US hosting on US-law access grounds | founder decision, with counsel |
| Australian users see unacceptable latency `[NEEDS DATA: threshold]` | measure first; a move is the expensive answer |
| An Australian region becomes available on Render and Neon at a cost the founder accepts | revisit D1 |

---

## 5. Rollback

D1 is the current state of the infrastructure, so there is nothing to roll back to. Reversing the documentation
changes would mean re-adding a residency field to the packs. **It is never re-added as `"AU"` while the data is in
the United States.** If D2's code changes misbehave: unset the `HOSTING_COUNTRY` requirement and the register
cross-check (boot no longer refuses), and `GET /tenant/hosting` returns `complete: false`, rendered as "disclosure
incomplete", never as a country. Restoring the two `AWS_REGION` defaults is **not** part of any rollback: a
storage driver that cannot boot without a region is the intended failure. Restoring `dataResidency` to the schema
is not needed, because it stays optional for one release. Actually changing the region is a migration, not a
rollback, and D7's table is its plan.

---

## 6. Open questions

| # | Question | Owner |
|---|---|---|
| Q1 | Counsel's APP 8 wording; whether storage and staff access abroad are each a use or a disclosure; what firms must tell their clients; overseas applicants' regimes | counsel `[NEEDS DATA]` |
| Q2 | Storage provider, bucket and region in production, read from the provider | Jonas `[NEEDS DATA]` |
| Q3 | Resend's data region for this account; logging and error-tracking providers and regions | Jonas `[NEEDS DATA]` |
| Q4 | Where Qognition's operators work, for D4 rows 1 and 3 | founder `[NEEDS DATA]` |
| Q5 | Notice period before a region change | founder, Rafael, counsel `[NEEDS DATA]` |
| Q6 | Whether the `govx` database in Singapore holds any real data | Jonas `[NEEDS DATA]` |
| Q7 | Breach-notification hours, Meru to partner and partner to firm | founder, counsel `[NEEDS DATA]` |
| Q8 | Who holds the owner database credential, the app credential and the Neon console (shared with ADR 0028 Q12) | founder, Jonas `[NEEDS DATA]` |
| Q9 | The platform AI provider, its processing country, and its training and retention terms | founder, Anton `[NEEDS DATA]` |
| Q10 | Which `AWS_REGION` default the S3 driver actually receives today | Luke `[UNVERIFIED]` |

---

## 7. Review record

**Round 1 — Anton (`secops`), 2026-11-17:** `qognition-ops/clients/meru/deliverables/adr-0028-0029-security-review.md` §5–§6.
**Verdict: APPROVE WITH CONDITIONS.** Six findings, Z-1 to Z-6. His Z-4 grep found **no app code asserting
Australian residency**; the pack field is the only AU assertion and nothing reads it.

| Condition | Closes | Status | Where |
|---|---|---|---|
| **Z-C1** fact 1 names every country stored, accessed or processed; a pending row blocks publication | Z-1 | **Written in** | D1; D4 row 1 and preamble |
| **Z-C2** disclosure and `GET /tenant/hosting` come from the register, with verification dates; `HOSTING_COUNTRY` is the primary region only | Z-2 | **Written in**, plus a boot cross-check between the two and a `complete` flag that stops the acknowledgement being collected | D2 "HOSTING_COUNTRY", "Exposure"; D6 |
| **Z-C3** storage region from the provider; D7 rule 1 kept as a guard, not proof | Z-3 | **Written in**, extended to the Joi schema's `ap-south-1` default, which the first draft missed | D6; D7 rule 1; §1 |
| **Z-C4** breach-notification commitment; US legal process; owner-level access and its control | breach chain, F-12 | **Written in** as D4 rows 4, 6 and 7. Hours and holders are `[NEEDS DATA]` | D4 |
| **Z-C5** `check-claims.mjs` patterns; `Security.tsx`, `legal/entity.ts` corrected through Ruth before partner conversations | Z-4, Z-5 | **Written in** as D8 and §4. The claims change is Ruth's and Theo's, may go before merge, and is not edited by this ADR | D8; §4 |
| **Z-C6** D5 a hard gate, Anton the checker; no AI for any firm until the provider row carries country, no-training and retention terms | Z-6 | **Written in**, including embeddings for firm connectors | D5 |

**Disputes: none.**

**Round 2 — Anton, 2026-11-17** (`qognition-ops/clients/meru/deliverables/adr-0028-0029-security-review-2.md` §6):
**APPROVE.** Z-C1 to Z-C6 confirmed written in, consistently, and consistent with ADR 0028 on the owner path and the
three logins. One non-blocking wording note, now applied: **D4 row 3** says partners always see firm directory and
usage data, and reach client records only under a grant. His note for Ruth is carried in D8 (Transport) and §4:
`Security.tsx:46, 54-55` and `legal/entity.ts:51, 62` are still live and false, and the TLS wording is true only in
the letter.

**Still to be decided by the founder:** Q4, Q5, Q7, Q8, Q9, with counsel on Q1.
