# Checkpoint 12.1.3 remediation evidence

PR [#219](https://github.com/Neumaan/reziai/pull/219) implements checkpoint [#207](https://github.com/Neumaan/reziai/issues/207) against development baseline `da92294`. This remediation follows the independent review at `b1b71c2`. Independent code review and product-owner merge approval remain pending.

| Review item | Acceptance evidence |
| --- | --- |
| Store boundary and transactions | The six lifecycle methods use the sixth pool and preserve the approved SQL ABI. The malformed-result test sends real PostgreSQL denial rows carrying fields, empty views carrying fields, a foreign-account effective row, an unknown status and zero/multiple rows. Invalid actor UUIDs reject asynchronously. Outcome maps are frozen. A savepoint cannot release a receipt. PostgreSQL failure, abort and expiry override a concurrent protected domain error and roll back writes. [Store tests](packages/db/tests/commerce-store-entrypoints.test.ts) |
| Gate 1, Gate 2 and pass reads | The store tests exercise applicable Gate 1 denials and verify the full defensive mapping. Same-request and new-request admission both deny while pending. Two independently admitted, witnessed payments wait for the exclusive account lock before payment locks, then produce one grant and one ledger event. Exact replay returns the original receipt and rejects expired evidence. Both resolution and admission enforce the active pass. Legal invalidation blocks new purchases after fresh acceptance while a previously pending checkout settles on its pinned terms. [Store tests](packages/db/tests/commerce-store-entrypoints.test.ts) |
| Admission rollback | A test-only post-insert offer probe and a separate deferred commit failure each record that the boundary was reached. Both yield `commerce_unavailable`, zero durable checkouts and no success receipt. [Store tests](packages/db/tests/commerce-store-entrypoints.test.ts) |
| Authority and deployment | The store denies unresolvable or revoked identity, foreign account or issuer, unconsumed or revoked deployment, and cross-environment reads even from a second authorized environment. An actual restricted owner-transfer command preserves deployment continuity. Existing-grant revoke and restore deny without changing the ledger. [Store tests](packages/db/tests/commerce-store-entrypoints.test.ts) |
| Composition and fixture lifecycle | Six-pool composition covers startup and readiness grants, the absent checkout/pass HTTP surface and zero identity-provider calls. Shared teardown tracks partial resources, closes connections before dropping objects and surfaces errors. A real duplicate-database provisioning failure proves role and cluster-pool cleanup. [Composition tests](packages/db/tests/commerce-store-composition.test.ts) |
| Browser verification race | The initial stale-policy desktop failure is tracked separately. Checkpoint follow-ups #211, #212, #215 and #217 remain open. [#220](https://github.com/Neumaan/reziai/issues/220) |

## Reproducible regression controls

With `TEST_DATABASE_URL` pointing to a disposable PostgreSQL cluster and the lockfile dependencies available in the pnpm store, run `node scripts/mutation-controls.mjs`. The runner checks out a detached temporary worktree, installs the pinned dependencies offline, runs a clean baseline, applies one control at a time and requires the named behavioral assertion to fail. [Runner](scripts/mutation-controls.mjs)

| Control | Expected assertion |
| --- | --- |
| Accept a denial carrying pass fields | `denial with pass fields` |
| Accept an effective row for another account | `effective result for another account` |
| Prefer the domain error during abort | `abort overrides ProtectedDomainError` |
| Return the wrong stale-policy status | `material publication requires new acceptance` |
| Return the wrong competing-activation status | `the competing payment must fail as active_pass` |
| Skip the final offer probe | `final offer probe must reject admission after INSERT` |

The historical migrations and the deployed `0012` remain byte-identical to `da92294`. Positive settlement uses the existing #206 test-only authority readers in owner-controlled disposable databases. Successful revocation and restoration require the downstream authority integrations.

## Verification record

- Application commit `78707aa` passed `pnpm check`, the production dependency audit, browser verification (34/34), and PostgreSQL 16 integration (115/115). The six mutation controls reached their intended assertions.
- The two store suites passed twice (16/16 each). The disposable cluster showed zero fixture databases, generated roles or tracked cluster sessions after teardown.
- PR and push CI are recorded on [PR #219](https://github.com/Neumaan/reziai/pull/219).

## Checkpoint 12.1.4 verification record

| Finding at `70c1f15` | Remediation and evidence |
| --- | --- |
| Pending checkout missing from pass status | Forward migration `0013` adds the restricted `read_pass_status` projection. The existing `effective_pass` input, result and grants remain intact. The API reports coverage plus `pendingCheckout` from one statement snapshot. PostgreSQL HTTP tests exercise quote expiry, effective and expired passes with pending checkout, concurrent settlement, terminal resolution, account and environment isolation, and pinned terms across republication. [Migration](packages/db/migrations/0013_pass_status.sql) · [HTTP tests](packages/db/tests/commerce-api.test.ts) |
| Unauthorized deployment mapped to 503 | The pass handler returns `403 access_denied` for missing consumed evidence and for an explicitly revoked deployment. The original publication checks still apply. A real database permission failure produces `503 unavailable` through both the API and gateway. [HTTP tests](packages/db/tests/commerce-api.test.ts) |
| API forwarded undocumented domain errors | The API and gateway share a status-to-HTTP mapping. Valid typed denials pass through. Unrecognized statuses and mismatched HTTP codes yield a redacted 503. [API tests](apps/api/tests/commerce.test.ts) · [Gateway tests](apps/marketing/tests/auth-gateway.test.ts) |

The read supplies checkout state for Journey 1.3. Gate 1 retains admission authority. Migrations `0000`–`0012` are byte-identical to `eb9307e`. The existing disposable #206 fixture supplies the only positive settlement evidence. Local runtime restrictions and follow-ups [#211](https://github.com/Neumaan/reziai/issues/211), [#212](https://github.com/Neumaan/reziai/issues/212), [#215](https://github.com/Neumaan/reziai/issues/215), [#217](https://github.com/Neumaan/reziai/issues/217) and [#220](https://github.com/Neumaan/reziai/issues/220) remain in force. [Exact-head CI](https://github.com/Neumaan/reziai/pull/222/checks)


## Checkpoint 12.1.5 verification record

Implementation branch `glm/rs005-topic-12-1-5` (baseline `8dcac76`): the five follow-ups plus the lifecycle, race-matrix and benchmark coverage of [#209](https://github.com/Neumaan/reziai/issues/209). Independent review, product-owner merge approval and post-merge gates remain pending.

| Item | Acceptance evidence |
| --- | --- |
| #211 route expiry during lock waits | `commerce-offers.test.ts` registers a route whose qualification evidence carries `expiresAtMs`, parks the projector on the merchant row inside `assert_registry_route`, and lets the shared server clock pass the expiry before release (the holder rolls back, so the parked wait completes without re-evaluating the assertion — the projector's post-wait clock read is the only freshness gate). The projection denies. Mutation control `Projector clock freshness` hoists the `publication.ts` clock read above the waits and must fail the named assertion. |
| #212 bounded fixture acquisition | The test latch carries a deadline and holder-failure propagation; `rowHold` waiters reject with the holder's error, the failed transaction rolls back (its row lock is immediately re-acquirable), and `held` keeps the failure observable. Mutation control `Fixture holder failure propagation` removes the propagation and must fail the named assertion. |
| #217 trace UUID collision | `eligibility-r2.test.ts` asserts the `trace` UUID format separately and runs the credential/port leak regex over the remaining response fields only; a random UUID hex substring can never trip the port check. |
| #215 late material banner | `verify-browser.mjs` waits (bounded) for the refreshed `[data-policy-banner-kind="material-required"]` banner before the non-dismissibility assertions; the scenario server delivers the post-409 `/api/policy` reload late by design, so every run tolerates late appearance. A one-off mutated run (banner never appears) fails the check. |
| #220 refreshed-market race | `verify-browser.mjs` keeps the stale-notice assertion separate, waits (bounded) for the refreshed `#elig-market-CA` option after the delayed post-409 `/api/eligibility` reload, and a one-off mutated run (replacement market never served) fails the check. All 34/34 browser checks pass locally. |
| Lifecycle E2E | `commerce-lifecycle.test.ts`: purchase → activation through the fixture settlement authority → account-wide blocked second purchase → exact half-open expiry boundary at `now() = ends_at` → repeat purchase on the current catalog requiring the fresh Gate 1 acceptance after the material legal change; pinning across publication and same-catalog rollback (settlement completes on the original pinned row) with catalog-changing rollback denied; offer restoration through fresh publication; concurrent revoke/restore against a new purchase under the held exclusive `#2` lock (typed fail-closed denials, zero grant/ledger changes, admission proceeds); and mixed concurrent load completing deadlock-free with aggregate-deterministic outcomes and exact I8 ledger counts. |
| Benchmarks | `commerce-benchmarks.test.ts` (PG16 store + Fastify loopback, threshold-free): `resolveCatalogPrice` 100×c1, `readPublicOffers` 100×c1, `admitCheckout` 30×c1, `activatePass` 29×c1 (fixture authority, distinct accounts), `readPassStatus` 50×c1, `effectivePass` 50×c1, `GET /api/commerce/offers` 50×c1, `GET /api/commerce/pass` 50×c1, offers contention 48×c16. `packages/config/bench/commerce-offers.ts` (CPU, 2k warmup / 10k samples): commerce policy parse 1/64 offers, offers-section parse, binding resolution 1/64 offers, scoped runtime read with commerce, public projection parse/rejection. |
| Mutation controls | `node scripts/mutation-controls.mjs` at the exact implementation head: baseline pass plus all eight controls reaching their intended assertions (the six prior controls plus the two new #211/#212 controls). The runner now accepts both the Node 22 structured failure detail and the Node 24 failure header. |
| Verification gates | Local: `pnpm turbo run typecheck test build --force` 22/22 tasks; `pnpm audit --prod` 0 vulnerabilities; `pnpm verify:browser` 34/34; `test:postgres` 139/139 (PG 16.2, Node 24.23.0, local build of the pinned source with `btree_gist` 1.7). CI evidence for the exact final head is recorded on the checkpoint PR. |

Historical migrations `0000`–`0013` are byte-identical to `8dcac76`; positive settlement continues to use the #206 test-only fixture authority exclusively, and successful revocation/restoration remains owned by the Topics 12.5/13.1 integration. Local browser verification used `BROWSER_BIN` (a Chromium for Testing build); CI uses its own browser toolchain.
