# Outcome matrix — six SQL entry points (authoritative: migration 0012 + 0009 Gate 1)

Derived line-by-line from `packages/db/migrations/0012_catalog_prices_access_grants.sql` (and
`0009_policy_admission_identity_remediation.sql` for Gate 1 outcomes surfacing through
`admit_checkout`), cross-referenced with `packages/db/src/policy.ts:413-425` (admissionErrorMap
precedent: `setup_required`→`access_denied`, `unavailable`→`unavailable`).

## 1. resolve_catalog_price (0012:775-898)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| access_denied | access_denied |
| offer_unavailable | offer_unavailable |
| active_pass | active_pass |
| pending_checkout | pending_checkout |
| available | OfferQuote (fail-closed: missing price/route/merchant/version/amount/currency → commerce_unavailable) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 2. admit_checkout (0012:916-1250) — Gate 1 outcomes surface verbatim (0012:1058-1064: `coalesce(gate_one.outcome,'unavailable')`)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| access_denied | access_denied |
| setup_required | **access_denied** (policy.ts precedent — identity not bootstrapped/setup) |
| eligibility_required | eligibility_required |
| market_unavailable | market_unavailable |
| policy_unavailable | policy_unavailable |
| scope_unavailable | scope_unavailable |
| scope_mismatch | scope_mismatch |
| acceptance_required | acceptance_required |
| stale_policy | stale_policy |
| offer_unavailable | offer_unavailable |
| active_pass | active_pass |
| pending_checkout | pending_checkout |
| unavailable | **commerce_unavailable** (policy.ts precedent: infra/verifier shape failure) |
| admitted | CheckoutAdmissionReceipt (fail-closed: missing checkout/account/merchant/expires → commerce_unavailable; account mismatch → access_denied) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 3. activate_pass (0012:1340-1512)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| not_found | not_found |
| conflict | conflict |
| access_denied | access_denied |
| authority_unavailable | authority_unavailable |
| active_pass | **active_pass** (0012:1458 — must be in activationStatuses) |
| granted | PassActivationReceipt (fail-closed: missing grant/account/starts/ends → commerce_unavailable; account mismatch → access_denied) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 4. revoke_pass (0012:1516-1597)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| access_denied | access_denied |
| not_found | not_found |
| conflict | conflict |
| authority_unavailable | authority_unavailable (fail-closed terminal — no durable authority records yet, §1.4.6) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 5. restore_pass (0012:1604-1726)
Same as revoke_pass (invalid_request, access_denied, not_found, conflict, authority_unavailable;
unknown → commerce_unavailable; no row → commerce_unavailable).

## 6. effective_pass (0012:1210-1276)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| access_denied | access_denied (403 parity, zero pass fields) |
| no_effective_pass | no_effective_pass |
| effective | PassStatusView (fail-closed: missing account/grant/starts/ends → commerce_unavailable) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## Input validation (pre-SQL, before PostgreSQL casts)
- All UUID-typed request fields (catalogPriceId, requestId, merchantAccountId, paymentId,
  targetGrantId, verifiedEventId, grantId, revokedEventId, resolutionEventId): `z.uuid()`-style
  pre-validation → malformed caller input rejects `invalid_request`, never a 22P02 cast failure
  (infrastructure). `actor.accountId` is server-established (identity seam) but validated the same way.
- quotedAmountMinor: canonical decimal string/number — `Number.isSafeInteger` + `> 0` (no
  truncation/rounding of bigint; values outside safe-integer range reject `invalid_request`).
- Market/SKU/currency/caseRef pattern validation stays as-is.

## API-contract alignment
`commercePassError` / admission-related error unions keep the authoritative vocabulary:
`invalid_request, access_denied, stale_policy, offer_unavailable, active_pass, pending_checkout,
conflict, authority_unavailable, not_found, commerce_unavailable`. The offer-error contract loses
its endpoint role (routes removed with P1-1) but its vocabulary remains the resolution-path subset.
Gate-1-only vocabulary (acceptance_required, eligibility_required, market_unavailable,
policy_unavailable, scope_unavailable, scope_mismatch) surfaces through the store seam (CommerceError.status)
for downstream composition; the api-contract pass-error schema gains these statuses to stay aligned
with the domain vocabulary the store can emit (12.1.4 will map them at its own boundary).
