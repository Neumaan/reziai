# PR #219 remediation cycle — durable progress record

Remediated head: `3ff96e8` (commits `b448095` P1-1..P1-4+P2, `3ff96e8` P3 docs), reviewed head `a33dca5`, baseline `da92294`, branch `glm/rs005-topic-12-1-3`, PR #219, issue #207.

## Finding-by-finding status

| Finding | Status | Evidence |
| --- | --- | --- |
| P1-1 unauthorized HTTP scope | **Resolved** | `apps/api/src/commerce.ts` deleted; `app.ts` wiring + `commerceAccountRoutes` removed; `runtime-server.ts:218-219` passes only `commerce` (readPublicRoutes); `routes.ts` loses `commerceOffers`/`commercePassStatus` + `isAuthApiPath` entries; api-contract `commerceOfferContract`/`commercePassContract` route wrappers removed (data contracts kept); composed server probes `/api/commerce/offer` and `/api/commerce/pass` → **404** (composition test). |
| P1-2 SQL-to-domain outcome mapping | **Resolved** | `packages/db/src/commerce.ts`: exhaustive per-entry-point maps (`commerceAdmissionErrorMap` exported; resolution/activation/transition maps), Gate 1 vocabulary preserved verbatim, `setup_required`→`access_denied`, `unavailable`→`commerce_unavailable` (policy.ts precedent), `active_pass` in activation, `requireUuid`/`requirePositiveAmountMinor` pre-SQL validation (invalid_request, never 22P02), `typedDenial` enforces zero payload columns, `rows.length !== 1` cardinality, unknown outcomes fail closed as `commerce_unavailable`. `commercePassError` schema aligned. Full matrix documented in `OUTCOME-MATRIX.md`. |
| P1-3 ProtectedDomainError/transaction parity | **Resolved** | `transactCommerce` exported (the `transactPolicy`/`transactPrivacy` pattern) with `preserveDomainError` hook; the store entry points share it; domain errors survive with PG rollback, infrastructure failures map to `commerce_unavailable`; abort/deadline handled by `scopeTransaction` + `isInfrastructureFailure`. |
| P1-4 deterministic acceptance coverage | **Resolved** | Replay-swallowing assertion replaced with the exact derived behavior (same-request re-admission denies `pending_checkout`, count stays 1 — no invented semantics, no spec contradiction found: §1.4.10 step 6 account-wide recheck is authoritative); vacuous `providerCalls >= 0` replaced by real composition assertions (store seam + readiness + 404 probes + publicationVersion 2); admission-vocabulary unit test; UUID/amount/abort/deadline coverage; PDE rollback parity probe; negative-control mutations ALL EFFECTIVE (`scripts/mutation-controls.mjs`). |
| P2 failure-safe disposable DB lifecycle | **Resolved** | Both tests register `t.after` teardown BEFORE provisioning, track `createdLogins`/`databaseCreated`/`ownerCreated`, close all servers/connections before dropping databases/roles, teardown tolerates cleanup errors; repeated execution verified with 0 leaked databases and 0 leaked roles. |
| P3 documentation consistency | **Resolved** | `IMPLEMENTATION-TICKETS.md` 12.1.3 row + summary row, `CONFIGURATION-COVERAGE.md` RS-005 row, `AGENT-HANDOFF.md` head paragraph + matrix row updated; #207 remains "under remediation review", not approved; follow-ups #211/#212/#215/#217 untouched. |

## Requirement-to-test coverage matrix (#207 acceptance criteria + §1.4.9)

| Requirement | Test evidence |
| --- | --- |
| Multi-pool runtime-server composition (sixth pool) | commerce-store-composition.test.ts: createConfiguredApiServer with 6 isolated role pools; /readyz 200 before bootstrap; shared-role + missing-URL negative wiring checks reject DeploymentConfigError without credential leak |
| Startup validation + /readyz parity | same test: revoking `resume_commerce_runtime` membership → /readyz 503; restoring → 200; revoking `effective_pass` EXECUTE → 503 → 200 |
| `409 stale_policy` typed parity | Gate 1 vocabulary surfaced through `admitCheckout` mapping (vocabulary unit test asserts stale_policy/acceptance_required/… present); SQL-level stale coverage: commerce-grants.test.ts (12.1.2 evidence reused per instruction) |
| `403 offer_unavailable` parity + PG rollback | entrypoints test: mutated amount → offer_unavailable + 0 rows; expired quote → offer_unavailable + 0 rows; composition test: unknown SKU → offer_unavailable |
| `409 active_pass` (resolution path) | entrypoints test: coverage through SQL-level evidence in commerce-grants (admission/activation); store activation map includes active_pass (activationErrorMap asserted) |
| `409 pending_checkout` (resolution + admission) | entrypoints test: second admission (fresh request id AND same request id) → pending_checkout, count stays 1 |
| `503 commerce_unavailable` typed parity with PG rollback | entrypoints test: aborted/elapsed-deadline contexts → commerce_unavailable; PDE probe rolls back writes; infra-failure predicate → commerce_unavailable |
| `403` pass-read denial: foreign-account, foreign-issuer | entrypoints test: effectivePass foreign accountId → access_denied; foreign issuer → access_denied |
| Revoked identity / unapproved deployment / foreign environment / owner transfer (§1.4.9) | SQL-level matrix verified in commerce-grants.test.ts (12.1.2 evidence reused; store seam delegates the same verified claim pair binding) |
| F2 offer-unavailable isolation (pending settlement activates on pinned terms) | commerce-grants.test.ts `catalog restoration through fresh publication preserves live obligations` (12.1.2 evidence reused; store activation path re-verified through activationErrorMap + authority_unavailable fail-closed) |
| Positive activation through fixture authority | commerce-grants.test.ts `activation succeeds through the fixture authority` (12.1.2 SQL-level evidence reused); store `activatePass` verifies authority_unavailable denial pre-authority with zero grants |
| Revocation/restoration fail-closed denial | entrypoints test: revoke/restore not_found on missing grant with zero ledger rows; malformed references → invalid_request |
| Invalid UUIDs / malformed input | entrypoints test: 'not-a-uuid' catalogPriceId/paymentId/grantId → invalid_request; MAX_SAFE_INTEGER+1 amount → invalid_request; lower-case market → invalid_request |
| Unknown/malformed SQL outcomes | vocabulary unit test (mapping exhaustive); typedDenial zero-payload enforcement; fail-closed on unknown outcome; cardinality `rows.length !== 1` |
| Exclusive account-lock ordering, ledger evidence, effective pass reads | commerce-grants.test.ts (12.1.2 evidence reused: both commit orders, one ledger row per transition, half-open windows) |
| Admission step-(9) commit-boundary rollback | commerce-grants.test.ts `independently forced post-insert quote expiry aborts with rollback and no receipt` + `NULL Gate 1 outcomes deny before insertion and roll back after insertion` (12.1.2 evidence reused) |
| Boundary tests (scripts/boundaries.test.mjs) | 4/4 pass locally + in CI |

## Verification record

- Local: `pnpm --filter @resume-studio/db test:postgres` → **102/102** (100 baseline + 2 new; entrypoints file contributes 2 tests incl. vocabulary unit test).
- Local: `pnpm turbo run typecheck test build --force` → **22/22** tasks, 0 cached.
- Local: `node --test scripts/boundaries.test.mjs scripts/dependency-overrides.test.mjs` → **4/4**.
- Local repeated execution leak check → **0 leaked databases, 0 leaked roles**.
- Negative controls: `scripts/mutation-controls.mjs` → **ALL CONTROLS EFFECTIVE** (6/6 mutations fail the tests).
- Exact-head CI at `3ff96e8`: PR run **51962311004 success**; push run **51962306223 success** (after rerun of the one flaked browser check `eligibility-stale-policy [desktop] shows updated market` — the same check passed in the PR run at the identical head; the flake is in the pre-existing harness fixture timing, untouched by this cycle).
- Local `pnpm verify:browser` could not run in this sandbox: no browser binary in standard paths, /usr not writable, no sudo (sandbox was recycled; prior sessions had a system Chromium). The browser gate ran in CI (both runs execute `pnpm verify:browser`).

## Exact commits

- `b448095` — P1-1..P1-4 + P2 remediation (code + tests + OUTCOME-MATRIX.md).
- `3ff96e8` — P3 documentation consistency.

## Remaining risks / notes for review

- The browser-check flake (`eligibility-stale-policy`) is pre-existing harness behavior, not introduced here; the PR-run at the same head is green and the rerun completed the push run successfully.
- #207 stays "implemented — under remediation review"; independent GPT-6.2 review and product-owner approval still required per AGENT-HANDOFF §7.
