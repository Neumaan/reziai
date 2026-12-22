# Agent handoff

- **Date:** 21 December 2026 (`2026-12-21`)
- **Workspace:** `v1-development-handoff` (`https://github.com/Neumaan/reziai.git`)
- **Continuation Tracking Issue (handoff entrypoint):** [`#189`](https://github.com/Neumaan/reziai/issues/189)
- **Verified code baseline:** `018c0f7b00d3f151dee437c2d24aa415eadc7d9364e287cd8ee831f89ffbc07c` (Checkpoint `8.1.5`, [`#194`](https://github.com/Neumaan/reziai/issues/194) closed), verified remotely in GitHub Actions `V1.0 verification` run [`50871129297`](https://github.com/Neumaan/reziai/actions/runs/50871129297) (`success`, `2m44s`). Prior Topic `8.1` checkpoints on `v1-development-handoff`:
  - `ed4204f0718cbdfe6fabb3c665e6c57d7fc901302215f3a31fb1039a70ad0e6d` — PO approval documentation baseline (`CI run 50861304655`)
  - `5686b2b436bf607b3079b1e96b9c475f67163fb98bb7c75da26632968ae661da` — Checkpoint `8.1.1` (`#190` closed) · Eligibility policy contract, capability & rollback
  - `324508695306be58e78cc445cb11a73bad0f7e87db7051fd388cd1da11a46589` — Checkpoint `8.1.2` (`#191` closed) · Restricted eligibility ledger & migration (`0006_eligibility.sql`)
  - `a86b6a777f1ee63ed6e7c964c9b1d656ff43a41fc3335d0925abe9393fcfb330` — Checkpoint `8.1.3` (`#192` closed) · Decision service, operation guard & protected API
  - `eeb66a5311966d24e333567bdcab2220c00bf0870d4cde4827ea06a25da5c7b2` — Checkpoint `8.1.4` (`#193` closed) · Workspace eligibility gate & accessible `/app` UI states
  - `018c0f7b00d3f151dee437c2d24aa415eadc7d9364e287cd8ee831f89ffbc07c` — Checkpoint `8.1.5` (`#194` closed) · Protected rechecks, all 7 lifecycle scenarios, guard boundary hardening & benchmarks

This document enables a fresh coding session to resume Resume Studio V1.0 development without repeating completed work or making unsupported assumptions. Follow [AGENTS.md](AGENTS.md), [RS-003](docs/specs/v1.0/RS-003.md), [V1.0.md](V1.0.md), and the [definition of done](EXECUTION-PLAN.md#definition-of-done) before planning or modifying any V1.0 feature.

---

## 1. Current project and release status

- **Product scope:** All 22 V1.0 specifications ([V1.0 review order](V1.0.md#v10-review-order)) and both frontend architecture decisions ([design.md](design.md#approved-decisions)) are approved. Local implementation is cleared under the [PRD approval checkpoint](PRD.md#open-questions). Deferred releases (`V1.1`, `V1.2`, `V1.3`, `V2.0`, `FUTURE.md`) are strictly out of scope.
- **Release status:** **Not launch-ready.** Zero production markets are approved (`0` production admissions). No external/hosted environment, live Clerk instance, Upstash instance, Dodo seller/merchant route, AI provider route, legal privacy/market copy, or accountable release-owner sign-off is verified yet. Checkout and production activation remain closed.

### Implementation status matrix

| Ticket / Slice | Status | Verified scope | Remaining open gates |
| --- | --- | --- | --- |
| [RS-001](docs/specs/v1.0/RS-001.md) · Production web foundation (`#1`) | **Locally + CI verified** | pnpm/Turborepo monorepo, Astro + React Cloudflare Workers, Fastify `/healthz`/`/readyz`, Drizzle migrations, startup validation, boundary checks, preserved prototype, and GitHub Actions `V1.0 verification` CI on `v1-development-handoff` ([local foundation evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-foundation-evidence)). | Isolated staging/production provider bindings, hosted deploy, rollback, supported-browser matrix. |
| [RS-002](docs/specs/v1.0/RS-002.md) · [Topic 8.1](docs/specs/commercial/part-c/08/8.1.md) (`#2`, `#75`; checkpoints `8.1.1`–`8.1.5` `#190`–`#194` closed) | **Identity & bounded market/adult eligibility locally + CI verified (`018c0f7`)** | Clerk verification adapter, Fastify `/api/auth/session` & `/api/auth/account`, marketing gateway, `accounts`/`auth_identities` (`0000`, `0001`), plus full Topic `8.1.1`–`8.1.5` bounded market/adult eligibility extension: RS-003 `eligibility` policy & per-market `policyVersion`/qualification bindings (`eligibility-policy.ts`, `runtime.ts`, `draft.ts`, `capabilities.ts`), `0006_eligibility.sql` (`eligibility_events` under `resume_eligibility_runtime` + RLS), `GET /api/eligibility` & `POST /api/eligibility/attestation`, isolated `'protected'` / `authIngress.protected` + post-commit buffered `eligibilityGuard`, closed `/app` Worker/React `EligibilityGate` with accessible self-revocation in all unavailable/stale/eligible states, all 7 mandatory scenarios (`eligibility-e2e.test.ts`), Brave Chromium + `axe-core` mocked & live-DB checks, and threshold-free CPU/DB/Fastify benchmarks ([local eligibility evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-eligibility-evidence)). | Keep `#2` and `#75` **OPEN**: hosted Clerk journeys, Upstash capacity/cost, market-specific production/legal qualification inputs (codes, legal adult ages, approved copy, per-market qualification bindings, lifecycle inputs, self-attestation legal acceptance), standalone `apps/api/src/server.ts` runtime wiring, guardian/minor paths, production activation. |
| [RS-003](docs/specs/v1.0/RS-003.md) · [Topic 4.3](docs/specs/commercial/part-b/04/4.3.md) (`#3`, `#42`; `4.3.1`–`4.3.5` `#175`–`#179` closed) | **Locally + CI verified** | Shared typed runtime/draft/capability contract, atomic PostgreSQL publication/rollback/audit, version-specific `configuration.published` outbox delivery, `createPresentationCache` projection fencing, safe fallback ([publication](docs/v1.0/IMPLEMENTATION-READINESS.md#local-publication-and-first-activation-evidence) & [refresh evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-version-specific-refresh-and-cache-evidence)). | Hosted C5/C6, distributed cache delivery, operator UI, downstream feature consumers. |
| [RS-022](docs/specs/v1.0/RS-022.md) · [Topic 7.4](docs/specs/commercial/part-c/07/7.4.md) (`#22`, `#70`; `7.4.1`–`7.4.4` `#180`–`#183` closed) | **Locally + CI verified** | Scoped role-to-action policy, restricted bootstrap (`resume_governance_bootstrap`), durable assignments & single release-owner transfer, transaction-scoped authorization & deadlock recovery ([local governance evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-governance-evidence)). | Hosted first activation, hosted governance drills, staffed incident coverage, rollout/pause gates, release sign-off. |
| [RS-004](docs/specs/v1.0/RS-004.md) · [Topic 15.1](docs/specs/commercial/part-g/15/15.1.md) (`#4`, `#129`; `15.1.1`–`15.1.5` `#184`–`#188` closed) | **Topic 15.1 locally + CI verified; Topic 3.2 next** | Strict optional `privacy` config/draft/capability contract, append-only `consent_events` ledger under `resume_privacy_runtime` + RLS, protected `/api/privacy` & `/api/privacy/consent` API, gateway forwarding, `/app/settings/privacy` Worker/React UI, `admitOptionalAnalytics` + `privacyStore.admit`, governed publication/re-versioned rollback & outbox verification ([local privacy evidence](docs/v1.0/IMPLEMENTATION-READINESS.md#local-privacy-controls-evidence)). | **Next recommended dependency-ready topic:** [Topic 3.2 · Policy versioning, acceptance records and change notices](docs/specs/commercial/part-a/03/3.2.md) (`#35`, skeleton awaiting specification & approval). Also open: legal notice/purpose/controller/retention inputs, hosted qualification, public `/privacy` pages, rights (`15.3`), retention/recovery/deletion (`15.2`, `RS-018`), support intake/attachments, analytics exporters (`RS-021`), AI disclosures (`RS-013`). |
| [RS-005](docs/specs/v1.0/RS-005.md)–[RS-021](docs/specs/v1.0/RS-021.md) | **Pending** | [RS-005](docs/specs/v1.0/RS-005.md) (`#5`; e.g., `Topics 12.1`, `12.6`, `6.6`, `7.3`) depends on `RS-002`, `RS-003`, and `RS-004`; prototype at [apps/web/prototype](apps/web/prototype) holds legacy local editor behavior pending hosted migration. | Specification-first authoring/approval (once `RS-004 Topic 3.2` decision/spec completes or isolated test seam policy is applied), implementation, qualification, and acceptance evidence per ticket. |

---

## 2. Work completed during this session

Executed all five approved checkpoints (`8.1.1`–`8.1.5`, `#190`–`#194`) of the revised final bounded **RS-002 Topic 8.1 published market and adult eligibility slice** sequentially in dependency order on `v1-development-handoff`:

1. **Checkpoint `8.1.1` (`#190` closed, commit `5686b2b`):**
   - Added `packages/config/src/eligibility-policy.ts` (`eligibilityPolicySchema`, `eligibilityDraftValuesSchema`, `eligibilityQualificationSchema`, `localEligibilityQualification`, `versionEligibilityPolicy`, `rollbackEligibilityPolicy`, `eligibilitySectionMaxMarkets = 64`, `eligibilityEvidenceClass = 'self-attestation'`).
   - Extended `packages/config/src/runtime.ts`, `draft.ts`, `capabilities.ts`, `routes.ts`, `package.json`, `packages/db/src/governance.ts`, and `scripts/boundaries.test.mjs` with the strict server-only `eligibility` section, `eligibility.adult-market` capability, per-market server-assigned `policyVersion`s and immutable qualification bindings, read-time isolation, changed-section/market-local versioning, non-reviving rollback, and synthetic multi-market fixtures/tests (`packages/config/tests/{eligibility-fixture,eligibility}.test.ts`).
2. **Checkpoint `8.1.2` (`#191` closed, commit `3245086`):**
   - Created `packages/db/migrations/0006_eligibility.sql` (and registered in `meta/_journal.json`), adding `eligibility_events`, NOLOGIN role `resume_eligibility_runtime`, RLS (`resume_studio.account_id`), append-only `UPDATE`/`DELETE`/`TRUNCATE` triggers, monotonic `expiresAtMs` preservation trigger, `eligibility_access` `SECURITY DEFINER` functions (`search_path = pg_catalog, pg_temp`, `PUBLIC` revoked), and `account-state` revocation triggers on `accounts` / `auth_identities`.
   - Implemented `packages/db/src/eligibility.ts` (`createEligibilityStore`, `EligibilityError`, `withEligibleAccount` with lock-ordered commit-boundary recheck) and integrated `market-adult-eligibility` qualification loading and redacted `markets` diff history in `packages/db/src/{publication,governance,schema}.ts`, `packages/config/src/draft.ts`, and `packages/api-contract/src/governance.ts` (avoiding `jsonb_strip_nulls` which stripped `before: null`).
   - Verified `0005`→`0006` upgrade/replay, RLS/cross-account/overprivileged-role denial, inert legacy `accounts.market`/`accounts.adult_attested_at`, `expiresAtMs` lock-wait rollback, deadlock rollback, and outage vs invalidation in `packages/db/tests/eligibility.test.ts` (plus cleanup updates in `postgres.test.ts`, `governance.test.ts`, `publication.test.ts`).
3. **Checkpoint `8.1.3` (`#192` closed, commit `a86b6a7`):**
   - Added `packages/api-contract/src/eligibility.ts` (`eligibilityView`, `eligibilityInput`, `eligibilityReceipt`, `eligibilityError`, `eligibilityContract`) and `authIngress.eligibility` / `eligibilityBodyLimit` in `packages/api-contract/src/auth.ts`.
   - Added `eligibility` routes in `packages/config/src/routes.ts`, registered `GET /api/eligibility`, `POST /api/eligibility/attestation`, and `eligibilityGuard` in `apps/api/src/{eligibility,auth,app}.ts` (`eligibility.ingress` / `eligibility.account` rate buckets, redacted `marketPolicyVersion` telemetry), and added `/api/eligibility*` forwarding + CSRF enforcement in `apps/marketing/src/auth-gateway.ts`.
   - Verified HTTP security, CSRF, rate limit, deadline, redacted telemetry, and gateway contracts in `apps/api/tests/eligibility.test.ts` and `apps/marketing/tests/auth-gateway.test.ts`.
4. **Checkpoint `8.1.4` (`#193` closed, commit `eeb66a5`):**
   - Implemented `apps/web/src/eligibility.tsx` (`EligibilityGate`) and wired `/app` in `apps/web/src/auth.tsx` (rendering `checking`, `attestation_required`, `stale_policy` reload banner, `market_unavailable`, `rate_limited`, `policy_unavailable`, `error` on failed `GET`, and `eligible` states, with keyboard-accessible self-revocation available across `eligible`, `stale_policy`, `market_unavailable`, `rate_limited`, `policy_unavailable`, and failed-`GET` error states plus session-change generation race guards).
   - Updated `apps/web/tests/worker.test.ts` and verified `14/14` built-Worker UI states across `1440×900` and `390×844` with Brave Chromium `159.1.101.63` + `axe-core` `4.14.1` (`0` violations, `0` horizontal overflow).
5. **Checkpoint `8.1.5` (`#194` closed, commit `018c0f7`, remote CI `50871129297`):**
   - Created `packages/config/bench/eligibility.ts` (reproducible CPU benchmarks, threshold-free) and `packages/db/tests/eligibility-e2e.test.ts` covering all seven mandatory lifecycle/recovery scenarios, race commit orders, Fastify `probeGuard` + PostgreSQL resource-lock `expiresAtMs` expiry rollback, unchanged RS-003 outbox delivery/retry/dead-letter, zero PII/secret telemetry leakage, and PostgreSQL/Fastify latency benchmarks.
   - **Fixed two real boundary bugs discovered by E2E testing:**
     1. Added dedicated `mode: 'protected'` and `authIngress.protected` in `packages/api-contract/src/auth.ts`, `apps/api/src/auth.ts`, and `apps/api/src/eligibility.ts` (`eligibilityGuard(..., action = authIngress.protected)`) so protected domain mutations preserve their own payload validation, enforce domain CSRF separation (`403` on wrong `authIngress.eligibility`), and use general `ingress`/`account` buckets instead of draining `eligibility.ingress`/`eligibility.account`.
     2. Replaced direct `reply` forwarding inside `eligibilityGuard` with buffered `GuardReply` emission (`staged` response flushed ONLY after `withEligibleAccount` commit-boundary rechecks and database `COMMIT` succeed), preventing `200 OK` responses from flushing before lock-wait expiry/commit rollbacks.
   - Ran live-server headless Chromium Scenario 7 verification connecting built `apps/web/dist` Worker + `forwardAuth` + real `createApi` + real `PostgreSQL 16.16`, exercising real `409 stale_policy` -> `eligible` (`1440×900`) and DB `policy_unavailable` -> UI `Revoke self-attestation` persisting `decision: 'revoked'`, `origin: 'candidate'` in `public.eligibility_events` (`390×844`, `0` `axe-core` violations).
   - Verified `pnpm check`, `test:postgres`, `pnpm audit --prod --json`, and remote GitHub Actions CI `50871129297` passed cleanly (`018c0f7`), then reconciled repository documentation and GitHub issues while keeping `#2`, `#75`, `#4`, `#35`, `#5`, `#189` and all external qualification/production gates open.

---

## 3. Exact files created or modified (RS-002 Topic `8.1.1`–`8.1.5` & docs)

Verified via `git diff --name-status ed4204f..018c0f7` (`35` code/config/migration/test/benchmark files):

| File | Action | Checkpoint & Purpose |
| --- | --- | --- |
| [packages/config/src/eligibility-policy.ts](packages/config/src/eligibility-policy.ts) | Created | `8.1.1` · Strict server-only `eligibilityPolicySchema`, market-scoped `policyVersion` assignment, `versionEligibilityPolicy`, `rollbackEligibilityPolicy`, `eligibilitySectionMaxMarkets = 64`, qualification schemas. |
| [packages/config/src/capabilities.ts](packages/config/src/capabilities.ts), [runtime.ts](packages/config/src/runtime.ts), [draft.ts](packages/config/src/draft.ts), [routes.ts](packages/config/src/routes.ts), [package.json](packages/config/package.json) | Modified | `8.1.1`–`8.1.3` · Registers `eligibility.adult-market`, `eligibility` runtime read/assessment/isolation, draft validation/versioning/redacted market diffs, `/api/eligibility` & `/api/eligibility/attestation` routes, `isAuthApiPath`, `./eligibility-policy` export. |
| [packages/config/tests/eligibility-fixture.ts](packages/config/tests/eligibility-fixture.ts), [eligibility.test.ts](packages/config/tests/eligibility.test.ts), [capabilities.test.ts](packages/config/tests/capabilities.test.ts) | Created / Modified | `8.1.1` · Multi-market synthetic fixtures and unit tests for contract bounds, per-market versioning, rollback non-revival, and isolation. |
| [packages/config/bench/eligibility.ts](packages/config/bench/eligibility.ts) | Created | `8.1.5` · Reproducible threshold-free CPU benchmarks (`2,000` warmup, `10,000` samples). |
| [scripts/boundaries.test.mjs](scripts/boundaries.test.mjs) | Modified | `8.1.1` · Prohibits client bundle leakage of `eligibility` config/qualification markers. |
| [packages/api-contract/src/eligibility.ts](packages/api-contract/src/eligibility.ts), [auth.ts](packages/api-contract/src/auth.ts), [governance.ts](packages/api-contract/src/governance.ts), [package.json](packages/api-contract/package.json) | Created / Modified | `8.1.2`, `8.1.3`, `8.1.5` · Strict eligibility oRPC/Zod contracts, `authIngress.eligibility` / `eligibilityBodyLimit` / `protected`, redacted `markets` diff schema on governance history/audit. |
| [packages/db/migrations/0006_eligibility.sql](packages/db/migrations/0006_eligibility.sql), [meta/_journal.json](packages/db/migrations/meta/_journal.json) | Created / Modified | `8.1.2` · `eligibility_events`, `resume_eligibility_runtime` NOLOGIN role, RLS, append-only triggers, `expiresAtMs` monotonicity, `eligibility_access` functions, `account-state` revocation triggers. |
| [packages/db/src/eligibility.ts](packages/db/src/eligibility.ts), [governance.ts](packages/db/src/governance.ts), [publication.ts](packages/db/src/publication.ts), [schema.ts](packages/db/src/schema.ts), [package.json](packages/db/package.json) | Created / Modified | `8.1.1`–`8.1.2` · `createEligibilityStore`, `withEligibleAccount` lock-ordered commit recheck, market-local governance history/diff (`CASE WHEN ... ? 'markets'`), `market-adult-eligibility` qualification locking, `./eligibility` export. |
| [packages/db/tests/eligibility.test.ts](packages/db/tests/eligibility.test.ts), [postgres.test.ts](packages/db/tests/postgres.test.ts), [governance.test.ts](packages/db/tests/governance.test.ts), [publication.test.ts](packages/db/tests/publication.test.ts) | Created / Modified | `8.1.2` · PostgreSQL migration replay, RLS/role isolation, inert legacy columns, deadlock/timeout rollback, `expiresAtMs` lock-wait rollback, cleanup of `0006` revocation trigger rows. |
| [packages/db/tests/eligibility-e2e.test.ts](packages/db/tests/eligibility-e2e.test.ts) | Created | `8.1.5` · Full `forwardAuth` + Fastify + PostgreSQL `16.16` E2E across all 7 scenarios, races, Fastify resource-lock `expiresAtMs` rollback, outbox, redacted telemetry, and PostgreSQL/Fastify benchmarks. |
| [apps/api/src/eligibility.ts](apps/api/src/eligibility.ts), [auth.ts](apps/api/src/auth.ts), [app.ts](apps/api/src/app.ts), [tests/eligibility.test.ts](apps/api/tests/eligibility.test.ts) | Created / Modified | `8.1.3`, `8.1.5` · Strict `/api/eligibility*` routes, `'protected'` mode + bucket isolation, buffered `GuardReply` post-commit response emission in `eligibilityGuard`, security/guard/CSRF/outage/telemetry tests. |
| [apps/marketing/src/auth-gateway.ts](apps/marketing/src/auth-gateway.ts), [tests/auth-gateway.test.ts](apps/marketing/tests/auth-gateway.test.ts) | Modified | `8.1.3` · Forwards `GET /api/eligibility` and `POST /api/eligibility/attestation` with cookie filtering, `authIngress.eligibility` CSRF enforcement, and strict response parsing. |
| [apps/web/src/eligibility.tsx](apps/web/src/eligibility.tsx), [auth.tsx](apps/web/src/auth.tsx), [tests/worker.test.ts](apps/web/tests/worker.test.ts) | Created / Modified | `8.1.4` · Closed `/app` `EligibilityGate` UI across all states with accessible candidate self-revocation (including failed `GET`), literal statement rendering, session race guards, Worker gating tests. |
| Reconciled docs & index updates | Modified | [8.1.md](docs/specs/commercial/part-c/08/8.1.md), [RS-002.md](docs/specs/v1.0/RS-002.md), [CONFIGURATION-COVERAGE.md](docs/v1.0/CONFIGURATION-COVERAGE.md), [IMPLEMENTATION-TICKETS.md](docs/v1.0/IMPLEMENTATION-TICKETS.md), [IMPLEMENTATION-READINESS.md](docs/v1.0/IMPLEMENTATION-READINESS.md), [COMMERCIAL-SAAS-INDEX.md](COMMERCIAL-SAAS-INDEX.md), [docs/specs/commercial/README.md](docs/specs/commercial/README.md), [README.md](README.md), `AGENT-HANDOFF.md`. |

---

## 4. Architectural decisions and rationale

- **RS-003 single configuration contract (`eligibility` + `privacy`):** Both `eligibility` (`RS-002`) and `privacy` (`RS-004`) live as optional strict sections inside `RuntimeSnapshot.policies` ([packages/config/src/runtime.ts](packages/config/src/runtime.ts)) with read-time isolation (`decodeRuntimeForRead`), server-assigned per-market `policyVersion`s, immutable qualification bindings, and zero local defaults or feature environment reads.
- **Immutable provenance separated from active market authority:** `eligibility_events` stores `publication_id` as immutable historical provenance alongside exact `market`, `policy_version`, `qualification_id`, and `statement_version`. Protected checks verify the **active** publication's market entry and qualification (`active_eligibility_snapshot` + `assessEligibilityRead`), so unrelated presentation/privacy publications preserve valid market eligibility without re-attestation, while market changes, removals, re-entries, or rollbacks assign fresh per-market `policyVersion`s and never revive prior evidence.
- **Buffered `GuardReply` + isolated `'protected'` CSRF/rate mode:** `eligibilityGuard` ([apps/api/src/eligibility.ts](apps/api/src/eligibility.ts)) runs through `authenticatedHandler(..., 'protected', ..., action)` (`authIngress.protected` default, isolated to `ingress`/`account` rate buckets) and buffers `reply.code().header().send()` until `withEligibleAccount` commit-boundary rechecks (`expiresAtMs`, qualification status, active publication, revocation) and PostgreSQL `COMMIT` succeed.
- **Policy-independent candidate self-revocation:** `POST /api/eligibility/attestation` (`action: 'revoke'`) and the UI revoke control never acquire configuration locks or read publication/qualification state, keeping candidate self-revocation operable in `eligible`, `stale_policy`, `market_unavailable`, `rate_limited`, `policy_unavailable`, and failed-`GET` states.
- **Test/development HTTP gate (`app.ts` & `server.ts`):** `createApi()` accepts `governance`, `privacy`, and `eligibility` only for `test` (`governance`) or `test`/`development` (`privacy`, `eligibility`). Standalone [apps/api/src/server.ts](apps/api/src/server.ts) remains intentionally unwired for runtime publication/privacy/eligibility pending hosted `RS-003`/`RS-022`/`RS-002` qualification.

---

## 5. Existing configuration contracts and critical invariants

1. **No local policy defaults, feature env reads, or client secrets:** Enforced by [scripts/boundaries.test.mjs](scripts/boundaries.test.mjs). Only `apps/api/src/server.ts`, `apps/api/scripts/migrate.ts`, and `packages/db/tests/settings.ts` may read `process.env`. Browser bundles in `apps/web/src/` exclude server config, DB, auth, and rate-limit modules plus `apps/web/prototype/`.
2. **Startup deployment validation ([packages/config/src/deployment.ts](packages/config/src/deployment.ts)):** Enforces loopback origins/DB locally and HTTPS + `sslmode=verify-full` + `.upstash.io` in hosted environments; forbids `AUTH_MODE=verification` in `production`.
3. **Consistent PostgreSQL lock order:** `resume-studio:configuration:<env>` advisory lock (exclusive for bootstrap/publish/rollback and qualification status/expiry transitions; shared for reads/attestation/protected checks; skipped on revocation) -> `accounts` -> `auth_identities` -> per-account eligibility (`resume-studio:eligibility:<accountId>`) / consent (`resume-studio:privacy:consent:<accountId>`) advisory locks -> sorted qualification rows (`FOR SHARE`) -> protected resource locks. Never invert this order.
4. **Eligibility & privacy invariants:** `self-attestation` is never represented as independent age verification; market codes are policy scopes only (never residence/nationality/billing/seller jurisdiction; `64`-market bound changed only by reviewed schema revision); legacy `accounts.market`/`accounts.adult_attested_at` are inert; `0` production markets are approved; optional analytics consent (`admitOptionalAnalytics` / `privacyStore.admit`) never gates identity, eligibility, recovery, deletion, or checkout; identity, setup, privacy withdrawal, recovery, and deletion routes stay ungated by eligibility.

---

## 6. Test commands, actual results, and verification evidence

Executed on **21 December 2026** on commit `018c0f7b00d3f151dee437c2d24aa415eadc7d9364e287cd8ee831f89ffbc07c` (`11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz` `x86_64`, Node `v22.24.0`, `pnpm 10.33.4`, disposable PostgreSQL `16.16` on `127.0.0.1:54329` / `resume_test`):

| Check | Command | Actual result |
| --- | --- | --- |
| Workspace typecheck, unit/boundary tests & builds | `pnpm check` | **Passed** (`9/9` typecheck targets, `65/65` tests: `marketing` 4, `auth` 8, `rezi-resume-editor` 8, `web` 5, `config` 29, `api` 9, `scripts/boundaries.test.mjs` 2; `4/4` builds; `0` fail, `0` skipped). |
| PostgreSQL migration, RLS, concurrency, E2E & regression suite | `TEST_DATABASE_URL="postgresql://postgres:fixture@127.0.0.1:54329/resume_test" pnpm --filter @resume-studio/db test:postgres` | **Passed** (`32/32` tests pass across `eligibility-e2e.test.ts`, `eligibility.test.ts`, `governance.test.ts`, `postgres.test.ts`, `privacy.test.ts`, `publication.test.ts`; `0` fail, `0` skipped). |
| Production dependency audit | `pnpm audit --prod --json` | **Passed** (`0` advisories across `579` production dependencies). |
| Remote GitHub Actions CI (`V1.0 verification`) | [`gh run watch 50871129297`](https://github.com/Neumaan/reziai/actions/runs/50871129297) | **Passed (`success`)** in `2m44s` on commit `018c0f7b00d3f151dee437c2d24aa415eadc7d9364e287cd8ee831f89ffbc07c` (`ubuntu-latest`, `postgres:16.16`, `GIT_DEFAULT_HASH=sha256`, `pnpm install --frozen-lockfile`, `pnpm check`, `test:postgres`). Pushing this reconciliation commit triggers a subsequent docs-verification CI run tracked in [`#189`](https://github.com/Neumaan/reziai/issues/189). |
| Mocked-API built-Worker Chromium + `axe-core` UI check | `node /tmp/rezi-toolchain/verify-eligibility-browser.mjs` (out-of-repo; Brave `159.1.101.63`, `axe-core` `4.14.1`, `1440×900` & `390×844`) | **Passed** (`14/14` state checks across `attestation_required`, `stale_policy_reload`, `eligible`, `market_unavailable`, `rate_limited`, `policy_unavailable`, `error_get_failed_with_revoke`, plus session-switch race; `0` WCAG 2a/2aa violations, `0` mobile horizontal overflow). |
| Live Worker + `forwardAuth` + Fastify + PostgreSQL `16.16` Chromium Scenario 7 | `TEST_DATABASE_URL=... node --disable-warning=ExperimentalWarning /tmp/rezi-toolchain/verify-eligibility-live-browser.mjs` (out-of-repo) | **Passed** (`live_stale_policy` `1440×900`, `live_eligible` `1440×900`, `live_policy_unavailable_with_revoke` `390×844`; `0` `axe-core` violations; confirmed UI `Revoke self-attestation` persisted `decision: 'revoked'`, `origin: 'candidate'`, `market: null` into `public.eligibility_events`). |
| Eligibility configuration CPU benchmark (`2,000` warmups, `10,000` samples, `0` errors) | `node packages/config/bench/eligibility.ts` | **Passed** (no thresholds): parse 2 mkts `6.59/9.64/15.98 µs`; parse 64 mkts `166.52/217.25/284.07 µs`; scoped read 2 mkts `63.47/82/115.08 µs`; assessment 64 mkts `1770.88/2184.84/2373.16 µs`; valid draft `66.94/83.51/104.28 µs`; reject 65-mkt draft `69.52/80.02/101.02 µs`; version 2 mkts `0.61/0.98/1.14 µs`; rollback re-version `0.51/0.58/0.81 µs`. |
| Eligibility PostgreSQL & Fastify loopback benchmarks | `eligibility-e2e.test.ts` diagnostics via `test:postgres` | **Passed** (no thresholds, ms): PG view eligible (`n=100`) `5.95/7.16/10.49`; PG view unattested (`n=100`) `5.46/7.51/10.40`; PG guard (`n=100`) `5.60/9.77/13.63`; PG attest (`n=40`) `4.89/5.78/5.85`; PG revoke (`n=40`) `2.85/3.93/4.10`; PG mixed contention (`n=64, c=16`) `34.67/75.56/84.58`; Fastify GET (`n=50`) `18.97/22.42/24.38`; Fastify attest (`n=30`) `19.03/24.40/26.51`; Fastify revoke (`n=30`) `16.17/18.53/24.19`. |

Retained prior baselines unchanged cleanly inside `pnpm check` & `test:postgres`: `RS-004 Topic 15.1` benchmarks (`packages/config/bench/privacy.ts`), `RS-003 Topic 4.3` benchmarks (`packages/config/bench/runtime.ts`), and `RS-022 Topic 7.4` contention harness.

---

## 7. Incomplete implementations and unresolved blockers

- **Remaining RS-002 / RS-004 / RS-005–RS-021 implementation work:**
  - `RS-004` remaining topics: [**Topic 3.2** · Policy versioning, acceptance records and change notices](docs/specs/commercial/part-a/03/3.2.md) (`#35`), public `/privacy` / `/terms` / `/help`, candidate support intake + attachments, rights request workflow (`15.3`), retention/erasure (`15.2`, `RS-018`), AI disclosures (`RS-013`), analytics exporters (`RS-021`).
  - `RS-005` (`#5` · Checkout, 30-day pass, Dodo provider events/reconciliation, seller cutover): next major commerce slice after `Topic 3.2` decision/spec (note: rolling back/changing catalog+seller later requires extending `packages/db/src/governance.ts` + `packages/config` beyond the current immutable `catalog.id` rollback guard!).
  - `RS-006`–`RS-021`: Not yet started beyond shared config/foundation/prototype (`apps/web/prototype`).
  - Standalone `apps/api/src/server.ts`: Still wires `identity` (`verificationRuntimeFixture`) only; does not instantiate PostgreSQL `governance`, `privacy`, or `eligibility` routes pending hosted qualification.
- **External & qualification blockers (keep open):** Hosted environments/secrets (Infisical, Cloudflare, Render, Neon/Postgres, Clerk, Upstash, Dodo, AI, R2, PostHog, Inngest, Brevo), legal notice/market/age/self-attestation copy & approvals (`0` production markets qualified), KYC-verified India seller + INR settlement route, independent 60-case public/paid ATS evaluations, multilingual export matrix, and release-owner sign-off.

---

## 8. Known bugs, risks, and technical debt

- **Catalog rollback guard ahead of RS-005:** `packages/db/src/governance.ts` still requires `next.source.catalog.id === state.published.source.catalog.id` on ordinary rollback; `RS-005` seller cutover & catalog transition will need dedicated `withCurrentOwner` / seller-transition authorization without weakening ordinary rollback protections.
- **Standalone server startup (`apps/api/src/server.ts`):** Still uses `verificationRuntimeFixture`; never deploy for live governance, privacy, or eligibility until published PostgreSQL runtime wiring and hosted qualification complete.
- **Prototype chunk-size warning:** `rezi-resume-editor` retains its baseline Vite >500 kB PDF chunk warning (`1,738.13 kB`).
- **Ephemeral `/tmp/rezi-toolchain` host tools:** Local PostgreSQL `16.16` and `/tmp/rezi-toolchain/{verify-eligibility-browser.mjs,verify-eligibility-live-browser.mjs}` live under `/tmp` outside git and do not persist across host `/tmp` wipes. Fresh sessions can inspect `.github/workflows/ci.yml` or provision disposable PostgreSQL `16.x` via `TEST_DATABASE_URL`.

---

## 9. Pending external integrations and qualification requirements

1. Hosted Infisical secrets, branch protections, isolated staging/production Worker & Render bindings (`RS-001`, `#1`, `4.2`).
2. Live Clerk instance qualification (`AUTH_MODE=verification` dev/staging, invite-only mode, JWT/latency/quotas) and Upstash Redis capacity/cost (`RS-002`, `#2`, `#75`).
3. Market-specific production qualification inputs (`RS-002` `8.1`): approved market code(s), legal minimum adult age(s), approved attestation statement copy/version, immutable per-market qualification reference, qualification lifecycle feeds, and legal confirmation of self-attestation suitability per market (`0` production markets approved now).
4. Hosted C5 publication/first-activation, `RS-022` founder/release-owner assignments, and hosted C6 distributed cache delivery (`RS-003` `#3`, `RS-022` `#22`).
5. Approved legal notices, policy versioning rules, retention periods, and processor agreements (`RS-004` `#4`, `Part A Section 3`).
6. India founder seller KYC, Dodo sandbox/live checkout & refund reconciliation, INR bank route (`RS-005` `#5`, `12.6`).
7. Independent 60-case ATS reviews (`RS-007`, `RS-014`), AI prompt/route qualification (`RS-013`, `RS-015`), GitHub analysis (`RS-016`), multilingual PDF/DOCX (`RS-017`), ZIP benchmarks (`RS-019`), and hosted DR drills (`RS-020`).

---

## 10. Security, privacy, and production activation restrictions

- **Zero credentials/tokens/secrets in repo or handoff.** Keep `CLERK_SECRET_KEY`, `AUTH_GATEWAY_SECRET`, `UPSTASH_REDIS_REST_TOKEN`, `DATABASE_URL`, and Dodo/AI keys strictly server-side.
- **No production market activation:** `RS-002` production eligibility qualification loader is absent by design (`0` production admissions); synthetic fixtures reject `production` and `staging`.
- **Mandatory code-enforced boundaries:** Preserved `eligibilityGuard` post-commit buffered response emission, `'protected'` CSRF/rate isolation, independent policy-free candidate self-revocation, inert legacy `accounts.market`/`accounts.adult_attested_at` columns, privacy withdrawal availability during policy/eligibility outages, and zero checkout/entitlement activation without future approved `RS-005` + seller-cutover contracts.

---

## 11. Exact next task (recommended — await explicit approval before starting)

**Recommended next dependency-ready individual commercial topic:** [**RS-004 Topic 3.2 · Policy versioning, acceptance records and change notices**](docs/specs/commercial/part-a/03/3.2.md) (GitHub [`#35`](https://github.com/Neumaan/reziai/issues/35), under [`#4`](https://github.com/Neumaan/reziai/issues/4)).

- **Dependency-graph rationale ([V1.0.md](V1.0.md#v10-review-order)):**
  - `Topic 3.2` (`RS-004`) depends solely on **`RS-002` + `RS-003`**, both now locally + CI verified (`018c0f7`, `50871129297`).
  - `RS-005` (`#5`, including skeleton topics `12.1` `#117`, `12.6`, `6.6`, `7.3`) explicitly depends on **`RS-002` + `RS-003` + `RS-004`**, and the approved architectural scope rule preserves purchase policy acceptance under **`RS-004 Topic 3.2`** so missing required acceptance can **never** authorize real purchases.
  - Authoring and approving `Topic 3.2` first gives `RS-005` checkout a real, versioned server-side policy-acceptance & change-notice contract inside RS-003 + PostgreSQL without speculative checkout shims. (Note: `RS-004 Topic 3.2` is currently a `To specify` skeleton — follow the specification-first workflow: inspect `RS-003`, `RS-004`, `RS-005`, draft bounded specification + checkpoints in `3.2.md`, run technical review, and **wait for explicit product-owner approval** before writing code.)
- **Dependencies:** Locally verified `RS-001` (`#1`), `RS-002 Topic 8.1` (`#2`, `#75`), `RS-003 Topic 4.3` (`#3`, `#42`), `RS-022 Topic 7.4` (`#22`, `#70`), and `RS-004 Topic 15.1` (`#4`, `#129`). Hosted legal copy, processor approvals, and production activation remain open external gates.
- **Explicit exclusions:** Do **NOT** begin `RS-005` checkout/payment/Dodo implementation or consolidate commercial topics while specifying `Topic 3.2`; do not invent legal notice wording or accept real payments.

---

## 12. Recommended implementation sequence & validation procedure

1. **Await explicit user/PO approval** to initiate the specification cycle for **`RS-004 Topic 3.2`** (`#35`) (or another user-chosen topic if redirected).
2. Read `AGENTS.md`, `docs/specs/v1.0/RS-003.md`, `docs/specs/v1.0/RS-004.md`, `docs/v1.0/CONFIGURATION-COVERAGE.md#rs-004`, `docs/specs/v1.0/RS-005.md`, `docs/specs/commercial/part-a/03/3.2.md`, and `issues/189` + `issues/35` before drafting.
3. Follow the `commercial` delivery loop (`docs/specs/commercial/README.md`): author bounded spec + checkpoints in `3.2.md`, surface only unresolved scope/contract decisions, push approved spec baseline first, then implement checkpoints sequentially with full tests (`pnpm check`, disposable PostgreSQL 16 `test:postgres`, headless browser/`axe-core` for any new/changed UI, threshold-free benchmarks, `pnpm audit --prod --json`, and remote GitHub Actions `V1.0 verification`).

---

## 13. Important local environment context

- **Node & pnpm toolchain:** Node `v22.24.0` at `/home/oem/.nvm/versions/node/v22.24.0/bin`; `pnpm 10.33.4` via corepack.
- **Disposable local verification harness (`host /tmp`, non-repo):** `/tmp/rezi-toolchain/` currently holds extracted PostgreSQL `16.16` (listening on `127.0.0.1:54329`, database `resume_test`), `axe-core@4.14.1`, and `verify-eligibility-{browser,live-browser}.mjs` (`Brave Browser 159.1.101.63`). These `/tmp` artifacts are ephemeral per host restart; CI always runs against fresh `postgres:16.16`.
- **GitHub authentication:** `gh auth status` is active under account `Bijewar` with push access to `https://github.com/Neumaan/reziai.git` (`v1-development-handoff`). Note `gh issue view --comments` may fail in older `gh` CLI GraphQL builds — inspect `gh issue view <n> --json number,title,state,labels,body` instead.
