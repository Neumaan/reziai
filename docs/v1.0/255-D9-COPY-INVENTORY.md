# #255 D9 buyer-facing copy inventory — checkout status and navigation (Topic 12.3.1)

Status: **proposed, not approved.** Every string below is implemented in code and
rendered by the browser harness for technical verification only. D9 (legal-copy
approval) has NOT been granted: no browser acceptance or external/provider
qualification is claimed for checkpoint #255. This inventory exists so product
ownership and legal review can approve or correct each proposed string before any
D9 acceptance claim (Topic 12.3 §11 checkpoint 12.3.1; approved specification
[12.3 §9](../specs/commercial/part-e/12/12.3.md)).

Copy lives in one place: `apps/web/src/checkout-status.tsx` (the screen), plus the
navigation-only return destination in `apps/web/worker.ts`. The strings below are
exact quotes of the implemented text (em dashes are `—`).

Truthfulness constraints the copy must keep (verified by the browser section of
`scripts/verify-browser.mjs` and the API tests; deviations require re-review):

- Uncertainty is never payment failure (§1.1): `pending_*` copy never states or
  implies a charge outcome.
- Quote expiry is not payment failure (§1.1): `timed_out` states only the
  non-creation fact — no payment session was created for this checkout — and that
  no payment can complete through it.
- No provider references, URLs, credentials or amounts appear in any response or
  copy.
- "Current checkout" labels an unresolved selection; "Latest checkout" labels the
  historical closed selection (§6). A historic return link can select another
  purchase, so the displayed outcome is never attributed to the triggering link.

## 1. Loading state

| Element | Exact proposed copy |
| --- | --- |
| Notice title | `Checkout status` |
| Body | `Checking your current checkout status…` |

## 2. Signed-out / revoked session (401/403)

| Element | Exact proposed copy |
| --- | --- |
| Notice title | `Sign in again` |
| Body | `Your session ended or is no longer active. Checkout status is hidden.` |
| Link label | `Sign in` |

## 3. Rate-limited read (429)

| Element | Exact proposed copy |
| --- | --- |
| Notice title | `Too many requests` |
| Body (with `Retry-After`) | `Too many status requests. Wait {seconds} seconds before trying again.` |
| Body (no header) | `Too many status requests. Wait a moment before trying again.` |
| Button | `Check status again` |

## 4. Unavailable read (503)

| Element | Exact proposed copy |
| --- | --- |
| Notice title | `Checkout status unavailable` |
| Body | `Checkout status is temporarily unavailable. Automatic rechecks have stopped; you can recheck manually below.` |
| Button | `Check status again` |

## 5. Unreadable/invalid response (any other failure)

| Element | Exact proposed copy |
| --- | --- |
| Notice title | `Checkout status unavailable` |
| Body | `We could not read your checkout status right now. Automatic rechecks have stopped.` |
| Button | `Check status again` |

## 6. No checkout for the account

| Element | Exact proposed copy |
| --- | --- |
| Heading (h1) | `No checkout` |
| Body | `There is no checkout for this account yet.` |
| Navigation region label | `Workspace links` |
| Link label | `Back to the workspace` |

## 7. Selected checkout — frame (§6 labels)

| Element | Exact proposed copy |
| --- | --- |
| Heading (h1), unresolved | `Current checkout` |
| Heading (h1), historical | `Latest checkout` |
| Subline, unresolved | `Your most recent unresolved checkout.` |
| Subline, historical | `The most recent closed purchase for this account.` |
| Detail label | `Quote window closes:` (value: the checkout `expiresAt` in UTC) |
| Detail label | `Pass:` (value: `30-day pass`) |
| Detail label | `Included per pass:` (value: the frozen catalog allowances, unit names with dots replaced by spaces) |
| In-progress note (unresolved only) | `A checkout for this account is still in progress.` |
| Disputed note (disposition only) | `A dispute process is open on this purchase. Refund and dispute outcomes are handled through the published refund terms and support.` |
| Polling note, automatic | `Automatic rechecks run in the background while this window is open. You can also recheck at any time.` |
| Polling note, manual | `Automatic rechecks are off for this status. Use the manual recheck below.` |
| Button | `Recheck status` (while refreshing: `Checking…`) |
| Link (terminal states) | `Continue to the workspace` |
| Link (refunded) | `Review refund terms` |

## 8. Selected checkout — the eight buyer states (§1.1)

### 8.1 `pending_preparing` (S1)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Pending — preparing` |
| Body | `Your checkout is being prepared. Nothing is reported about any charge at this stage.` |
| Body | `Your quote is reserved until the window below closes.` |

### 8.2 `pending_completing_verification` (S2)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Pending — completing verification` |
| Body | `We cannot yet confirm this payment attempt’s outcome; we will not guess.` |
| Body | `This page rechecks the current status automatically. You can also recheck at any time below.` |
| Body | `If the outcome stays unresolved, contact support referencing this checkout window.` |

### 8.3 `pending_awaiting_confirmation` (S3)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Pending — awaiting confirmation` |
| Body | `A payment session was opened with the payment provider. Payment confirmation is still pending.` |
| Body | `This page rechecks the current status automatically. You can also recheck at any time below.` |

### 8.4 `pending_payment_received` (S4)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Pending — payment received, completing` |
| Body | `A verified payment exists and activation is completing. This is not a failure and not final.` |
| Body | `This page rechecks the current status automatically. You can also recheck at any time below.` |

### 8.5 `completed` (S5)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Completed` |
| Body | `Your purchase is complete.` |
| Body | `The pass from this purchase appears in your account’s pass status; continue to the workspace from there.` |

### 8.6 `active` (S5′)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Active` |
| Body | `The pass from this purchase is active with its pinned window.` |
| Body | `Continue to your workspace to use your pass.` |

### 8.7 `refunded` (S6)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Refunded` |
| Body | `The purchase was refunded per the pinned refund terms.` |

### 8.8 `timed_out` (S7)

| Element | Exact proposed copy |
| --- | --- |
| State heading | `Timed out` |
| Body | `The quote window for this checkout passed with no payment session created for it. No payment can complete through this checkout.` |
| Body | `If you still want to purchase, start a new checkout from the workspace when you’re ready.` |

## 9. Return destinations (navigation only)

The provider return paths `/app/checkout/{checkoutId}/success|cancel` redirect to
`/app/checkout/status` (HTTP 302, query stripped, no writes). No copy is carried by
the redirect itself; the landed page renders sections 6–8 above. The copy never
attributes the displayed outcome to the triggering link (§6).

## 10. Non-goals of this inventory

- No checkout creation, provider dispatch, send-permit or successor copy (12.3.2).
- No provider-hosted or provider-originating copy (external provider qualification
  remains closed).
- No claim of D9 approval: approving this inventory is the D9 gate itself.

## 11. Review request

Approve or correct each string above (product ownership + legal). Any correction is
applied to `apps/web/src/checkout-status.tsx` and re-verified with the browser
harness section `checkout-status [desktop]` before checkpoint #255 browser
acceptance can be claimed.
