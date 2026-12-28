# Topic 6.6 deep-audit coverage matrix

- **Topic:** `6.6` · Billing and event integrity ([specification](../specs/commercial/part-c/06/6.6.md)) · GitHub [#61](https://github.com/Neumaan/reziai/issues/61)
- **Checkpoint:** `6.6.3` ([#229](https://github.com/Neumaan/reziai/issues/229)) — end-to-end verification, concurrency, reconciliation, mutation controls and the dedicated deep-audit preparation.
- **Purpose:** This document is the requirement-to-test coverage evidence required by the [dedicated deep-audit acceptance gate](../specs/commercial/part-c/06/6.6.md#7-mandatory-external-qualification-gates--deep-audit-acceptance-gate) (specification §7 item 4). It maps every audit surface the gate names — replay safety and dedup under concurrency, stale-event reversal attempts, binding bypass, authority fabrication, privilege escalation, payload minimization and the fail-closed seams — plus the cross-module seams (3.2 admission pins, 12.1 activation/ledger, 2.2 merchant registry) to the exact tests and code that enforce them.
- **Status:** GLM changed-code self-review and local verification are complete; the independent deep audit itself is performed separately by GPT-6.2 Solution and is **not** represented as approved here.

## 1. Audit-surface coverage map

| §7 item 4 audit surface | Enforced by (code) | Verified by (test, exact location) |
| --- | --- | --- |
| Replay safety and dedup under concurrency | `record_verified_event` unique-key claim + separate locked comparison ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L350); worker idempotence ([billing-worker.ts](../../packages/db/src/billing-worker.ts) L50) | Races: concurrent duplicate delivery L75 (one canonical receipt/work item, observed 2-waiter lock wait); re-emission L180; recovery replay L554. E2E: lifecycle L72 (duplicate re-delivery, settled replay read-only); conflict stability L285 |
| Stale-event reversal attempts | `billing_apply_provider_state` monotonic guard ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L1405) + `billing_guard_payment` L919 (defense in depth) | E2E: monotonic state L368 (stale/equal totals, late capture after full refund). Races: pause-during-wait L511 (B9 clock recheck). Mutation: `Stale refund state reversal` must fail `a stale refund delivery must never change the recorded refund state` ([commerce-billing-e2e.test.ts](../../packages/db/tests/commerce-billing-e2e.test.ts) L387) |
| Binding bypass (cross merchant/checkout/transaction/account) | `billing_capture_checkout` composite ownership chain ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L785) + `settle_verified_event` binding checks L1217 | E2E: binding mismatches L189 (foreign merchant, unknown checkout, cross-checkout, cross-transaction); Races: cross-merchant scoping L599. Mutations: `Legacy payment provenance check omitted` (L268), `Conflict overwrites the original receipt` (L312) |
| Authority fabrication (settlement authority without verified events) | `billing_guard_settlement_provenance` same-transaction provenance ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L824); `billing_original_capture` L872; owner-only `record_verified_event` L350 | E2E: legacy payments never adopt or activate L256; zero-tax financial matrix L147; Races: conflict-during-settlement L126. Mutation: `Zero-tax predicate bypassed at the authority boundary` must fail the L167 assertion (the predicate guards both the settlement entry point and the private reader) |
| Privilege escalation (cross-queue, cross-login) | Restricted grants + revocations ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) final GRANT block); `checkReadiness` denial surface ([commerce.ts](../../packages/db/src/commerce.ts) L709) | E2E: cross-queue and cross-login boundaries L534 (governance cannot claim billing, commerce cannot read the configuration outbox, production/foreign environments deny typed); 6.6.2 regressions (readiness, table denies). Mutation: `Cross-queue delivery grants appended` must fail the L537/L544 assertions |
| Payload minimization | `webhook_events` approved columns only; `billing_fields` allowlist + 1,024-byte bound ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L160); claimed lookup returns command fields only (L474) | 6.6.2 store regressions ([commerce-billing-store.test.ts](../../packages/db/tests/commerce-billing-store.test.ts): ingress validation, lookup payload discipline); E2E lifecycle L72 (normalized facts, digest-only evidence); the 6.6.2 mutation controls `Claimed lookup payload discipline` / `money binding` / `timestamp binding` |
| Fail-closed seam: reconciliation without 7.8 | `record_dispatch_transition` verified-evidence gate ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L703) | E2E: dispatch uncertainty retention L422 (`provider_unavailable` reset, `dispatch_uncertain`/`dispatch_evidence_missing` obligations, `unfulfilled` only on committed `not_dispatched` evidence). Mutation: `Ambiguous dispatch released to unfulfilled` must fail the L437 assertion |
| Fail-closed seam: worker acknowledgment discipline | `complete_billing_outbox` fence + durable witness ([0014](../../packages/db/migrations/0014_billing_event_integrity.sql) L607) | E2E: delivery fencing L593; Races: lease takeover L623. Mutations: `Completion lease fence omitted` (L611), `Completion before durable receipt` (L604) |

## 2. §4 race matrix coverage (observed waits, both commit orders where required)

All races run on independent restricted PostgreSQL sessions with deterministic holder transactions and `pg_stat_activity` lock-wait observation ([commerce-billing-races.test.ts](../../packages/db/tests/commerce-billing-races.test.ts) L37–L62) — no timing-based sleeps.

| §4 race row | Test (line) | Observed evidence |
| --- | --- | --- |
| Same event delivered twice (concurrent) | L75 | Merchant-row holder; two observed `record_verified_event` lock waits; one receipt/facts/queue row; `{recorded, duplicate}` |
| Same event id, mismatched identity — in-flight lock race | L126 | Receipt-row holder; both the conflicting ingress and the settlement observed waiting; final state invariant regardless of wake order |
| Same transaction, different event ids | L180 | Account-row holder; two `settle_verified_event` waits; one payment/grant/ledger; the loser is a read-only settled replay |
| Expiry sweep vs. unknown dispatch outcome | E2E L422 | Uncertain and missing-evidence rows stay `pending` and surface as obligations; only committed `not_dispatched` reaches `unfulfilled` |
| Concurrent settlement vs. new-checkout admission (both orders) | L215 | Settlement-first admission denies `active_pass`; admission-first denies `pending_checkout` (I7) and the settlement still proceeds; exactly one grant |
| Two verified dispositions, same account (B6) | L292 | Re-drive vs. 12.5 refund exit race behind the `#2` holder; both explicit orders plus the concurrent race; at most one grant |
| Refund before capture (out-of-order) | L397 | Bounded `checkout_unresolved` retry, capture settles, the deferred refund re-applies on its own retry |
| Capture after full refund (late stale) | E2E L368 | Late capture is `ignored`; the refunded terminal state is untouched |
| Dispute-open vs. refund (same case) | L426 | Both explicit orders plus the concurrent `#2` race; final `refunded` with the loser a typed terminal outcome |
| Settlement vs. live-control/pause commit | L511 | Pause commits while the settlement waits on `#2`; effect-time recheck defers into `requires_resolution`; idempotent re-drive settles |
| Settlement vs. account block | E2E L480 | Blocked `account_security` denies activation into the same durable obligation; clearing re-drives |
| Reconciliation vs. late arrival | L554 | Committed application + terminal recovery with zero repeated effects; duplicate redelivery; one comparison row |
| Duplicate receipts across merchants | L599 | Per-merchant scoped receipts; the foreign copy quarantines `binding_conflict` without touching the canonical chain |
| Unsupported tax / mismatched money | E2E L147 | Nonzero tax, unqualified mode with zero tax, mismatched subtotal/total/currency: durable quarantined evidence, zero payment/grant/checkout effects |
| Legacy payment vs. matching capture | E2E L256 | `fixture`, `fixture-verified` and unbound canonical `settled` rows never adopt or activate |
| Claim crash / lease takeover / delivery crossover | L625 | New claim advances the fence; stale completion, failure and application all lose with zero repeated effects |

## 3. Acceptance-criteria coverage (checkpoint 6.6.3, specification §5)

| Acceptance criterion | Evidence |
| --- | --- |
| Valid zero-tax success on frozen pinned terms | [commerce-billing-e2e.test.ts](../../packages/db/tests/commerce-billing-e2e.test.ts) L72 (full lifecycle, original merchant/checkout/account/route/catalog binding, single grant, terminal receipt, effective pass) |
| One canonical receipt/work item under competing deliveries; exact variant replay; stable processed evidence and grant across conflicting delivery during and after settlement | Races L75 + L126; E2E L285 (full-row immutability before and after settlement, same variant id on exact replay) |
| Retained evidence / zero effects: nonzero tax, unsupported mode with zero tax, mismatched subtotal, mismatched total with zero tax, currency/account/merchant/route/checkout/transaction mismatches | E2E L147 (five economics tuples) + L189 (merchant, checkout, transaction bindings; cross-account via the cross-checkout case) + L256 (legacy adoption denial) |
| Existing pending, pause, re-drive, dispatch uncertainty and publication rollback behavior | E2E L422, L480, L674; Races L511 |
| Isolated mutations fail their designated assertions | [mutation-controls.mjs](../../scripts/mutation-controls.mjs) — nine #229 controls: overwrite original on conflict, duplicate-on-mismatch, legacy/provenance omission, zero-tax/frozen-equality bypass at the authority boundary, cross-queue grants (governance billing delivery, commerce configuration delivery), completion lease fence omission, acknowledgment before durable receipt, stale state reversal, ambiguous dispatch release. All 34 controls (25 prior + 9 new) verified at the feature head |
| Full PostgreSQL, uncached typecheck/test/build, browser verification, production dependency audit, exact-head CI | PROGRESS.md `Checkpoint 6.6.3 verification record` (208/208 PostgreSQL; 22/22 uncached workspace tasks; browser 34/34; audits clean; CI on the PR head) |
| §7 dedicated deep audit | This matrix plus the independent GPT-6.2 deep audit (separate; not represented as approval) |

## 4. Mutation-control register (checkpoint 6.6.3 additions)

| Control | Mutation site | Designated regression assertion |
| --- | --- | --- |
| Conflict overwrites the original receipt | `record_verified_event` conflict branch | E2E L312 |
| Conflict returns duplicate without variant durability | `record_verified_event` conflict return | E2E L308 |
| Legacy payment provenance check omitted | `settle_verified_event` legacy branch | E2E L268 |
| Zero-tax predicate bypassed at the authority boundary | `billing_capture_problem` | E2E L167 (guards both authority boundaries) |
| Cross-queue delivery grants appended | `0014` grant block | E2E L537 + L544 |
| Completion lease fence omitted | `complete_billing_outbox` | E2E L611 |
| Completion before durable receipt | `complete_billing_outbox` witness branch | E2E L604 |
| Stale refund state reversal | `billing_apply_provider_state` monotonic guard | E2E L387 |
| Ambiguous dispatch released to unfulfilled | `guard_checkout_resolution` | E2E L437 |

## 5. Cross-module integration seams

| Seam | Evidence |
| --- | --- |
| 3.2 admission pins (Gate 1/Gateway) | Every E2E/races buyer passes `attest` + `accept` before admission; publication change/rollback leaves pinned settlement terms intact (E2E L674) |
| 12.1 activation/ledger | Settlement composes `activate_pass` under the held `#2` lock; exactly one grant and one ledger row per executed transition (E2E L72, Races L180/L292); pass-status reads stay available throughout |
| 12.1 I7 account-wide pending blocking | E2E L480 (`pending_checkout` denial while `requires_resolution` holds); Races L215 |
| 2.2 merchant registry | `record_verified_event` merchant/environment/state checks (production/foreign denials in E2E L534); drain-only recovery semantics preserved by the 6.6.1 SQL tests |
| RS-022 live controls | The fixture harness supplies `activation_controls_allow` only in disposable databases (D-7); pause/account-control races recheck at effect time (Races L511, E2E L480) |
| Configuration outbox isolation | E2E L534: the billing worker never claims configuration delivery, the governance worker never claims billing rows, and both logins deny the other queue |

## 6. External gates that remain closed

Dodo live ingress qualification (Topic 7.8), product/legal market tax qualification, genuine RS-022 live controls, hosted `COMMERCE_DATABASE_URL` pool qualification, market and release-owner approvals, and production activation. Zero production markets are admitted; all `F-04` locks stay active. The reconciliation driver's provider adapter seam stays typed `provider_unavailable` until 7.8 supplies the reviewed contract.
