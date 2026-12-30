# Checkpoint 241 mutation execution record

Each line below comes from the isolated runner after the mutant failed at the specified assertion. Counts exclude baseline passes and repeated executions. The final checkpoint run supersedes earlier executions of the same control. Each run used a disposable PostgreSQL cluster. The baseline line identifies the commit. Only the selected successful assertions from each log are retained. The first two commands stopped at the economics mutation because the original test failed at a later assertion. The third command reran all 13 remediation controls after strengthening the test. No failed run is counted as a complete pass.

## Inherited controls (88)

Run with `node scripts/mutation-controls.mjs HEAD`

```text
Baseline f2e1abfabc22492fdcf014ad13983f317e904cad23a6a7ec0a182e53f0e686eb: pass
Denial payload validation: denial with pass fields
Effective account binding: effective result for another account
Protected domain infrastructure precedence: abort overrides ProtectedDomainError
Gate 1 stale policy translation: material publication requires new acceptance
Competing activation outcome: the competing payment must fail as active_pass
Final checkout probe: final offer probe must reject admission after INSERT
Claimed lookup payload discipline: lost outcome carrying command fields
Claimed lookup money binding: ready refund without money
Claimed lookup timestamp binding: ready with a microsecond-truncated instant
Mandatory billing readiness: billing readiness rejects an absent lookup signature
Deferred won-dispute failure at attempt 1: live failure cannot reschedule a deferred won dispute
Deferred won-dispute failure at attempt 10: live failure cannot reschedule a deferred won dispute
Ready refund terminal payload: ready refund carrying a terminal disposition
Ready dispute terminal payload: ready dispute carrying a terminal disposition
Billing contract bigint ceiling: billing money rejects bigint overflow
Billing store bigint ceiling: billing store rejects bigint overflow before SQL
Won-dispute deferral without retry: the won dispute must defer without acknowledgment
Terminal disposition completion: the committed terminal application must complete delivery
Projector clock freshness: a legal acceptance expiring during the projector lock wait must not project
Fixture holder failure propagation: the readiness latch must reject with the holder failure
Conflict overwrites the original receipt: a conflicting redelivery must never modify the original receipt
Conflict returns duplicate for a mismatched delivery: a mismatching redelivery must return a durable conflict variant
Conflict acknowledges without preserving the variant: a conflict acknowledgment must identify a committed variant
Legacy payment provenance check omitted: a matching capture of a legacy payment must quarantine without adoption
Zero-tax predicate bypassed at the authority boundary: nonzero tax must quarantine as unsupported_tax with zero settlement effects
Governance may claim billing delivery: the governance login must not execute the billing claim
Commerce may read configuration delivery: the commerce login must not read the configuration outbox
Commerce may claim configuration delivery: the commerce login must not claim configuration delivery
Settlement ignores frozen subtotal equality: a mismatched subtotal must quarantine as financial_conflict with zero settlement effects
Settlement ignores frozen total equality: a mismatched total must quarantine as financial_conflict with zero settlement effects
Settlement does not bind the frozen price route to the checkout: a route distinct from the frozen price must quarantine before applying a capture
Private activation reader ignores verified tax: the private activation reader must reject invalid tax
Private activation reader ignores frozen total equality: the private activation reader must reject invalid frozen total
Claim does not reread deferral after locking: committed deferral at attempt 1 cannot be reclaimed
Exhaustion does not reread deferral after locking: committed deferral at attempt 10 cannot be exhausted
Before-capture deferral omits the final lease fence: final won-dispute fence must roll back before capture
Bound-payment deferral omits the final lease fence: final won-dispute fence must roll back bound payment
Completion lease fence omitted: completion must require the live lease fence
Completion before durable receipt: completion before a durable terminal receipt must not acknowledge
Stale refund state reversal: a stale refund delivery must never change the recorded refund state
Ambiguous dispatch released to unfulfilled: an uncertain dispatch must never reach unfulfilled
Half-open coverage end boundary (read path): the exact equality instant ends_at is not covered
Half-open activation recheck boundary: activation at the exact expiry instant may start a new grant
Half-open admission recheck boundary: admission at the exact expiry instant is not blocked by the expired pass
Activation exclusive #2 account lock: the racing admission must be blocked by the activation backend holding #2
Restore fail-closed authority: restoration of a structurally valid revoked grant denies fail-closed on the absent downstream authority
7.8.1 ordinary login may record verifier evidence: ordinary login cannot invoke the verifier writer
7.8.1 provider candidate overflow accepted: overflow must deny the entire verified candidate set
7.8.1 fresh previous-slot check omitted: an old slot that expired while waiting must roll back staged evidence
7.8.1 dispute reservation treats contradictory outcomes independently: a conflicting dispute version stays evidence-only
7.8.1 provider target sees staged evidence: the verifier cannot project its own staged evidence
7.8.1 remediation: quoted tax token accepted: a quoted tax stays a non-authoritative observation
7.8.1 second remediation: quoted charge total accepted: a quoted total_amount wire value is never an actionable charge amount
7.8.1 remediation: refund status closure removed: a refund status other than succeeded is rejected
7.8.1 remediation: dispute status closure removed: a dispute status contradicting the provider type is rejected
7.8.1 second remediation: cross-type observation fields accepted: a dispute stage on a payment observation is rejected
7.8.1 second remediation: missing dispute stage accepted: a dispute observation without its stage is rejected
7.8.1 closure: observation requires an unavailable case reference: an authenticated incomplete dispute is retained without a case reference
7.8.1 closure: observation accepts an invalid fact time: an incomplete observation without a stable fact time is denied
7.8.1 second remediation: contradictory reconciliation state accepted: a payment reconciliation state other than succeeded is rejected
7.8.1 remediation: observation stage closure removed: a dispute stage outside the provider vocabulary is rejected
7.8.1 remediation: pre-capture full loss recorded: a pre-capture full loss stays a non-authoritative observation
7.8.1 remediation: full-loss totals bound to caller proof: a full-loss proof with foreign totals never authorizes reversal
7.8.1 remediation: full-loss downgrade replay removed: a signed full-loss observation stays observational after capture
7.8.1 final remediation: unbound loss occupies the ready identity: fresh reconciliation of the same version can record one bound loss
7.8.1 closure: ready receipt preempts unqualified replay: an unqualified observation replays unchanged after a ready loss
7.8.1 closure: checkout target accepts another purchase: a financial event for a different checkout under the same merchant is denied
7.8.1 remediation: resolved checkout reconciliation rejected: an in-flight verified fetch records after the checkout committed
7.8.1 remediation: initial lookup admits resolved checkouts: the initial checkout lookup stays pending-only after the settlement commits
7.8.1 remediation: retired slot lifetime check omitted: a retired slot must never become current again
7.8.1 remediation: leaving slots not recorded: a slot that leaves the live row is retired into the lifetime history
7.8.1 second remediation: departing slot dropped without a previous slot: a slot that leaves the live row without a previous position is retired for life
7.8.1 remediation: retained commerce qualifications dropped: a presentation successor publishes while the binding is intact
7.8.1 remediation: successor registry assertion scoped to commerce: a presentation-only successor denies the revoked provider binding
7.8.1 final remediation: protected settings writer skips retained routes: restricted SQL writer must deny a revoked retained route
7.8.1 final remediation: authority writer skips retained routes: authority SQL writer must deny a revoked retained route
7.8.1 remediation: provider table named grants ignored: an unauthorized named grant on a provider table denies readiness
7.8.1 remediation: provider function named grants ignored: a named grant on the verifier writer denies readiness
7.8.1 second remediation: cross-role provider function grant accepted: a cross-role grant on the commerce reader denies readiness
7.8.1 second remediation: provider column grants ignored: a named column grant on a provider table denies readiness
7.8.1 second remediation: missing provider grant accepted: a missing verifier grant on the candidate reader denies readiness
7.8.1 closure: wrong capture becomes canonical: the first committed reconciliation receipt is the canonical settlement provenance
7.8.1 closure: second rotation loses its merchant lock: the second rotation retains the merchant lock through the staged keyset update
7.8.1 closure: commerce readiness allows delegation: commerce readiness denies a delegable verifier grant
7.8.1 closure: verifier readiness allows delegation: verifier readiness denies a delegable verifier grant
7.8.1 route publication accepts a revoked merchant binding: publication must deny an earlier committed binding revocation
7.8.1 final replay: retained ready-receipt variant not recognized: a source-locked replay after settlement returns the original observation
7.8.1 final replay: retained observed-original variant not recognized: retained signed variant replay preserves observation identity after capture
```

## Initial checkpoint controls (8)

Run with `node scripts/mutation-controls.mjs HEAD '7.8.2'`

```text
Baseline a12be95e6f3bc3116cc6f9bf468165c95dc6b2bb59e1d6cf38a8744fab24c412: pass
7.8.2 ingress skew ceiling widened: a stale signed attempt is rejected
7.8.2 cross-checkout substitution check removed: a mismatched session ref never records
7.8.2 provider URL outside the approved origin accepted: a provider URL outside the approved origin never becomes a verified session
7.8.2 socket mode verification removed: a socket without the caller-group write bit is refused
7.8.2 caller-writable directory accepted: a caller-writable directory is refused
7.8.2 verifier policy fail-closed removed: a malformed provider policy fails the whole candidate set closed
7.8.2 live credential tag accepted: credential dodo_live_aaaaaaaaaa is rejected
7.8.2 reconcile pins demanded on unpinned targets: the authenticated fetch recorded a fresh receipt
```

## Remediation controls (13)

Run with `node scripts/mutation-controls.mjs HEAD '7.8.2 remediation'`

```text
Baseline f4366c0a4ecc81c4b84fda0e66a3b7dd9eed8e0acec00e4d8831e9d7f8fd446e: pass
7.8.2 remediation shared uid: shared service uid denied before credential transfer
7.8.2 remediation slot selection: revoked previous material cannot sign as current
7.8.2 remediation live ingress: published source limit applies to signed ingress
7.8.2 remediation lease release: equal expirations retain the other lease
7.8.2 remediation database timeout: database command is bounded after acquisition
7.8.2 remediation response correlation: only the exact response for this phase is accepted
7.8.2 remediation exclusive prepare: only one live preparation per checkout
7.8.2 remediation duplicate start: duplicate start cannot authorize creation
7.8.2 remediation observation economics: reported economics participate in observation identity
7.8.2 remediation tax qualification: numeric zero without tax proof remains observational
7.8.2 remediation payment identity: missing payment identity never borrows a local pin
7.8.2 remediation cumulative refund: cumulative authority excludes individual amount
7.8.2 remediation outbound starts: stricter merchant budget retains earlier starts
```

## Financial evidence closure controls (2)

Run with `node scripts/mutation-controls.mjs HEAD '7.8.2 financial evidence'` in a disposable PostgreSQL 16 cluster. These two controls extend the prior 109 distinct assertions to 111. The session mutant exercises a payment pinned during the authenticated provider read, so the initial lookup cannot hide a missing check in the writer.

```text
Baseline 08fcf2c87b069877a65e4bb5c0d9d1d809f366693fcabd570879ca5e7bf42748: pass
7.8.2 financial evidence signed tax qualification removed: signed numeric zero with ambiguous tax semantics stays observational
7.8.2 financial evidence canonical session recheck removed: commit-time comparison rejects a newly pinned conflicting session
```
