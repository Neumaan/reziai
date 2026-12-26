# Outcome matrix — six SQL entry points (authoritative: migration 0012 + 0009 Gate 1)

The SQL entry points in [migration 0012](packages/db/migrations/0012_catalog_prices_access_grants.sql) consume the Gate 1 verifier contract from [migration 0009](packages/db/migrations/0009_policy_admission_identity_remediation.sql). Every lifecycle call requires exactly one result row. Unexpected cardinality, unknown outcomes or denial payloads reject as `commerce_unavailable`. The store buffers successful write receipts until its transaction commits.

## 1. resolve_catalog_price (0012:775)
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

## 2. admit_checkout (0012:916)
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

## 3. activate_pass (0012:1334)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| not_found | not_found |
| conflict | conflict |
| access_denied | access_denied |
| authority_unavailable | authority_unavailable |
| active_pass | active_pass |
| granted | PassActivationReceipt (fail-closed: missing grant/account/starts/ends → commerce_unavailable; account mismatch → access_denied) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 4. revoke_pass (0012:1519)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| invalid_request | invalid_request |
| access_denied | access_denied |
| not_found | not_found |
| conflict | conflict |
| authority_unavailable | authority_unavailable (fail-closed terminal — no durable authority records yet, §1.4.6) |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## 5. restore_pass (0012:1610)
Same as revoke_pass (invalid_request, access_denied, not_found, conflict, authority_unavailable;
unknown → commerce_unavailable; no row → commerce_unavailable).

## 6. effective_pass (0012:1206)
| SQL outcome | Domain mapping (store) |
| --- | --- |
| access_denied | access_denied (403 parity, zero pass fields) |
| no_effective_pass | no_effective_pass with zero pass fields |
| effective | PassStatusView for the requested account, with a valid grant UUID, ordered timestamps and an object containing the purchased terms |
| (no row) | commerce_unavailable |
| unknown text | commerce_unavailable (fail-closed) |

## Boundary behavior

- Malformed request UUIDs and nonpositive or unsafe integer quote amounts reject as `invalid_request`. Commerce methods that accept an account UUID reject malformed actor accounts as `access_denied`.
- The admission map retains the defensive Gate 1 `setup_required` translation. At the normal SQL entry point, unresolved claims already deny before the locked verifier runs.
- Same-request checkout admission while pending returns `pending_checkout`. An exact activation replay returns the original grant and window only while its authority evidence remains valid.
- The [API data schemas](packages/api-contract/src/commerce.ts) carry the typed outcomes. Checkpoint 12.1.4 owns the new HTTP routes and response mapping.
