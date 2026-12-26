# PR #219 remediation cycle — durable progress record

Head under remediation: `a33dca5` (reviewed), baseline `da92294`, branch `glm/rs005-topic-12-1-3`.

## Root-cause map (from audit references + spec 12.1 + SQL 0012)

- **P1-1 unauthorized HTTP scope**: `apps/api/src/commerce.ts` registers GET `/api/commerce/offer` + `/api/commerce/pass`
  (routes.ts:23-24,44; app.ts:19-44,144-146; runtime-server.ts:218-219 passes `commerceAccountRoutes`;
  api-contract commerce.ts:159-166 route wrappers). Issue #207 exclusions: "public HTTP endpoints (12.1.4)".
  Fix: delete `apps/api/src/commerce.ts`, the app/runtime wiring, the two route keys + `isAuthApiPath` entries,
  and the `commerceOfferContract`/`commercePassContract` route wrappers; keep store methods + data contracts.
- **P1-2 outcome mapping**: `packages/db/src/commerce.ts:35-56` `admissionStatuses` lacks Gate 1 vocabulary
  (`acceptance_required`, `eligibility_required`, `market_unavailable`, `policy_unavailable`, `scope_unavailable`,
  `scope_mismatch`, `setup_required`); `admit_checkout` emits verifier outcomes verbatim (0012:1058-1064, 1455-1462)
  → unknown SQL outcomes currently map to `commerce_unavailable` (fail-closed but NOT typed); `activationStatuses`
  lacks `active_pass` (0012:1458). Policy admission precedent (policy.ts:413-425) maps `setup_required`→`access_denied`,
  `unavailable`→unavailable. Store must map: Gate 1 typed outcomes preserved; `setup_required`→`access_denied`;
  `unavailable`→`commerce_unavailable`; `active_pass` in activation; UUID pre-validation (invalid_request, not 22P02
  infrastructure failure); bigint canonical/positive validation; fail-closed on unknown outcomes/rows/cardinality.
- **P1-3 PDE parity**: `transact` in db/commerce.ts:190-212 preserves `ProtectedDomainError` but the store's public
  entry points expose no `isDomainError`-style hook (policy.ts:643-730 `withPurchaseAdmission(..., options)` has
  `isDomainError`); entry points can't round-trip PDE for admission/activation composition parity. Align by exposing
  the same optional domain-error predicate on `admitCheckout`/`activatePass`/`revokePass`/`restorePass`/resolution/read.
- **P1-4 coverage**: entrypoints test swallows replay outcome (`.then(receipt, () => undefined)` + `if (replayed)`,
  lines 413-421) instead of asserting the exact expected outcome; composition test has vacuous
  `providerCalls >= 0` (line 464). Derivation from SQL: same-request-id replay is NOT replayable — `checkouts`
  unique `(account_id, request_id)` (0012:96) + account-wide pending recheck (step 6) → second admission with the
  SAME request_id still passes step 6? No — the pending checkout exists (account-wide), so it must reject
  `pending_checkout`; a fresh request_id rejects `pending_checkout` too. The correct expected behavior for a
  same-request re-admission: `pending_checkout` typed denial with zero new rows (count stays 1). No spec
  contradiction found: spec §1.4.10 step 6 account-wide recheck is authoritative; no "idempotent replay" exists for
  admission in the SQL contract (idempotency exists only for activation per payment and restoration per resolution event).
- **P2 lifecycle**: both new tests create roles/logins/databases BEFORE registering `t.after` teardown
  (composition 52-88, entrypoints 47-98); setup failure between provisioning and teardown registration leaks
  resources; teardown registered only after `migrateDatabase`. Fix: register teardown FIRST with
  partial-resource tracking; close before drop; repeated-execution leak check.
- **P3 docs**: CONFIGURATION-COVERAGE.md:22 + IMPLEMENTATION-TICKETS.md:153 + AGENT-HANDOFF.md:3 still describe
  the removed endpoints and "101/101" statuses; update to reflect remediated state (endpoint removal, new counts).

## Sequence

1. P1-1 endpoint removal (apps/api + config routes + api-contract route wrappers + composition-test HTTP assertions).
2. P1-2+P1-3 store mapping + PDE parity in packages/db/src/commerce.ts.
3. P1-4 tests: rewrite entrypoints coverage matrix + composition store-level coverage; negative-control mutation run.
4. P2 lifecycle in both tests.
5. P3 docs.
6. Full verification + push.

## Completed findings

- (none yet; cycle in progress)

## Outstanding tests / verification

- db suite (test:postgres), pnpm check, boundaries, browser, exact-head CI.

## Exact commits

- (pending first push)
