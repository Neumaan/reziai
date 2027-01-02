import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const commerce = 'packages/db/src/commerce.ts'
const publication = 'packages/db/src/publication.ts'
const migration = 'packages/db/migrations/0012_catalog_prices_access_grants.sql'
const migration14 = 'packages/db/migrations/0014_billing_event_integrity.sql'
const migration16 = 'packages/db/migrations/0016_fence_deferred_billing_claims.sql'
const migration17 = 'packages/db/migrations/0017_provider_ingress.sql'
const migration18 = 'packages/db/migrations/0018_dodo_comparison_session.sql'
const migration19 = 'packages/db/migrations/0019_checkout_status.sql'
const migration20 = 'packages/db/migrations/0020_checkout_admission_dispatch.sql'
const apiCommerce = 'apps/api/src/commerce.ts'
const expirySweep = 'packages/db/src/commerce-expiry-sweep.ts'
const privateInvocation = 'packages/db/src/dodo-private-invocation.ts'
const controls = [
  ...[
    ['duplicate polling timer replacement removed',
      '    clearTimer()\n    paused = false\n    const handle = clock.setTimer(() => {',
      '    paused = false\n    const handle = clock.setTimer(() => {',
      'manual recheck while an automatic timeout is pending must leave exactly one live timer'],
    ['quote expiry omitted at timer fire',
      'if (wallExpired || firedAt >= quoteStopAt', 'if (firedAt >= quoteStopAt',
      'a pending timer must not read at or after quote expiry'],
    ['visit deadline omitted at timer fire',
      ' || firedAt >= visit.stopAt', '',
      'automatic reads stop at exact visit deadline equality'],
    ['armed quote bound omitted at timer fire',
      ' || firedAt >= quoteStopAt', '',
      'wall-clock rollback does not permit a late automatic read'],
    ['armed quote equality permits a recheck',
      'firedAt >= quoteStopAt', 'firedAt > quoteStopAt',
      'automatic reads stop at exact monotonic quote equality'],
    ['wall-clock expiry is forgotten on manual refresh',
      '      if (wallExpired) visit.quote = { expiresAt, stopAt: Math.min(quoteStopAt, firedAt) }\n', '',
      'an already observed quote expiry cannot be undone by a manual refresh'],
    ['manual refresh replaces the same quote bound',
      '    const stopAt = visit.quote?.expiresAt === expiresAt\n      ? Math.min(visit.quote.stopAt, observed)\n      : observed',
      '    const stopAt = observed',
      'a manual response does not extend the original monotonic quote deadline'],
    ['stop resets the original visit budget',
      '    visit.stopped = true\n  }',
      '    visit.stopped = true\n    visit.startedAt = undefined\n    visit.stopAt = Infinity\n  }',
      'a manual response cannot renew an already exhausted visit'],
    ['automatic request may preempt a manual GET',
      "    if (kind === 'automatic' && serving) return\n", '',
      'an automatic read must not start while a manual GET is in flight'],
    ['stale generation may replace the current timer',
      '    if (!isLive(generation)) return\n    if (view.status',
      '    if (view.status',
      'a stale response does not disturb the live schedule'],
    ['a restored policy extends a tighter deadline',
      '    visit.stopAt = Math.min(visit.stopAt, visit.startedAt + polling.maxDurationMs)',
      '    visit.stopAt = visit.startedAt + polling.maxDurationMs',
      'a restored policy may not extend a tighter visit deadline'],
    ['stale request completion clears manual ownership',
      '    if (request?.signal !== signal) return false\n',
      '',
      'a stale completion does not release the current GET'],
  ].map(([name, before, after, assertion]) => ({
    name: `P1-1 ${name}`,
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[before, after]],
    assertion,
  })),
  ...[
    ['revalidation forgets the original quote bound', 'checkout-polling.ts',
      '    if (visit.quote) observeQuote(visit.quote.expiresAt)\n    // P2: an interrupted in-flight automatic read left no pending timer. Restore the',
      '    if (visit.quote) {\n      const { expiresAt } = visit.quote\n      visit.quote = undefined\n      observeQuote(expiresAt)\n    }\n    // P2: an interrupted in-flight automatic read left no pending timer. Restore the',
      'wall-clock rollback and revalidation cannot extend the monotonic quote deadline'],
    ['revalidation renews the original visit budget', 'checkout-polling.ts',
      '    if (visit.quote) observeQuote(visit.quote.expiresAt)\n    // P2: an interrupted in-flight automatic read left no pending timer. Restore the',
      '    visit.startedAt = undefined\n    visit.stopAt = Infinity\n    if (visit.quote) observeQuote(visit.quote.expiresAt)\n    // P2: an interrupted in-flight automatic read left no pending timer. Restore the',
      'revalidation does not renew the visit deadline'],
    ['revalidation discards terminal status', 'checkout-visit.ts',
      "  if (visit.state?.kind === 'view') {",
      "  if (visit.polling.stopped) return 'load'\n  if (visit.state?.kind === 'view') {",
      'a retained terminal view must not trigger an automatic load'],
  ].map(([name, file, before, after, assertion]) => ({
    name: `P1 auth ${name}`,
    file: `apps/web/src/${file}`,
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[before, after]],
    assertion,
  })),
  {
    // The lower bound keeps the authoritative captured instant. Only the upper
    // bound samples the same advancing fixture clock a second time.
    name: 'P1-2 pass coverage uses separate clock instants',
    file: migration19,
    tests: ['tests/checkout-status-reader.test.ts'],
    edits: [[
      "      AND g.starts_at <= read_at AND read_at < g.ends_at\n",
      "      AND g.starts_at <= read_at AND clock_timestamp() < g.ends_at\n",
    ]],
    assertion: 'the restricted reader uses the first instant even if a second evaluation would cross the end',
  },
  {
    name: 'Polling projection casts validated decimals directly from text',
    file: migration19,
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [[
      "'initialMs')::numeric::int,",
      "'initialMs')::int,",
    ]],
    assertion: 'a published exact-integral polling value must survive the restricted status read',
  },
  {
    name: 'Polling ingress draft rounds JSON before validation',
    file: 'packages/config/src/draft.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [['  const draft = parseDraft(json, true)', '  const draft = parseDraft(json)']],
    assertion: 'governance draft rejects a near-integer before it rounds',
  },
  {
    name: 'Polling ingress publish accepts a rounded JSON token',
    file: 'packages/db/src/governance.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [['        requireCondition(decoded.exact, \'invalid_request\')\n', '']],
    assertion: 'governance publish rejects a near-integer before it rounds',
  },
  {
    name: 'Polling ingress draft loses recognized commerce section',
    file: 'packages/config/src/draft.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [[
      'export function draftSections(json: string): readonly PolicySection[] | undefined {\n  const { proposal } = parseDraft(json)',
      'export function draftSections(json: string): readonly PolicySection[] | undefined {\n  const { proposal, inexactPolling } = parseDraft(json, true)\n  if (proposal?.success && proposal.data.changes.some(change => tokenFindings(change, inexactPolling).length)) return undefined',
    ]],
    assertion: 'recognized commerce retains its typed draft validation result',
  },
  {
    name: 'Polling ingress draft reveals findings before section authorization',
    file: 'packages/db/src/governance.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [["        assertSettingsScope(state, action, sections)\n        // Draft validation",
      "        // Draft validation"]],
    assertion: 'draft checks commerce section scope before numeric findings',
  },
  {
    name: 'Polling ingress publish rejects numbers before section authorization',
    file: 'packages/db/src/governance.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [[
      "        assertSettingsScope(state, action, sections)\n        requireCondition(decoded.exact, 'invalid_request')",
      "        requireCondition(decoded.exact, 'invalid_request')\n        assertSettingsScope(state, action, sections)",
    ]],
    assertion: 'publish checks commerce section scope before numeric rejection',
  },
  {
    name: 'Polling ingress invalid number impersonates exact replay',
    file: 'packages/db/src/governance.ts',
    tests: ['tests/checkout-status-publication.test.ts'],
    edits: [["        if (decoded.exact) {", "        {"]],
    assertion: 'an inexact request cannot replay the exact command receipt',
  },
  {
    // P1 (third-round review): removing the initial-read recovery decision lets a
    // visit mounted while hidden strand in loading — becoming visible performs no
    // read. The hidden-mounted restore regression detects it deterministically.
    name: 'P1 initial-read recovery omitted',
    file: 'apps/web/src/checkout-visit.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "  if (visit.state === undefined) return 'load'\n",
      '',
    ]],
    assertion: 'becoming visible triggers the eligible initial read',
  },
  {
    // P2 (third-round review): removing the interrupted-read re-arm leaves a
    // revalidation-interrupted automatic GET with no continuation.
    name: 'P2 lost continuation after interruption',
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "    if (visit.dueAt === undefined && visit.nextDelayMs !== undefined && !visit.stopped) {\n      visit.dueAt = clock.elapsed() + visit.nextDelayMs\n    }\n",
      '',
    ]],
    assertion: 'the interrupted read re-arms one continuation',
  },
  {
    // P2 (third-round review): reverting the active-status projection to the retained
    // backoff cursor makes the UI claim automatic rechecks with nothing running —
    // the exact reported inconsistency.
    name: 'P2 active status reports the backoff cursor',
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      '    active: () => !paused && !visit.stopped && (timer !== undefined || readKind === \'automatic\'),',
      '    active: () => !paused && !visit.stopped && visit.nextDelayMs !== undefined,',
    ]],
    assertion: 'no live continuation immediately after remount',
  },
  {
    // P2 (third-round review): a re-arm that resets the visit budget would renew the
    // deadline through the interruption recovery path.
    name: 'P2 re-arm renews the visit deadline',
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      '      visit.dueAt = clock.elapsed() + visit.nextDelayMs',
      '      visit.startedAt = clock.elapsed()\n      visit.stopAt = Infinity\n      visit.dueAt = clock.elapsed() + visit.nextDelayMs',
    ]],
    assertion: 'the re-armed read respects the original visit deadline',
  },
  {
    // P1 (follow-up): blocking the automatic read on any held request — including an
    // aborted-but-unsettled one — strands the initial read across rapid visibility
    // restoration. The rapid-restore regression detects it at the designated assert.
    name: 'P1 rapid restore cannot re-acquire the canceled initial read',
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "    const serving = request !== undefined && !request.signal.aborted\n    if (kind === 'automatic' && serving) return\n",
      "    const serving = request !== undefined && !request.signal.aborted\n    if (kind === 'automatic' && request) return\n",
    ]],
    assertion: 'a rapid restore re-acquires the initial read before the canceled one settles',
  },
  {
    // P2 (follow-up): a natural cutoff that does not notify the renderer leaves the
    // polling marker claiming automatic rechecks with no timer and no in-flight read.
    name: 'P2 natural cutoff omits the renderer notification',
    file: 'apps/web/src/checkout-polling.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "      if (wallExpired || firedAt >= quoteStopAt || firedAt >= visit.stopAt || dueAt >= cutoff) {\n        stop()\n        // Natural cutoff ends the continuation with no response settling and no\n        // visibility event: without notifying the renderer the polling marker keeps\n        // claiming active rechecks with no timer and no in-flight read.\n        onContinuationChange?.()\n        return\n      }\n",
      "      if (wallExpired || firedAt >= quoteStopAt || firedAt >= visit.stopAt || dueAt >= cutoff) {\n        stop()\n        return\n      }\n",
    ]],
    assertion: 'natural cutoff notifies the renderer exactly once without unrelated renders',
  },
  {
    // Consolidation (adversarial review): downgrading the visibility-loss discard to a
    // cancel-only concealment would let a later show re-arm the automatic schedule —
    // the approved §3.6 stop rule requires the discard severity to stay distinct from
    // the revalidation concealment.
    name: 'visibility loss conceals instead of discards',
    file: 'apps/web/src/checkout-visit.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "  if (!visible) {\n    // The approved visibility-loss stop rule: discard, not conceal — a later show\n    // restores no automatic schedule (unlike the revalidation unmount's concealment).\n    polling.stop()\n    polling.cancel()\n    return 'discard'\n  }\n",
      "  if (!visible) {\n    polling.cancel()\n    return 'discard'\n  }\n",
    ]],
    assertion: 'visibility loss keeps the automatic schedule discarded',
  },
  {
    // Fifth-round review: no-op the visit-level visibility-loss observation so a
    // concealed schedule survives hide/show pairs during an authentication
    // revalidation window, where the mounted screen's listener is gone and only
    // the auth shell's visit-level observation discards.
    name: 'visibility loss during revalidation is not observed',
    file: 'apps/web/src/checkout-visit.ts',
    tests: ['../../apps/web/tests/checkout-polling.test.ts'],
    edits: [[
      "export function discardCheckoutVisitSchedule(visit: CheckoutVisit): void {\n  visit.polling.stopped = true\n  visit.polling.dueAt = undefined\n  visit.polling.nextDelayMs = undefined\n}\n",
      "export function discardCheckoutVisitSchedule(visit: CheckoutVisit): void {\n  void visit\n}\n",
    ]],
    assertion: 'visibility loss during revalidation keeps the concealed schedule discarded',
  },
  {
    // V22 (Topic 12.3 §3.4/§3.6, checkpoint #255): removing only the 0019
    // key-presence rejection lets a changed-commerce publish carrying either
    // deferred 0020-only key commit. The changed-commerce acceptance's first
    // case (commerce.checkout = {"quoteWindowMinutes":60}) is the designated
    // assertion: the publication succeeds, so the expected rejection is
    // missing and the durable state advances.
    name: 'V22 staged-key rejection removed',
    file: migration19, tests: ['tests/checkout-status-publication.test.ts'],
    edits: [[
      "    IF (settings->'commerce') ? 'checkout' OR (settings->'commerce') ? 'checkoutExpirySweep' THEN\n      RAISE EXCEPTION 'Deferred checkout policy keys are unavailable' USING ERRCODE = '55000';\n    END IF;\n",
      '',
    ]],
    assertion: 'checkout = {"quoteWindowMinutes":60}',
  },
  {
    // Topic 12.3 §3.3 (checkpoint 12.3.2, V5): removing the two quote-pin equality
    // predicates from the 0012 insert guard's UPDATE branch lets an owner-side
    // expiry or provenance mutation through. The HTTP pin-mutation acceptance is
    // the designated assertion.
    name: '12.3.2 V5 checkout quote pins mutable',
    file: migration20, tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'the HTTP checkout surface',
    edits: [[
      "    OR OLD.expires_at IS DISTINCT FROM NEW.expires_at\n    OR OLD.quote_publication_id IS DISTINCT FROM NEW.quote_publication_id\n",
      '',
    ]],
    assertion: 'both quote pins are immutable after admission',
  },
  {
    // Topic 12.3 §1.2/§5.1 (checkpoint 12.3.2, V4): admitting a client-supplied
    // quotedExpiresAt through the closed request contract restores the pre-0020
    // caller-derived expiry surface. The HTTP initial-validation acceptance is the
    // designated assertion. (The retained-overload counterfactual is separately
    // caught by the exact commerce readiness privilege allowlist, which fails
    // closed before any route serves.)
    name: '12.3.2 V4 client-supplied expiry accepted',
    file: 'packages/api-contract/src/commerce.ts', tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'the HTTP checkout surface',
    edits: [[
      "  quotedCurrency: z.string().regex(/^[A-Z]{3}$/),\n})\nexport type CheckoutAdmissionRequest = z.output<typeof checkoutAdmissionRequest>",
      "  quotedCurrency: z.string().regex(/^[A-Z]{3}$/),\n  quotedExpiresAt: z.iso.datetime().optional(),\n})\nexport type CheckoutAdmissionRequest = z.output<typeof checkoutAdmissionRequest>",
    ]],
    assertion: 'the server-derived expiry rejects client-supplied expiry input',
  },
  {
    // Topic 12.3 §1.2 (checkpoint 12.3.2, V20): dropping the revoked-identity
    // condition from the post-wait identity re-read under #2 lets a concurrently
    // revoked identity reach the tuple comparison - producing a conflict or even a
    // receipt instead of the zero-field access_denied. The revocation-first race
    // acceptance is the designated assertion. The pattern matches the top-level
    // race-matrix suite: node:test runs a test only when the pattern matches its
    // own name or an ancestor's, so a leaf-only pattern selects nothing and the
    // mutated file would pass vacuously.
    name: '12.3.2 V20 revoked identity recheck omitted under the account lock',
    file: migration20, tests: ['tests/commerce-billing-races.test.ts'], pattern: 'the deterministic billing race matrix',
    edits: [[
      "  PERFORM i.id FROM public.auth_identities i\n    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject\n      AND i.account_id = resolved_account AND i.revoked_at IS NULL\n    FOR SHARE;\n",
      "  PERFORM i.id FROM public.auth_identities i\n    WHERE i.provider = 'clerk' AND i.issuer = bound_issuer AND i.subject = bound_subject\n      AND i.account_id = resolved_account\n    FOR SHARE;\n",
    ]],
    assertion: 'the revoked identity denies with the zero-field access_denied after the wait',
  },
  {
    // Topic 12.3 §3.4 (checkpoint 12.3.2, V18): dropping the exact-integral window
    // check lets a malformed active checkout slice derive a window, admitting a new
    // checkout from invalid policy. The isolation acceptance is the designated
    // assertion. The pattern matches the top-level publication-guard suite (the
    // V18 acceptance is a subtest): node:test runs a test only when the pattern
    // matches its own name or an ancestor's, so a leaf-only pattern selects
    // nothing and the mutated file would pass vacuously.
    name: '12.3.2 V18 invalid active checkout slice admits',
    file: migration20, tests: ['tests/checkout-status-publication.test.ts'], pattern: 'the staged 0019 publication guard',
    edits: [[
      "  RETURN trunc(window_minutes) = window_minutes\n    AND window_minutes BETWEEN 20 AND 1440;\n",
      "  RETURN window_minutes BETWEEN 20 AND 1440;\n",
    ]],
    assertion: 'an invalid active window never admits a new checkout',
  },
  {
    // Topic 12.3 §1.2 (checkpoint 12.3.2, V13): serializing the resolved merchant
    // binding into the quote response breaks the closed projection. The strict
    // view parse fails the request; the closed-projection acceptance is the
    // designated assertion.
    name: '12.3.2 V13 quote response leaks the merchant binding',
    file: apiCommerce, tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'the HTTP checkout surface',
    edits: [[
      "          priceId: quote.priceId,\n          amountMinor: quote.amountMinor,",
      "          priceId: quote.priceId,\n          merchantAccountId: quote.merchantAccountId,\n          amountMinor: quote.amountMinor,",
    ]],
    assertion: 'the advisory quote serves only the closed projection',
  },
  {
    // Topic 12.3 §2.7 (checkpoint 12.3.2, V11): broadening the bounded selector to
    // uncertain rows lets the sweep attempt the guarded not_dispatched transition
    // on a dispatch_started_uncertain checkout. The never-selected acceptance is
    // the designated assertion. (The busy-skip counterfactual hangs the stub
    // harness rather than failing an assertion, so the in-flight discipline stays
    // a positive test assertion.) The pattern matches the top-level real-chain
    // suite containing the never-selected subtest: node:test runs a test only
    // when the pattern matches its own name or an ancestor's, so a leaf-only
    // pattern selects nothing and the mutated file would pass vacuously.
    name: '12.3.2 V11 expiry selector broadened to uncertain rows',
    file: migration20, tests: ['tests/commerce-expiry-sweep.test.ts'], pattern: 'on the real chain',
    edits: [[
      "    AND d.dispatch_state = 'not_dispatched'\n",
      '',
    ]],
    assertion: 'the bounded selector never selects a live, uncertain, dispatched or paid row',
  },
  {
    // Topic 12.3 §1.3 (checkpoint 12.3.2): removing the pre-start rechecked-expiry
    // refusal lets a session whose observed expiry precedes the pinned private
    // deadline start a dispatch. The shorter-expiry acceptance is the designated
    // assertion.
    name: '12.3.2 V26 pre-start rechecked deadline rule removed',
    file: privateInvocation, tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'rechecked expiry',
    edits: [[
      "      const startExpiry = recheckedExpiryAtMs(beforeStart)\n      if (startExpiry !== undefined && startExpiry < deadlineMs) {\n        return { ...base, operation: 'checkout_prepare' as const, status: 'checkout_unavailable' }\n      }\n",
      '',
    ]],
    assertion: 'a shorter rechecked expiry refuses before the start transaction',
  },
  {
    // Topic 12.3 §1.3/§5.3 (checkpoint 12.3.2, V8): skipping the confirmed
    // reference persistence before the disclosure checks withholds the URL without
    // the durable reference. The committed-reference acceptance is the designated
    // assertion.
    name: '12.3.2 V8 confirmed reference persistence skipped',
    file: privateInvocation, tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'the pre-start and disclosure session observations',
    edits: [[
      "      const saved = await seam.saveReference(budget, { checkoutId, providerCheckoutRef: result.providerCheckoutRef })\n      if (saved.outcome !== 'recorded' || !live() ||\n          Date.now() >= Date.parse(result.sessionExpiresAtUtc!)) return uncertain",
      "      if (!live() ||\n          Date.now() >= Date.parse(result.sessionExpiresAtUtc!)) return uncertain",
    ]],
    assertion: 'the committed reference is preserved even when the buyer authorization withholds its URL',
  },
  {
    // V22 counterfactual (Topic 12.3 §7.2, checkpoint #255): removing only the
    // unconditional retained-commerce call in 0017 check_publication_sections
    // lets an otherwise valid unrelated-section publish carry the seeded
    // forbidden active commerce forward. The §7.2 durable-state acceptance is
    // the designated assertion: the retained-commerce publish succeeds, so the
    // expected rejection is missing and the durable state advances.
    name: 'V22 unconditional retained-commerce validation removed',
    file: migration17, tests: ['tests/checkout-status-publication.test.ts'],
    edits: [[
      "    PERFORM governance_access.check_candidate_routes(env, deployment, settings);\n",
      '',
    ]],
    assertion: 'the retained-commerce publish commits a forbidden commerce key',
  },
  {
    name: 'Denial payload validation', file: commerce,
    edits: [[
      "  if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')\n  return new CommerceError(map[row.outcome])",
      '  return new CommerceError(map[row.outcome])',
    ]],
    assertion: 'denial with pass fields',
  },
  {
    name: 'Effective account binding', file: commerce,
    edits: [["row.outcome !== 'effective' || row.account_id !== actor.accountId ||", "row.outcome !== 'effective' ||"]],
    assertion: 'effective result for another account',
  },
  {
    name: 'Protected domain infrastructure precedence', file: commerce,
    edits: [
      [
        "if (!isInfrastructureFailure(error, context) &&\n            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true))",
        'if (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)',
      ],
      [
        '    if (!isInfrastructureFailure(error, context) &&\n        (error instanceof CommerceError || (preservedError && error === preservedError.error)))',
        '    if (error instanceof CommerceError || (preservedError && error === preservedError.error))',
      ],
    ],
    assertion: 'abort overrides ProtectedDomainError',
  },
  {
    name: 'Gate 1 stale policy translation', file: commerce,
    edits: [[
      "        if (denial) throw denial\n        if (row.outcome !== 'admitted'",
      "        if (denial) throw row.outcome === 'stale_policy' ? new CommerceError('access_denied') : denial\n        if (row.outcome !== 'admitted'",
    ]],
    assertion: 'material publication requires new acceptance',
  },
  {
    name: 'Competing activation outcome', file: commerce,
    edits: [[
      "  active_pass: 'active_pass',\n})\nconst transitionErrorMap",
      "  active_pass: 'conflict',\n})\nconst transitionErrorMap",
    ]],
    assertion: 'the competing payment must fail as active_pass',
  },
  {
    name: 'Final checkout probe', file: migration,
    edits: [[
      'OR quote_rerun.active_merchant IS DISTINCT FROM quote.active_merchant\n    OR NOT commerce_access.active_offer_matches(admit_checkout.bound_environment, catalog_price_id) THEN',
      'OR quote_rerun.active_merchant IS DISTINCT FROM quote.active_merchant THEN',
    ]],
    assertion: 'final offer probe must reject admission after INSERT',
  },
  {
    // #228: a payload-carrying denied lookup outcome must fail closed instead of
    // releasing the command fields to the worker.
    name: 'Claimed lookup payload discipline', file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "    for (const [key, value] of Object.entries(row)) {\n      if (key !== 'outcome' && !permitted.includes(key) && value != null) {\n        throw new CommerceError('commerce_unavailable')\n      }\n    }",
      "    for (const [key, value] of Object.entries(row)) {\n      void key\n      void value\n      void permitted\n    }",
    ]],
    assertion: 'lost outcome carrying command fields',
  },
  {
    // #228: a ready refund command without its stored cumulative total must fail closed
    // rather than defaulting the money binding.
    name: 'Claimed lookup money binding', file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "const refundAmountMinor = requireMinorUnits(row.refund_amount_minor ?? '')",
      "const refundAmountMinor = requireMinorUnits(row.refund_amount_minor ?? '0')",
    ]],
    assertion: 'ready refund without money',
  },
  {
    // #228: the claimed lookup must bind the exact six-digit UTC instant, not accept a
    // microsecond-truncated provider timestamp.
    name: 'Claimed lookup timestamp binding', file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "const providerTimestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{6}Z$/",
      "const providerTimestampPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?Z$/",
    ]],
    assertion: 'ready with a microsecond-truncated instant',
  },
  {
    name: 'Mandatory billing readiness', file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "where has_function_privilege(current_user, to_regprocedure(required.signature), 'EXECUTE') is not true",
      "where to_regprocedure(required.signature) is not null\n            and has_function_privilege(current_user, to_regprocedure(required.signature), 'EXECUTE') is not true",
    ]],
    assertion: 'billing readiness rejects an absent lookup signature',
  },
  ...[1, 10].map(attempt => ({
    name: `Deferred won-dispute failure at attempt ${attempt}`,
    file: 'packages/db/migrations/0015_guard_deferred_billing_failure.sql', tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "AND event.processing_state = 'received' AND event.last_error_code = 'authority_unavailable'",
      `AND $3 <> ${attempt} AND event.processing_state = 'received' AND event.last_error_code = 'authority_unavailable'`,
    ]],
    assertion: 'live failure cannot reschedule a deferred won dispute',
  })),
  ...[['refund', 'payment.refunded'], ['dispute', 'dispute.won']].map(([name, eventType]) => ({
    name: `Ready ${name} terminal payload`, file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      'if (row.terminal_disposition !== null || !row.merchant_account_id',
      `if ((row.event_type !== '${eventType}' && row.terminal_disposition !== null) || !row.merchant_account_id`,
    ]],
    assertion: `ready ${name} carrying a terminal disposition`,
  })),
  {
    name: 'Billing contract bigint ceiling', file: 'packages/api-contract/src/billing.ts',
    tests: ['../api-contract/tests/billing.test.ts'],
    edits: [[
      "\n  .refine((value) => value.length < 19 || value <= '9223372036854775807', 'Amount exceeds PostgreSQL bigint')",
      '',
    ]],
    assertion: 'billing money rejects bigint overflow',
  },
  {
    name: 'Billing store bigint ceiling', file: commerce, tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[' || BigInt(value) > bigintMax', '']],
    assertion: 'billing store rejects bigint overflow before SQL',
  },
  {
    // #228: a committed won-dispute deferral must not schedule a delivery retry while
    // the Topic 13.1 restoration authority is unavailable.
    name: 'Won-dispute deferral without retry', file: 'packages/db/src/billing-worker.ts',
    tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "      if (wonDispute) {\n        return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'deferred' }\n      }\n      return failItem(work, 'authority_unavailable')",
      "      return failItem(work, 'authority_unavailable')",
    ]],
    assertion: 'the won dispute must defer without acknowledgment',
  },
  {
    // #228: a receipt whose application committed in another top-level transaction must
    // complete delivery on the next claim instead of skipping it.
    name: 'Terminal disposition completion', file: 'packages/db/src/billing-worker.ts',
    tests: ['tests/commerce-billing-store.test.ts'],
    edits: [[
      "        case 'terminal':\n          // Recovery: the application committed in a different top-level transaction\n          // (a crashed worker's claim); complete with zero repeated financial effects.\n          return await completeItem(work, lookup.terminalDisposition)",
      "        case 'terminal':\n          return { webhookEventId: work.webhookEventId, attempt: work.attempt, status: 'skipped', reason: 'terminal' }",
    ]],
    assertion: 'the committed terminal application must complete delivery',
  },
  {
    // #211: hoisting the projector clock read above the lock waits lets a dependency
    // whose expiresAtMs passes during a lock wait still project on the stale pre-wait
    // clock. The discriminating fixture expires the legal acceptance qualification —
    // judged only by the TypeScript post-wait clock — because the route registry
    // assertion re-reads its own SQL clock and would mask a hoisted TypeScript read.
    name: 'Projector clock freshness', file: publication, tests: ['tests/commerce-offers.test.ts'],
    edits: [
      [
        "        // 2. Load the evidence for that snapshot with the existing context() locks in sorted\n        //    qualification-ID order, then assert the authoritative route registry in canonical\n        //    commerce order; only affirmative assertions are retained.\n        const verified = await registryContext(tx, snapshot.policies.identity?.qualification,",
        "        const { rows } = await tx.execute<{ now_ms: string }>(sql`\n          select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms\n        `)\n        // 2. Load the evidence for that snapshot with the existing context() locks in sorted\n        //    qualification-ID order, then assert the authoritative route registry in canonical\n        //    commerce order; only affirmative assertions are retained.\n        const verified = await registryContext(tx, snapshot.policies.identity?.qualification,",
      ],
      [
        "        // 3. Read the clock after the last lock wait so expiries are judged freshly, and\n        //    project only if dependencies and offers remain qualified.\n        const { rows } = await tx.execute<{ now_ms: string }>(sql`\n          select floor(extract(epoch from clock_timestamp()) * 1000)::bigint::text as now_ms\n        `)",
        '        // 3. Read the clock after the last lock wait so expiries are judged freshly, and\n        //    project only if dependencies and offers remain qualified.',
      ],
    ],
    assertion: 'a legal acceptance expiring during the projector lock wait must not project',
  },
  {
    // #212: without the holder-failure propagation, a holder-query rejection before
    // signalling readiness leaves the caller waiting for the latch deadline instead of the
    // holder's error. The site is the rowHold holder (the rowHoldRollback variant repeats
    // the propagation contract with a different release tail).
    name: 'Fixture holder failure propagation', file: 'packages/db/tests/commerce-offers.test.ts',
    tests: ['tests/commerce-offers.test.ts'],
    edits: [[
      "      locked.resolve(rows[0]!.pid)\n      await release.promise\n    })\n    held.then(() => {}, (error) => {\n      locked.fail(error instanceof Error ? error : new Error('fixture holder transaction failed', { cause: error }))\n    })",
      "      locked.resolve(rows[0]!.pid)\n      await release.promise\n    })\n    held.then(() => {}, () => {})",
    ]],
    assertion: 'the readiness latch must reject with the holder failure',
  },
  ...[
    {
      // #229: a conflicting redelivery must never modify the original receipt.
      name: 'Conflict overwrites the original receipt',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  INSERT INTO public.billing_event_conflicts AS evidence",
        "  UPDATE public.webhook_events SET last_error_code = 'financial_conflict', attempts = attempts + 1 WHERE id = original.id;\n  INSERT INTO public.billing_event_conflicts AS evidence",
      ]],
      assertion: 'a conflicting redelivery must never modify the original receipt',
    },
    {
      // #229: a mismatching redelivery must return a durable conflict variant instead
      // of acknowledging the original identity as a duplicate.
      name: 'Conflict returns duplicate for a mismatched delivery',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  RETURN QUERY SELECT 'conflict'::text, NULL::uuid, variant;",
        "  RETURN QUERY SELECT 'duplicate'::text, original.id, NULL::uuid;",
      ]],
      assertion: 'a mismatching redelivery must return a durable conflict variant',
    },
    {
      name: 'Conflict acknowledges without preserving the variant',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        '  INSERT INTO public.billing_event_conflicts AS evidence',
        "  RETURN QUERY SELECT 'conflict'::text, NULL::uuid, gen_random_uuid();\n  RETURN;\n  INSERT INTO public.billing_event_conflicts AS evidence",
      ]],
      assertion: 'a conflict acknowledgment must identify a committed variant',
    },
    {
      // #229: omitting the legacy/provenance check lets a matching capture adopt a
      // historical payment instead of quarantining it for monitored resolution.
      name: 'Legacy payment provenance check omitted',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "    IF existing.id IS NOT NULL AND original_id IS NULL THEN\n      problem := 'legacy_payment';",
        "    IF false AND existing.id IS NOT NULL AND original_id IS NULL THEN\n      problem := 'legacy_payment';",
      ]],
      assertion: 'a matching capture of a legacy payment must quarantine without adoption',
    },
    {
      // #229: bypassing the bounded zero-tax predicate at the settlement authority
      // boundary (billing_capture_problem guards both the entry point and the private
      // activation reader) lets unsupported tax settle.
      name: 'Zero-tax predicate bypassed at the authority boundary',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  IF fields->>'tax_treatment' IS DISTINCT FROM 'zero_tax' OR (fields->>'tax_minor')::numeric IS DISTINCT FROM 0::numeric THEN\n    RETURN 'unsupported_tax';\n  END IF;",
        "  IF false AND (fields->>'tax_treatment' IS DISTINCT FROM 'zero_tax' OR (fields->>'tax_minor')::numeric IS DISTINCT FROM 0::numeric) THEN\n    RETURN 'unsupported_tax';\n  END IF;",
      ]],
      assertion: 'nonzero tax must quarantine as unsupported_tax with zero settlement effects',
    },
    {
      name: 'Governance may claim billing delivery',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "TO resume_commerce_runtime;",
        "TO resume_commerce_runtime;\nGRANT EXECUTE ON FUNCTION commerce_access.claim_billing_outbox(public.governance_environment, integer) TO resume_governance_runtime;",
      ]],
      assertion: 'the governance login must not execute the billing claim',
    },
    {
      name: 'Commerce may read configuration delivery',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        'TO resume_commerce_runtime;',
        'TO resume_commerce_runtime;\nGRANT SELECT ON public.outbox_events TO resume_commerce_runtime;',
      ]],
      assertion: 'the commerce login must not read the configuration outbox',
    },
    {
      name: 'Commerce may claim configuration delivery',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        'TO resume_commerce_runtime;',
        'TO resume_commerce_runtime;\nGRANT SELECT, UPDATE ON public.outbox_events TO resume_commerce_runtime;',
      ]],
      assertion: 'the commerce login must not claim configuration delivery',
    },
    {
      name: 'Settlement ignores frozen subtotal equality',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [["    AND (fields->>'subtotal_minor')::numeric = purchase.quoted_amount_minor\n", '']],
      assertion: 'a mismatched subtotal must quarantine as financial_conflict with zero settlement effects',
    },
    {
      name: 'Settlement ignores frozen total equality',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [["    AND (fields->>'total_minor')::numeric = purchase.quoted_amount_minor\n", '']],
      assertion: 'a mismatched total must quarantine as financial_conflict with zero settlement effects',
    },
    {
      name: 'Settlement does not bind the frozen price route to the checkout',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        'AND c.merchant_account_id = $2 AND route.merchant_account_id = $2 AND cp.route_version_id = route.id',
        'AND c.merchant_account_id = $2 AND route.merchant_account_id = $2',
      ]],
      assertion: 'a route distinct from the frozen price must quarantine before applying a capture',
    },
    {
      name: 'Private activation reader ignores verified tax',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        'billing_capture_problem(purchase, facts.event_fields, event.provider_transaction_ref) IS NULL',
        "billing_capture_problem(purchase, jsonb_set(facts.event_fields, '{tax_minor}', '0'::jsonb), event.provider_transaction_ref) IS NULL",
      ]],
      assertion: 'the private activation reader must reject invalid tax',
    },
    {
      name: 'Private activation reader ignores frozen total equality',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        'billing_capture_problem(purchase, facts.event_fields, event.provider_transaction_ref) IS NULL',
        "billing_capture_problem(purchase, jsonb_set(facts.event_fields, '{total_minor}', to_jsonb(purchase.quoted_amount_minor)), event.provider_transaction_ref) IS NULL",
      ]],
      assertion: 'the private activation reader must reject invalid frozen total',
    },
    {
      name: 'Claim does not reread deferral after locking',
      file: migration16, tests: ['tests/commerce-billing-deferral.test.ts'],
      edits: [[
        "      AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'\n        AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable')\n    RETURNING queue.*",
        '    RETURNING queue.*',
      ]],
      assertion: 'committed deferral at attempt 1 cannot be reclaimed',
    },
    {
      name: 'Exhaustion does not reread deferral after locking',
      file: migration16, tests: ['tests/commerce-billing-deferral.test.ts'],
      edits: [[
        "    AND NOT (event.event_type = 'dispute.won' AND event.processing_state = 'received'\n      AND event.last_error_code IS NOT DISTINCT FROM 'authority_unavailable');",
        '    ;',
      ]],
      assertion: 'committed deferral at attempt 10 cannot be exhausted',
    },
    {
      name: 'Before-capture deferral omits the final lease fence',
      file: migration16, tests: ['tests/commerce-billing-deferral.test.ts'],
      edits: [[
        "        delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;\n      PERFORM commerce_access.billing_assert_live_lease(queue, $9);",
        '        delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;',
      ]],
      assertion: 'final won-dispute fence must roll back before capture',
    },
    {
      name: 'Bound-payment deferral omits the final lease fence',
      file: migration16, tests: ['tests/commerce-billing-deferral.test.ts'],
      edits: [[
        "      delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;\n    PERFORM commerce_access.billing_assert_live_lease(queue, $9);",
        '      delivered_at = NULL, failure_code = NULL WHERE q.webhook_event_id = receipt.id;',
      ]],
      assertion: 'final won-dispute fence must roll back bound payment',
    },
    {
      // #229: completion without the live lease fence lets a stale worker acknowledge
      // a delivery it no longer owns.
      name: 'Completion lease fence omitted',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  IF NOT commerce_access.billing_live_lease(queue, $3) THEN RETURN 'lost'; END IF;\n  IF NOT EXISTS (",
        "  IF false AND NOT commerce_access.billing_live_lease(queue, $3) THEN RETURN 'lost'; END IF;\n  IF NOT EXISTS (",
      ]],
      assertion: 'completion must require the live lease fence',
    },
    {
      // #229: acknowledging before the durable terminal receipt lets a delivery be
      // reported complete without any committed application.
      name: 'Completion before durable receipt',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  ) THEN RETURN 'not_ready'; END IF;",
        "  ) THEN NULL; END IF;",
      ]],
      assertion: 'completion before a durable terminal receipt must not acknowledge',
    },
    {
      // #229: removing the monotonic guard lets a stale refund delivery reverse the
      // recorded cumulative refund state.
      name: 'Stale refund state reversal',
      file: migration16, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "  ELSIF updated_at <= payment.provider_updated_at OR payment.status = 'refunded' THEN\n    disposition := 'ignored';",
        "  ELSIF false AND (updated_at <= payment.provider_updated_at OR payment.status = 'refunded') THEN\n    disposition := 'ignored';",
      ]],
      assertion: 'a stale refund delivery must never change the recorded refund state',
    },
    {
      // #229: admitting an uncertain dispatch into unfulfilled releases an ambiguous
      // checkout that must stay pending behind committed evidence.
      name: 'Ambiguous dispatch released to unfulfilled',
      file: migration14, tests: ['tests/commerce-billing-e2e.test.ts'],
      edits: [[
        "        AND d.dispatch_state = 'not_dispatched' AND d.updated_at < transaction_timestamp()",
        "        AND d.dispatch_state IN ('not_dispatched', 'dispatch_started_uncertain') AND d.updated_at < transaction_timestamp()",
      ]],
      assertion: 'an uncertain dispatch must never reach unfulfilled',
    },
  ],
  {
    // 12.1.5 audit remediation: an inclusive end comparison (<= ends_at) in the shipped
    // effective_pass predicate makes the pinned equality instant read as covered.
    name: 'Half-open coverage end boundary (read path)',
    file: migration,
    tests: ['tests/commerce-lifecycle.test.ts'],
    edits: [[
      'AND g.starts_at <= clock_timestamp() AND clock_timestamp() < g.ends_at;',
      'AND g.starts_at <= clock_timestamp() AND clock_timestamp() <= g.ends_at;',
    ]],
    assertion: 'the exact equality instant ends_at is not covered',
  },
  {
    // 12.1.5 audit remediation: the same inclusive-end mutation in activate_pass's
    // one-active-pass recheck makes the boundary activation deny active_pass.
    name: 'Half-open activation recheck boundary',
    file: migration,
    tests: ['tests/commerce-lifecycle.test.ts'],
    edits: [[
      "      WHERE g.account_id = chain.account_id AND g.state = 'granted'\n        AND g.starts_at <= now_ts AND now_ts < g.ends_at",
      "      WHERE g.account_id = chain.account_id AND g.state = 'granted'\n        AND g.starts_at <= now_ts AND now_ts <= g.ends_at",
    ]],
    assertion: 'activation at the exact expiry instant may start a new grant',
  },
  {
    // 12.1.5 audit remediation: the same inclusive-end mutation in admit_checkout's
    // account-wide recheck makes the boundary admission deny active_pass.
    name: 'Half-open admission recheck boundary',
    file: migration,
    tests: ['tests/commerce-lifecycle.test.ts'],
    edits: [[
      "    WHERE g.account_id = resolved_account AND g.state = 'granted'\n      AND g.starts_at <= now_ts AND now_ts < g.ends_at",
      "    WHERE g.account_id = resolved_account AND g.state = 'granted'\n      AND g.starts_at <= now_ts AND now_ts <= g.ends_at",
    ]],
    assertion: 'admission at the exact expiry instant is not blocked by the expired pass',
  },
  {
    // 12.1.5 audit remediation: without the activation-side exclusive #2 account-row lock,
    // the racing admission no longer queues on the activation backend and the same-account
    // contention proof fails.
    name: 'Activation exclusive #2 account lock',
    file: migration,
    tests: ['tests/commerce-grants.test.ts'],
    edits: [[
      "  PERFORM a.id FROM public.accounts a\n    WHERE a.id = chain.account_id AND a.state = 'active' AND a.deleted_at IS NULL\n    FOR UPDATE;",
      '  PERFORM 1;',
    ]],
    assertion: 'the racing admission must be blocked by the activation backend holding #2',
  },
  {
    // 12.1.5 audit remediation: a restoration that fabricates success without the absent
    // downstream authority must fail the fail-closed denial assertion against the
    // structurally valid revoked grant.
    name: 'Restore fail-closed authority',
    file: migration,
    tests: ['tests/commerce-lifecycle.test.ts'],
    edits: [[
      "  -- Fail-closed (Topic 12.1 §1.4.6 and §6): the durable verified billing authority records\n  -- owned by Topics 12.5/13.1 do not exist yet, so every restoration attempt denies with a\n  -- typed outcome, zero grant changes and zero 'restored' ledger rows.\n  RETURN QUERY SELECT 'authority_unavailable'::text, NULL::uuid;",
      "  -- Fail-closed (Topic 12.1 §1.4.6 and §6): the durable verified billing authority records\n  -- owned by Topics 12.5/13.1 do not exist yet, so every restoration attempt denies with a\n  -- typed outcome, zero grant changes and zero 'restored' ledger rows.\n  RETURN QUERY SELECT 'restored'::text, restore_pass.grant_id;",
    ]],
    assertion: 'restoration of a structurally valid revoked grant denies fail-closed on the absent downstream authority',
  },
  {
    name: '7.8.1 ordinary login may record verifier evidence', pattern: '0017 isolates login/deployment authority',
    file: migration18, tests: ['tests/provider-ingress.test.ts'],
    edits: [[
      'commerce_access.record_dodo_evidence(uuid, uuid, jsonb) TO resume_provider_verifier;',
      'commerce_access.record_dodo_evidence(uuid, uuid, jsonb) TO resume_provider_verifier;\n' +
        'GRANT EXECUTE ON FUNCTION commerce_access.record_dodo_evidence(uuid,uuid,jsonb) TO resume_commerce_runtime;',
    ]],
    assertion: 'ordinary login cannot invoke the verifier writer',
  },
  {
    name: '7.8.1 provider candidate overflow accepted', pattern: '0017 denies an incomplete or overflowing',
    file: migration17, tests: ['tests/provider-ingress.test.ts'],
    edits: [['(SELECT count(*) FROM bound) BETWEEN 1 AND 8', '(SELECT count(*) FROM bound) BETWEEN 1 AND 9']],
    assertion: 'overflow must deny the entire verified candidate set',
  },
  {
    name: '7.8.1 fresh previous-slot check omitted', pattern: '0017 expires a previous slot',
    file: migration17, tests: ['tests/provider-ingress.test.ts'],
    edits: [[
      "      OR (source = 'webhook' AND NOT commerce_access.dodo_webhook_live(evidence, keyset, clock_timestamp()))",
      '',
    ]],
    assertion: 'an old slot that expired while waiting must roll back staged evidence',
  },
  {
    name: '7.8.1 dispute reservation treats contradictory outcomes independently', pattern: '0017 serializes dispute versions',
    file: migration17, tests: ['tests/provider-ingress.test.ts'],
    edits: [
      [
        '= (scope.environment,$1,incoming_transaction_ref,case_id,verified_at);',
        '= (scope.environment,$1,incoming_transaction_ref,case_id,verified_at) AND v.event_type = kind;',
      ],
      [
        "AND e.event_type IN ('dispute.opened','dispute.won','dispute.lost')",
        'AND e.event_type = kind',
      ],
      [
        '(scope.environment,$1,incoming_transaction_ref,case_id,verified_at,kind,fields,proof_digest,event_id);',
        '(scope.environment,$1,incoming_transaction_ref,case_id,verified_at,kind,fields,proof_digest,event_id) ON CONFLICT DO NOTHING;',
      ],
    ],
    assertion: 'a conflicting dispute version stays evidence-only',
  },
  {
    name: '7.8.1 provider target sees staged evidence', pattern: '0017 does not project a staged observation',
    file: migration17, tests: ['tests/provider-ingress.test.ts'],
    edits: [[
      "      AND current_setting('transaction_isolation') = 'read committed' AND pg_current_xact_id_if_assigned() IS NULL\n      AND EXISTS",
      "      AND current_setting('transaction_isolation') = 'read committed'\n      AND EXISTS",
    ]],
    assertion: 'the verifier cannot project its own staged evidence',
  },
  {
    // 7.8.1 remediation (P1-4): accepting a normalized decimal string as the tax
    // wire value lets "tax": "0" reach the ready zero-tax capture command.
    name: '7.8.1 remediation: quoted tax token accepted', file: 'packages/db/src/dodo-vocabulary.ts',
    tests: ['tests/dodo-webhook.test.ts'],
    edits: [[
      'const tax = dodoWireMinor(data.tax)',
      'const tax = dodoMinor(data.tax)',
    ]],
    assertion: 'a quoted tax stays a non-authoritative observation',
  },
  {
    // 7.8.1 second remediation (P1-4): accepting a normalized decimal string as
    // the charge total wire value lets "total_amount": "1000" with numeric zero
    // tax reach the ready zero-tax capture command.
    name: '7.8.1 second remediation: quoted charge total accepted',
    file: 'packages/db/src/dodo-vocabulary.ts',
    tests: ['tests/dodo-webhook.test.ts'], pattern: 'charge totals require',
    edits: [[
      'const total = dodoWireMinor(data.total_amount)',
      'const total = dodoMinor(data.total_amount)',
    ]],
    assertion: 'a quoted total_amount wire value is never an actionable charge amount',
  },
  {
    // 7.8.1 remediation (P2-2): a refund observation status outside the closed
    // combination would persist contradictory evidence.
    name: '7.8.1 remediation: refund status closure removed',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "    WHEN 'refund_total_unverified' THEN provider_type = 'refund.succeeded'\n      AND commerce_access.dodo_keys(facts, ARRAY['case_ref','status'], ARRAY['reported_amount_minor','currency'])\n      AND facts->>'status' = 'succeeded'",
      "    WHEN 'refund_total_unverified' THEN provider_type = 'refund.succeeded'\n      AND commerce_access.dodo_keys(facts, ARRAY['case_ref','status'], ARRAY['reported_amount_minor','currency'])",
    ]],
    assertion: 'a refund status other than succeeded is rejected',
  },
  {
    // 7.8.1 remediation (P2-2): a dispute status that contradicts its provider type
    // would persist contradictory evidence.
    name: '7.8.1 remediation: dispute status closure removed',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "    WHEN 'dispute_outcome_unverified' THEN starts_with(provider_type, 'dispute.')\n      AND commerce_access.dodo_keys(facts, ARRAY['status','stage'], ARRAY['case_ref','reported_amount_minor','currency'])\n      AND facts->>'status' = replace(provider_type, '.', '_')",
      "    WHEN 'dispute_outcome_unverified' THEN starts_with(provider_type, 'dispute.')\n      AND commerce_access.dodo_keys(facts, ARRAY['status','stage'], ARRAY['case_ref','reported_amount_minor','currency'])",
    ]],
    assertion: 'a dispute status contradicting the provider type is rejected',
  },
  {
    // 7.8.1 second remediation (P2-2): a uniform observed-facts key shape lets a
    // payment observation carry dispute-only fields (stage or case_ref).
    name: '7.8.1 second remediation: cross-type observation fields accepted',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "    WHEN 'provider_version_unverified' THEN commerce_access.dodo_keys(facts,\n      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['status','stage']\n        WHEN provider_type IN ('payment.succeeded', 'refund.succeeded') THEN ARRAY['status'] END,\n      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['case_ref','reported_amount_minor','currency']\n        ELSE ARRAY['reported_amount_minor','currency'] END)",
      "    WHEN 'provider_version_unverified' THEN commerce_access.dodo_keys(facts,\n      ARRAY['status'], ARRAY['case_ref','stage','reported_amount_minor','currency'])",
    ]],
    assertion: 'a dispute stage on a payment observation is rejected',
  },
  {
    // An unqualified dispute has an optional case reference but a required stage.
    name: '7.8.1 second remediation: missing dispute stage accepted',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['status','stage']\n" +
        "        WHEN provider_type IN ('payment.succeeded', 'refund.succeeded') THEN ARRAY['status'] END,\n" +
        "      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['case_ref','reported_amount_minor','currency']",
      "      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['status']\n" +
        "        WHEN provider_type IN ('payment.succeeded', 'refund.succeeded') THEN ARRAY['status'] END,\n" +
        "      CASE WHEN starts_with(provider_type, 'dispute.') THEN ARRAY['case_ref','stage','reported_amount_minor','currency']",
    ]],
    assertion: 'a dispute observation without its stage is rejected',
  },
  {
    name: '7.8.1 closure: observation requires an unavailable case reference',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps verified dispute observations',
    edits: [[
      "      AND commerce_access.dodo_keys(facts, ARRAY['status','stage'], ARRAY['case_ref','reported_amount_minor','currency'])",
      "      AND commerce_access.dodo_keys(facts, ARRAY['case_ref','status','stage'], ARRAY['reported_amount_minor','currency'])",
    ]],
    assertion: 'an authenticated incomplete dispute is retained without a case reference',
  },
  {
    name: '7.8.1 closure: observation accepts an invalid fact time',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps verified dispute observations',
    edits: [["commerce_access.dodo_utc(evidence->'provider_fact_time') IS NULL", "false"]],
    assertion: 'an incomplete observation without a stable fact time is denied',
  },
  {
    // 7.8.1 second remediation (P2-2): without the observed_state agreement, a
    // reconciliation observation reports a provider state that contradicts its
    // normalized facts and still persists.
    name: '7.8.1 second remediation: contradictory reconciliation state accepted',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "        OR evidence->>'observed_state' IS DISTINCT FROM CASE WHEN starts_with(provider_kind, 'dispute.')\n          THEN substring(provider_kind FROM 9) ELSE 'succeeded' END)) THEN",
      "        OR false)) THEN",
    ]],
    assertion: 'a payment reconciliation state other than succeeded is rejected',
  },
  {
    // 7.8.1 remediation (P2-2): an observation stage outside the provider vocabulary
    // would persist contradictory evidence.
    name: '7.8.1 remediation: observation stage closure removed',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 persists only closed observation',
    edits: [[
      "    OR facts ? 'stage' AND (facts->>'stage' IN ('pre_dispute','dispute','pre_arbitration')) IS NOT TRUE THEN",
      "    THEN",
    ]],
    assertion: 'a dispute stage outside the provider vocabulary is rejected',
  },
  {
    // 7.8.1 remediation (P1-1): recording a full loss that arrives before its
    // capture would authorize a premature financial reversal.
    name: '7.8.1 remediation: pre-capture full loss recorded',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 binds a full-loss proof',
    edits: [[
      "  IF unqualified_reason IS NOT NULL THEN",
      "  IF unqualified_reason IS NOT NULL AND FALSE THEN",
    ]],
    assertion: 'a pre-capture full loss stays a non-authoritative observation',
  },
  {
    // 7.8.1 remediation (P1-1): comparing caller-supplied proof fields instead of
    // the canonical stored payment would authorize the original defect.
    name: '7.8.1 remediation: full-loss totals bound to caller proof',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 binds a full-loss proof',
    edits: [[
      "        evidence->'dispute_proof'->>'total_minor' IS DISTINCT FROM original_total_minor::text",
      "        evidence->'dispute_proof'->>'total_minor' IS DISTINCT FROM evidence->'dispute_proof'->>'disputed_amount_minor'",
    ]],
    assertion: 'a full-loss proof with foreign totals never authorizes reversal',
  },
  {
    // 7.8.1 remediation (P1-1): without the downgrade replay, an identical
    // redelivery manufactures an identity conflict instead of replaying.
    name: '7.8.1 remediation: full-loss downgrade replay removed',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 binds a full-loss proof',
    edits: [[
      "        OR (disposition = 'ready' AND kind = 'dispute.lost'\n          AND original_observation.reason = 'dispute_outcome_unverified'\n          AND original_observation.observed_facts = unqualified_facts)\n",
      "",
    ]],
    assertion: 'a signed full-loss observation stays observational after capture',
  },
  {
    name: '7.8.1 final remediation: unbound loss occupies the ready identity',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps an unbound loss observation',
    edits: [[
      "      evidence_id := coalesce(unqualified_id, evidence_id);",
      "      evidence_id := evidence_id;",
    ]],
    assertion: 'fresh reconciliation of the same version can record one bound loss',
  },
  {
    name: '7.8.1 closure: ready receipt preempts unqualified replay',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps an unbound loss observation',
    edits: [[
      "  IF unqualified_reason IS NOT NULL THEN",
      "  IF unqualified_reason IS NOT NULL AND NOT EXISTS (SELECT FROM public.webhook_events e\n" +
        "    WHERE e.merchant_account_id = $1 AND e.provider_event_id = evidence_id) THEN",
    ]],
    assertion: 'an unqualified observation replays unchanged after a ready loss',
  },
  {
    name: '7.8.1 closure: checkout target accepts another purchase',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 binds non-capture reconciliation',
    edits: [[
      "        AND NOT EXISTS (SELECT FROM public.payments p WHERE p.merchant_account_id = merchant_id\n" +
        "          AND p.provider_transaction_ref = evidence->>'transaction_ref' AND p.checkout_id <> c.id)",
      "",
    ]],
    assertion: 'a financial event for a different checkout under the same merchant is denied',
  },
  {
    // 7.8.1 remediation (P1-2): rejecting the committed resolved state would deny
    // an in-flight verified fetch after late ingress settled the purchase.
    name: '7.8.1 remediation: resolved checkout reconciliation rejected',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps the initial checkout lookup',
    edits: [[
      "AND c.state IN ('pending', 'requires_resolution', 'resolved')",
      "AND c.state IN ('pending', 'requires_resolution', 'succeeded')",
    ]],
    assertion: 'an in-flight verified fetch records after the checkout committed',
  },
  {
    // 7.8.1 remediation (P1-2): admitting resolved checkouts into the initial
    // lookup breaks the pending-only start of a verified fetch.
    name: '7.8.1 remediation: initial lookup admits resolved checkouts',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps the initial checkout lookup',
    edits: [[
      "WHERE $1 = 'reconcile_checkout' AND c.id = $2 AND c.state IN ('pending', 'requires_resolution')",
      "WHERE $1 = 'reconcile_checkout' AND c.id = $2 AND c.state IN ('pending', 'requires_resolution', 'resolved')",
    ]],
    assertion: 'the initial checkout lookup stays pending-only after the settlement commits',
  },
  {
    // 7.8.1 remediation (P1-3): omitting the lifetime history check lets a retired
    // slot reference serve again after further generations.
    name: '7.8.1 remediation: retired slot lifetime check omitted',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 retires a',
    edits: [[
      "    IF EXISTS (\n      SELECT FROM commerce_access.provider_webhook_slot_history h",
      "    IF FALSE AND EXISTS (\n      SELECT FROM commerce_access.provider_webhook_slot_history h",
    ]],
    assertion: 'a retired slot must never become current again',
  },
  {
    // 7.8.1 remediation (P1-3): without recording leaving slots, the lifetime
    // history is empty and reuse becomes undetectable.
    name: '7.8.1 remediation: leaving slots not recorded',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 retires a',
    edits: [[
      "    WHERE leaving.slot_ref IS NOT NULL\n      AND leaving.slot_ref IS DISTINCT FROM NEW.current_slot_ref\n      AND leaving.slot_ref IS DISTINCT FROM NEW.previous_slot_ref",
      "    WHERE leaving.slot_ref IS NOT NULL\n      AND leaving.slot_ref IS DISTINCT FROM leaving.slot_ref",
    ]],
    assertion: 'a slot that leaves the live row is retired into the lifetime history',
  },
  {
    // 7.8.1 second remediation (P1-3): the pre-fix "<> ALL" exclusion against
    // ARRAY[NEW.current_slot_ref, NEW.previous_slot_ref] evaluates to NULL when
    // the replacement keeps previous_slot_ref NULL, silently dropping the
    // departing slot from the lifetime history.
    name: '7.8.1 second remediation: departing slot dropped without a previous slot',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 retires a departing slot',
    edits: [[
      "    WHERE leaving.slot_ref IS NOT NULL\n      AND leaving.slot_ref IS DISTINCT FROM NEW.current_slot_ref\n      AND leaving.slot_ref IS DISTINCT FROM NEW.previous_slot_ref",
      "    WHERE leaving.slot_ref IS NOT NULL\n      AND leaving.slot_ref <> ALL (ARRAY[NEW.current_slot_ref, NEW.previous_slot_ref])",
    ]],
    assertion: 'a slot that leaves the live row without a previous position is retired for life',
  },
  {
    // 7.8.1 remediation (P1-5): dropping the successor's retained commerce route
    // qualifications from the publication context leaves a presentation-only or
    // rollback successor without registry evidence, denying the publication.
    name: '7.8.1 remediation: retained commerce qualifications dropped',
    file: 'packages/db/src/governance.ts', tests: ['tests/provider-ingress.test.ts'],
    pattern: '0017 denies a revoked provider binding',
    edits: [[
      "          ...new Set([...draftCommerceQualifications(json),\n            ...(state.runtime.policies.commerce?.routes.map(({ qualification }) => qualification) ?? [])]))",
      "          ...draftCommerceQualifications(json))",
    ]],
    assertion: 'a presentation successor publishes while the binding is intact',
  },
  {
    // 7.8.1 remediation (P1-5): without the application precheck, a successor
    // with a revoked binding reaches the writer and its independent SQL guard.
    name: '7.8.1 remediation: successor registry assertion scoped to commerce',
    file: 'packages/db/src/governance.ts', tests: ['tests/provider-ingress.test.ts'],
    pattern: '0017 denies a revoked provider binding',
    edits: [[
      "    await assertCommerceRoutes(tx, next, validation, changesCommerce)",
      "    if (changesCommerce) {\n      await assertCommerceRoutes(tx, next, validation, changesCommerce)\n    }",
    ]],
    assertion: 'a presentation-only successor denies the revoked provider binding',
  },
  {
    name: '7.8.1 final remediation: protected settings writer skips retained routes',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 protects retained-commerce successors under',
    edits: [[
      "  IF settings ? 'commerce' THEN\n    PERFORM governance_access.check_candidate_routes(env, deployment, settings);",
      "  IF settings ? 'commerce' AND 'commerce' = ANY(sections) THEN\n    PERFORM governance_access.check_candidate_routes(env, deployment, settings);",
    ]],
    assertion: 'restricted SQL writer must deny a revoked retained route',
  },
  {
    name: '7.8.1 final remediation: authority writer skips retained routes',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 protects retained-commerce successors under',
    edits: [[
      "  IF (state->'settings') ? 'commerce' THEN\n    PERFORM governance_access.check_candidate_routes(env, context->>'deployment', state->'settings');",
      "  IF FALSE THEN\n    PERFORM governance_access.check_candidate_routes(env, context->>'deployment', state->'settings');",
    ]],
    assertion: 'authority SQL writer must deny a revoked retained route',
  },
  {
    // 7.8.1 remediation (P2-1): ignoring non-owner grantees on the provider tables
    // hides unauthorized named grants behind the current login's own privileges.
    name: '7.8.1 remediation: provider table named grants ignored',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps readiness exact',
    edits: [[
      "              or exists (select from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) grant_row\n                where grant_row.grantee <> c.relowner)))",
      "              ))",
    ]],
    assertion: 'an unauthorized named grant on a provider table denies readiness',
  },
  {
    // 7.8.1 remediation (P2-1): ignoring named grantees on the provider functions
    // hides an unauthorized grant of the verifier-only writer.
    name: '7.8.1 remediation: provider function named grants ignored',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps readiness exact',
    edits: [[
      "            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row\n              where grant_row.grantee <> p.proowner\n                and grant_row.grantee <> to_regrole(expected.allowed_role)::oid\n                and grant_row.privilege_type = 'EXECUTE')\n",
      "",
    ]],
    assertion: 'a named grant on the verifier writer denies readiness',
  },
  {
    // 7.8.1 second remediation (P2-1): a uniform runtime-role allowlist on all four
    // provider functions accepts a cross-role grant of the commerce reader to
    // the verifier runtime.
    name: '7.8.1 second remediation: cross-role provider function grant accepted',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps readiness exact',
    edits: [[
      "            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE') is not true\n            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE WITH GRANT OPTION') is distinct from false\n            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row\n              where grant_row.grantee = 0 and grant_row.privilege_type = 'EXECUTE')\n            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row\n              where grant_row.grantee <> p.proowner\n                and grant_row.grantee <> to_regrole(expected.allowed_role)::oid\n                and grant_row.privilege_type = 'EXECUTE')",
      "            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row\n              where grant_row.grantee = 0 and grant_row.privilege_type = 'EXECUTE')\n            or exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) grant_row\n              where grant_row.grantee not in (p.proowner, to_regrole('resume_commerce_runtime')::oid,\n                to_regrole('resume_provider_verifier')::oid)\n                and grant_row.privilege_type = 'EXECUTE')",
    ]],
    assertion: 'a cross-role grant on the commerce reader denies readiness',
  },
  {
    // 7.8.1 second remediation (P2-1): without the named column ACL scan, a column
    // grant to an unrelated role hides behind the table-level restrictions.
    name: '7.8.1 second remediation: provider column grants ignored',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps readiness exact',
    edits: [[
      "        and not exists (select from pg_attribute a\n          join pg_class c on c.oid = a.attrelid\n          where c.relnamespace = 'commerce_access'::regnamespace and c.relkind in ('r','p','v','m','f')\n            and c.relname in ('provider_verifier_logins','provider_merchant_bindings','provider_webhook_keysets',\n              'provider_webhook_slot_history','provider_ingress_observations','provider_dispute_versions')\n            and a.attacl is not null\n            and exists (select from aclexplode(a.attacl) grant_row\n              where grant_row.grantee <> c.relowner))\n",
      "",
    ]],
    assertion: 'a named column grant on a provider table denies readiness',
  },
  {
    // 7.8.1 second remediation (P2-1): without the positive allowed-grant check, a
    // revoked verifier grant leaves the verifier surface broken while the
    // readiness boundary still passes.
    name: '7.8.1 second remediation: missing provider grant accepted',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 keeps readiness exact',
    edits: [[
      "            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE') is not true\n",
      "",
    ]],
    assertion: 'a missing verifier grant on the candidate reader denies readiness',
  },
  {
    name: '7.8.1 closure: wrong capture becomes canonical',
    file: 'packages/db/tests/provider-ingress.test.ts', tests: ['tests/provider-ingress.test.ts'],
    pattern: '0017 races an independently verified fetch',
    edits: [["        await fetch.release()\n        settlement = await captureSettlementTransaction(world, () => world.worker.processBatch())",
      "        await incoming.release()\n        settlement = await captureSettlementTransaction(world, () => world.worker.processBatch())"]],
    assertion: 'the first committed reconciliation receipt is the canonical settlement provenance',
  },
  {
    name: '7.8.1 closure: second rotation loses its merchant lock',
    file: 'packages/db/tests/provider-ingress.test.ts', tests: ['tests/provider-ingress.test.ts'],
    pattern: '0017 retires a departing slot immediately',
    edits: [[
      "      await rotateTo(tx, 'fixture.concurrent.b', utc(Date.now() - 1000))",
      "      await tx.execute(sql`update commerce_access.provider_webhook_keysets\n" +
        "        set generation = generation + 1, current_slot_ref = 'fixture.concurrent.b', previous_slot_ref = current_slot_ref,\n" +
        "          rotated_at = ${utc(Date.now() - 1000)}::timestamptz where merchant_account_id = ${world.merchantId}`)",
    ]],
    assertion: 'the second rotation retains the merchant lock through the staged keyset update',
  },
  {
    name: '7.8.1 closure: commerce readiness allows delegation',
    file: commerce, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 denies delegable runtime',
    edits: [["            or has_function_privilege(to_regrole(expected.allowed_role), p.oid, 'EXECUTE WITH GRANT OPTION') is distinct from false\n", ""]],
    assertion: 'commerce readiness denies a delegable verifier grant',
  },
  {
    name: '7.8.1 closure: verifier readiness allows delegation',
    file: 'packages/db/src/dodo-verifier-readiness.ts',
    tests: ['tests/provider-ingress.test.ts'], pattern: '0017 denies delegable runtime',
    edits: [["          or has_function_privilege(session_user,p.oid,'EXECUTE WITH GRANT OPTION') is distinct from false\n", ""]],
    assertion: 'verifier readiness denies a delegable verifier grant',
  },
  {
    name: '7.8.1 route publication accepts a revoked merchant binding', pattern: '0017 holds merchant provisioning',
    file: migration17, tests: ['tests/provider-ingress.test.ts'],
    edits: [[
      'RETURN commerce_access.has_provisioned_merchant_binding(bound_environment, bound_deployment, merchant_id)\n    AND',
      'RETURN',
    ]],
    assertion: 'publication must deny an earlier committed binding revocation',
  },
  {
    name: '7.8.1 final replay: retained ready-receipt variant not recognized',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 replays retained signed variants',
    edits: [[
      '      AND (o.original_event_id IS NOT NULL OR o.original_observation_id IS NOT NULL)\n',
      '      AND o.original_observation_id IS NOT NULL\n',
    ]],
    assertion: 'a source-locked replay after settlement returns the original observation',
  },
  {
    name: '7.8.1 final replay: retained observed-original variant not recognized',
    file: migration17, tests: ['tests/provider-ingress.test.ts'], pattern: '0017 replays retained signed variants',
    edits: [[
      '      AND (o.original_event_id IS NOT NULL OR o.original_observation_id IS NOT NULL)\n',
      '      AND o.original_event_id IS NOT NULL\n',
    ]],
    assertion: 'retained signed variant replay preserves observation identity after capture',
  },
  {
    // 7.8.2 (Topic 7.8 §3.2/A-7): widening the symmetric timestamp skew ceiling by
    // one second lets a stale signed attempt pass as fresh.
    name: '7.8.2 ingress skew ceiling widened',
    file: 'packages/db/src/dodo-webhook.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'signed-envelope boundaries',
    edits: [['const skewMs = 300_000', 'const skewMs = 301_000']],
    assertion: 'a stale signed attempt is rejected',
  },
  {
    // 7.8.2 (Topic 7.8 §3.4): dropping the session-reference comparison would let
    // an unrelated provider session witness a transaction on this checkout.
    name: '7.8.2 cross-checkout substitution check removed',
    file: 'packages/db/src/dodo-verifier-service.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'substitution and foreign evidence',
    edits: [[
      'sessionRef !== knownSession',
      'false && sessionRef !== knownSession',
    ]],
    assertion: 'a mismatched session ref never records',
  },
  {
    // 7.8.2 (Topic 7.8 §3.3): accepting a provider session URL outside the
    // approved origin would expose a redirect destination the policy never
    // reviewed.
    name: '7.8.2 provider URL outside the approved origin accepted',
    file: 'packages/db/src/dodo-verifier-service.ts',
    tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'mismatched provider response',
    edits: [[
      '!checkoutUrl.startsWith(`${options.providerOrigin}/`) || ',
      '',
    ]],
    assertion: 'a provider URL outside the approved origin never becomes a verified session',
  },
  {
    // 7.8.2 (Topic 7.8 §3.5): dropping the socket mode check lets the caller
    // connect to a socket the verifier did not provision with 0660.
    name: '7.8.2 socket mode verification removed',
    file: 'packages/db/src/dodo-private-invocation.ts',
    tests: ['tests/dodo-private-invocation.test.ts'], pattern: 'verifies the socket path',
    edits: [[
      'if (!socket.isSocket() || (socket.mode & 0o777) !== 0o660) return false',
      'if (!socket.isSocket()) return false',
    ]],
    assertion: 'a socket without the caller-group write bit is refused',
  },
  {
    // 7.8.2 (Topic 7.8 §3.5): accepting a directory the caller group can write
    // would let commerce substitute the verifier socket path.
    name: '7.8.2 caller-writable directory accepted',
    file: 'packages/db/src/dodo-private-invocation.ts',
    tests: ['tests/dodo-private-invocation.test.ts'], pattern: 'verifies the socket path',
    edits: [[
      'if ((entry.mode & 0o022) !== 0) return false',
      'if ((entry.mode & 0o022) === 0o022) return false',
    ]],
    assertion: 'a caller-writable directory is refused',
  },
  {
    // 7.8.2 (Topic 7.8 §3.3): a malformed provider-operations policy must fail
    // the whole verifier candidate set closed, not serve stale authority. The
    // SQL projection is the discriminating layer — the TypeScript revalidation
    // behind it is defense in depth over the same fail-closed predicate.
    name: '7.8.2 verifier policy fail-closed removed',
    file: migration17, tests: ['tests/dodo-verifier-policy.test.ts'], pattern: 'fails closed',
    edits: [[
      "  IF jsonb_typeof(policy) IS DISTINCT FROM 'object' OR octet_length(policy::text) > 1024 THEN RETURN false; END IF;",
      "  IF octet_length(policy::text) > 1024 THEN RETURN false; END IF;",
    ]],
    assertion: 'a malformed provider policy fails the whole candidate set closed',
  },
  {
    // 7.8.2 (Topic 7.8 §2): the verifier map must resolve only tagged dodo_test_
    // material; accepting the live tag would carry production credentials.
    name: '7.8.2 live credential tag accepted',
    file: 'packages/config/src/commerce-deployment.ts',
    tests: ['../config/tests/verifier-deployment.test.ts'], pattern: 'tagged Dodo test material',
    edits: [[
      "if (!value.startsWith('dodo_test_')) return false",
      "if (!value.startsWith('dodo_test_') && !value.startsWith('dodo_live_')) return false",
    ]],
    assertion: 'credential dodo_live_aaaaaaaaaa is rejected',
  },
  {
    // 7.8.2 (Topic 7.8 §3.4): the reconciliation targets carry no publication or
    // binding pins by design — the writer revalidates them — so demanding them
    // up front would deny every verified reconciliation.
    name: '7.8.2 reconcile pins demanded on unpinned targets',
    file: 'packages/db/src/dodo-verifier-service.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'zero webhook receipts',
    edits: [[
      'target.publicationId !== null && target.bindingGeneration !== null &&',
      'true &&',
    ]],
    assertion: 'the authenticated fetch recorded a fresh receipt',
  },
  {
    name: '7.8.2 remediation shared uid', file: 'packages/db/src/dodo-service-identity.ts',
    tests: ['tests/dodo-private-invocation.test.ts'], pattern: 'launcher rejects',
    edits: [["commerceUid === expectedVerifierUid || ", ""]],
    assertion: 'shared service uid denied before credential transfer',
  },
  {
    name: '7.8.2 remediation slot selection', file: 'packages/db/src/dodo-verifier.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'rotated or revoked slot',
    edits: [["resolved?.slot(candidate.currentSlotRef)", "resolved?.slot(candidate.previousSlotRef ? candidate.currentSlotRef : 'fixture.current')"]],
    assertion: 'revoked previous material cannot sign as current',
  },
  {
    name: '7.8.2 remediation live ingress', file: 'packages/db/src/dodo-ingress.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'live source budget',
    edits: [["release.apply(scope.providerOperations)", "void release"]],
    assertion: 'published source limit applies to signed ingress',
  },
  {
    name: '7.8.2 remediation lease release', file: 'packages/db/src/dodo-ingress-limiter.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'equal expiration',
    edits: [["bucket.active.delete(entry)", "bucket.active.clear()"]],
    assertion: 'equal expirations retain the other lease',
  },
  {
    name: '7.8.2 remediation database timeout', file: 'packages/db/src/dodo-verifier.ts',
    tests: ['tests/dodo-verifier-policy.test.ts'], pattern: 'earlier database budget',
    edits: [["Math.min(budget.deadlineMs, Date.now() + database.timeoutMs)", "budget.deadlineMs"]],
    assertion: 'database command is bounded after acquisition',
  },
  {
    name: '7.8.2 remediation response correlation', file: 'packages/db/src/dodo-private-invocation.ts',
    tests: ['tests/dodo-private-invocation.test.ts'], pattern: 'private replies',
    edits: [["value.invocationId !== request.invocationId || ", ""]],
    assertion: 'only the exact response for this phase is accepted',
  },
  {
    name: '7.8.2 remediation exclusive prepare', file: 'packages/db/src/dodo-private-invocation.ts',
    tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'concurrent callers',
    edits: [["if (preparations.has(request.localId)) return", ""]],
    assertion: 'only one live preparation per checkout',
  },
  {
    name: '7.8.2 remediation duplicate start', file: 'packages/db/src/dodo-private-invocation.ts',
    tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'only qualified charges',
    edits: [["start.status !== 'recorded' || ", ""]],
    assertion: 'duplicate start cannot authorize creation',
  },
  {
    name: '7.8.2 remediation observation economics', file: 'packages/db/src/dodo-payment-proof.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'same-version changed economics',
    edits: [["total: wire(data.total_amount)", "total: null"]],
    assertion: 'reported economics participate in observation identity',
  },
  {
    name: '7.8.2 remediation tax qualification', file: 'packages/db/src/dodo-payment-proof.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'independent payment lookup',
    edits: [["!trusted?.taxInclusiveCharge || ", ""]],
    assertion: 'numeric zero without tax proof remains observational',
  },
  {
    name: '7.8.2 remediation payment identity', file: 'packages/db/src/dodo-verifier-service.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'independent payment lookup',
    edits: [["payment.payment_id !== paymentId ||", "payment.payment_id && payment.payment_id !== paymentId ||"]],
    assertion: 'missing payment identity never borrows a local pin',
  },
  {
    name: '7.8.2 remediation cumulative refund', file: 'packages/db/src/dodo-payment-proof.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'authenticated cumulative',
    edits: [["cumulativeMinor: cumulative", "cumulativeMinor: amount!"]],
    assertion: 'cumulative authority excludes individual amount',
  },
  {
    name: '7.8.2 remediation outbound starts', file: 'packages/db/src/dodo-outbound.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'current outbound limits',
    edits: [["quota.starts.length >= limits.providerStartsPerMinute ||", ""]],
    assertion: 'stricter merchant budget retains earlier starts',
  },
  {
    name: '7.8.2 financial evidence signed tax qualification removed', file: 'packages/db/src/dodo-vocabulary.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'signed numeric zero without',
    edits: [[' || !taxQualified', '']],
    assertion: 'signed numeric zero with ambiguous tax semantics stays observational',
  },
  {
    name: '7.8.2 financial evidence canonical session recheck removed',
    file: migration18,
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'comparison rechecks a session',
    edits: [['AND commerce_access.dodo_comparison_session_matches(scope, $1, evidence) IS NOT TRUE', 'AND false']],
    assertion: 'commit-time comparison rejects a newly pinned conflicting session',
  },
  {
    // #245: the settlement must record its own transaction ID in
    // billing_settlement_provenance.application_txid. Corrupting the recorded value while relaxing
    // the two storage-side same-transaction guards (so the corrupted value
    // actually reaches storage instead of being rejected earlier) must fail
    // exactly the independent in-flight capture assertion — proving the
    // fixture detects incorrect settlement transaction provenance instead
    // of trusting the persisted value.
    name: '#245 settlement records a wrong transaction ID',
    file: migration14, tests: ['tests/provider-ingress.test.ts'],
    pattern: 'races an independently verified fetch against webhook settlement',
    edits: [
      [
        "        VALUES (payment_key, receipt.id, txid_current());\n      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);\n    ELSE\n",
        "        VALUES (payment_key, receipt.id, txid_current() + 1);\n      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);\n    ELSE\n",
      ],
      [
        "  IF NEW.application_txid <> txid_current()\n    OR NOT EXISTS (\n      SELECT 1 FROM public.billing_payment_creations created\n      WHERE created.payment_id = NEW.payment_id AND created.created_txid = NEW.application_txid\n    )\n  THEN RAISE EXCEPTION 'Settlement provenance must bind a payment created in this transaction' USING ERRCODE = '23514'; END IF;",
        "  IF NEW.application_txid <> NEW.application_txid\n  THEN RAISE EXCEPTION 'Settlement provenance must bind a payment created in this transaction' USING ERRCODE = '23514'; END IF;",
      ],
      [
        "        AND provenance.application_txid = txid_current()\n",
        "        AND provenance.application_txid IS NOT NULL\n",
      ],
    ],
    assertion: 'the captured in-flight settlement transaction equals the committed application_txid',
  },
  {
    // #245 R1: the recorded provenance must carry the correct transaction
    // EPOCH, not merely the correct low 32 bits. Storing txid_current() plus
    // 2^32 keeps the observed 32-bit backend_xid identical while displacing
    // the epoch by one, so a wraparound-blind comparison would pass; the
    // epoch-qualified capture must reject it. The two storage-side
    // same-transaction guards are relaxed (as in the wrong-transaction
    // control) so the wrong-epoch value reaches storage instead of being
    // rejected earlier, and the test fails exactly the designated equality.
    name: '#245 wrong epoch recorded in settlement provenance',
    file: migration14, tests: ['tests/provider-ingress.test.ts'],
    pattern: 'races an independently verified fetch against webhook settlement',
    edits: [
      [
        "        VALUES (payment_key, receipt.id, txid_current());\n      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);\n    ELSE\n",
        "        VALUES (payment_key, receipt.id, txid_current() + 4294967296);\n      PERFORM commerce_access.billing_finish_receipt(receipt.id, $5, 'processed', NULL, payment_key);\n    ELSE\n",
      ],
      [
        "  IF NEW.application_txid <> txid_current()\n    OR NOT EXISTS (\n      SELECT 1 FROM public.billing_payment_creations created\n      WHERE created.payment_id = NEW.payment_id AND created.created_txid = NEW.application_txid\n    )\n  THEN RAISE EXCEPTION 'Settlement provenance must bind a payment created in this transaction' USING ERRCODE = '23514'; END IF;",
        "  IF NEW.application_txid <> NEW.application_txid\n  THEN RAISE EXCEPTION 'Settlement provenance must bind a payment created in this transaction' USING ERRCODE = '23514'; END IF;",
      ],
      [
        "        AND provenance.application_txid = txid_current()\n",
        "        AND provenance.application_txid IS NOT NULL\n",
      ],
    ],
    assertion: 'the captured in-flight settlement transaction equals the committed application_txid',
  },
  {
    // 7.8.3 (Topic 7.8 §4.5 row 1): the duplicate resolution in record_verified_event
    // must stay scoped to the delivering merchant. Dropping the merchant
    // predicate lets one merchant's redelivery of a shared opaque webhook id
    // resolve the other merchant's receipt as well: the unscoped INTO STRICT
    // selects both receipts and the delivery fails closed instead of replaying
    // as its own duplicate.
    name: '7.8.3 redelivery identity ignores the merchant account',
    file: migration14, tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'two merchants records isolated receipts',
    edits: [[
      'WHERE event.merchant_account_id = $2 AND event.provider_event_id = $3 FOR UPDATE OF event;',
      'WHERE event.provider_event_id = $3 FOR UPDATE OF event;',
    ]],
    assertion: 'the first merchant redelivery is its own duplicate',
  },
  {
    // 7.8.3 (Topic 7.8 §4.5 row 6): the obligation window must never admit
    // provider_ingress_observations. A regressed reader that unions the
    // observation rows into read_billing_obligations — here backdated so they
    // sort before every real obligation and labeled with a store-accepted
    // kind, which is the shape the change would take in practice — displaces
    // the real window, and the saturation regression's complete-window
    // comparison detects it. The original 0014 definition cannot express this
    // mutation because it is created before the 0017 observation table
    // exists, so the control redefines the function at the end of migration
    // 0017 where the table is available.
    name: '7.8.3 observations admitted into the obligation window',
    file: migration17, tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'observation saturation',
    edits: [[
      'GRANT EXECUTE ON FUNCTION commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)\n  TO resume_commerce_runtime;',
      'GRANT EXECUTE ON FUNCTION commerce_access.has_provisioned_merchant_binding(public.governance_environment,text,uuid)\n  TO resume_commerce_runtime;\n--> statement-breakpoint\nCREATE OR REPLACE FUNCTION commerce_access.read_billing_obligations(bound_environment public.governance_environment, row_limit integer)\nRETURNS TABLE (kind text, record_id uuid, first_observed_at timestamptz, reason text)\nLANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$\n  WITH merchant_ids AS MATERIALIZED (\n    SELECT m.id FROM public.payment_merchant_accounts m WHERE m.environment = $1 AND commerce_access.billing_local($1)\n  ), obligations AS (\n    SELECT \'payment\'::text, p.id, p.created_at, \'requires_resolution\'::text\n      FROM public.payments p WHERE p.merchant_account_id IN (SELECT id FROM merchant_ids) AND p.status = \'requires_resolution\'\n    UNION ALL\n    SELECT \'receipt\', e.id, e.received_at, coalesce(e.last_error_code, \'processing_pending\')\n      FROM public.webhook_events e WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids)\n        AND (e.processing_state = \'quarantined\' OR (e.processing_state = \'received\' AND e.received_at <= clock_timestamp()))\n    UNION ALL\n    SELECT \'conflict\', f.id, f.received_at, \'identity_conflict\'\n      FROM public.billing_event_conflicts f JOIN public.webhook_events e ON e.id = f.original_event_id\n      WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids)\n    UNION ALL\n    SELECT \'delivery\', q.webhook_event_id, q.created_at, \'delivery_failed\'\n      FROM public.billing_outbox_events q JOIN public.webhook_events e ON e.id = q.webhook_event_id\n      WHERE e.merchant_account_id IN (SELECT id FROM merchant_ids) AND q.state = \'dead\'\n    UNION ALL\n    SELECT \'checkout\', c.id, c.created_at,\n      CASE WHEN d.checkout_id IS NULL THEN \'dispatch_evidence_missing\'\n        WHEN d.dispatch_state = \'dispatch_started_uncertain\' THEN \'dispatch_uncertain\' ELSE \'checkout_unresolved\' END\n      FROM public.checkouts c LEFT JOIN public.checkout_dispatch_state d ON d.checkout_id = c.id\n      WHERE c.state = \'pending\' AND c.merchant_account_id IN (SELECT id FROM merchant_ids)\n        AND (d.checkout_id IS NULL OR d.dispatch_state = \'dispatch_started_uncertain\'\n          OR (d.dispatch_state = \'dispatched\' AND c.expires_at <= clock_timestamp()))\n    UNION ALL\n    SELECT \'receipt\'::text, o.id, o.received_at - interval \'1 hour\', \'observation\'\n      FROM commerce_access.provider_ingress_observations o\n      WHERE o.environment = $1\n  )\n  SELECT * FROM obligations ORDER BY 3, 2, 1 LIMIT CASE WHEN $2 BETWEEN 1 AND 100 THEN $2 ELSE 0 END\n$$;',
    ]],
    assertion: 'seeding more observations than the obligation cap leaves the complete window identical',
  },
  {
    // 7.8.3 (Topic 7.8 §3.1): the raw body is verified before any JSON parsing
    // can influence authority. The mutation parses the event type before the
    // signature verification and acknowledges unsigned out-of-scope
    // deliveries as ignored — exactly the hazard of parsing first: the
    // parsed field alone would decide the outcome. A pure reorder with no
    // semantic change is observationally equivalent (parseStrictJson is
    // pure and both orders reject malformed input the same way), so the
    // control models the realistic coupling the order enables. The
    // regression detects it: an out-of-scope delivery signed by the wrong
    // key must be rejected by the signature check, never acknowledged as
    // ignored. The separate pure-reorder control checks execution order
    // independently of that disposition.
    name: '7.8.3 ingress parses before signature verification',
    file: 'packages/db/src/dodo-ingress.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'signed-envelope boundaries',
    edits: [[
      "      // Verify the exact raw body. No parsed field selects a key.\n      const verified = verifyDodoWebhook(delivery.headers, body, signing, Math.max(delivery.now, Date.now()))",
      "      try { if (JSON.parse(new TextDecoder().decode(body)).type === 'payment.failed') return { status: 200, disposition: 'ignored' } } catch {}\n      // Verify the exact raw body. No parsed field selects a key.\n      const verified = verifyDodoWebhook(delivery.headers, body, signing, Math.max(delivery.now, Date.now()))",
    ]],
    assertion: 'an unsigned out-of-scope delivery is rejected, never acknowledged as ignored',
  },
  {
    name: '7.8.3 canonical approval ignores credential references',
    file: migration17, tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'two merchants records isolated receipts',
    edits: [[
      "      AND a.target_evidence_digest = encode(sha256(convert_to(array_to_json(ARRAY[\n        'commerce-route.1', v.environment::text, bound_deployment, v.id::text, v.route_key,\n        v.version::text, s.id::text, s.founder_account_id::text, s.support_contact_ref,\n        m.id::text, m.provider, m.provider_merchant_ref, m.api_credential_ref, m.webhook_secret_ref,\n        v.seller_disclosure_ref, v.seller_disclosure_label,\n        (SELECT string_agg(code, ',' ORDER BY position)\n          FROM jsonb_array_elements_text(v.supported_markets) WITH ORDINALITY AS market(code, position)),\n        v.charge_currency, v.remittance_currency, v.bank_credit_currency, v.settlement_account_ref, v.evidence_ref\n      ])::text, 'UTF8')), 'hex')\n",
      '',
    ]],
    assertion: 'an incorrectly bound approval digest fails the canonical route check',
  },
  {
    // Preserve all signature and error dispositions, but parse eagerly.
    name: '7.8.3 pure parser reorder before signature verification',
    file: 'packages/db/src/dodo-webhook.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'signed-envelope boundaries',
    edits: [
      ['  const keys = new Map<string, string>()',
        '  let envelope: StrictJson | undefined\n  let parseFailed = false\n  let parseError: unknown\n' +
        '  try { envelope = parseStrictJson(body) } catch (error) { parseFailed = true; parseError = error }\n' +
        '  const keys = new Map<string, string>()'],
      ['    const envelope = parseStrictJson(body)', '    if (parseFailed) throw parseError'],
    ],
    assertion: 'the raw body never enters the parser before signature verification',
  },
  {
    name: '7.8.3 complete first acknowledgment reaches the caller',
    file: 'packages/db/tests/dodo-webhook-ingress.test.ts',
    tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'a lost acknowledgment',
    // Disable the injected network loss and let Connection: close deliver
    // the entire reply before the client closes.
    edits: [['  outgoing.destroy()\n  await clientClosed.promise', '  releaseFirstReply.resolve()\n  await clientClosed.promise']],
    assertion: 'the caller received zero acknowledgment bytes after commit',
  },
  {
    name: '7.8.3 verifier retry timer ignores disconnect',
    file: 'packages/db/src/dodo-outbound.ts',
    tests: ['tests/dodo-reconciliation-driver.test.ts'], pattern: 'entered verifier retry',
    edits: [['await delay(retry, undefined, { signal: request.signal })', 'await delay(retry)']],
    assertion: 'the verifier aborts its active retry timer on disconnect',
  },
  ...[
    ['eligible checkout replay is suppressed', '      return providerStart(candidate, sentAt)',
      '      return prior', 'timeout'],
    ['qualified checkout replay ignores body drift', '      if (!isDeepStrictEqual(candidate, durable.request)) return prior\n',
      '', 'body_drift'],
    ['qualified checkout replay ignores quote expiry', '      if (sentAt + ttl > quoteExpiry) return prior\n',
      '', 'quote_expires'],
    ['qualified checkout replay extends retention', '      if (sentAt >= firstStart + retention) return prior',
      '      if (sentAt > firstStart + retention) return prior', 'at_retention'],
  ].map(([name, before, after, scenario]) => ({
    name: '7.8.3 fixture ' + name,
    file: 'packages/db/tests/dodo-checkout-dispatch.test.ts',
    tests: ['tests/dodo-checkout-dispatch.test.ts'], pattern: 'fixture-qualified checkout',
    edits: [[before, after]],
    assertion: `provider POST count for fixture case ${scenario}`,
  })),
  {
    // 7.8.3 (Topic 7.8 §3.2 / §4.5 row 3): evidence writes must bind the
    // caller-captured active publication UUID. Removing both stale-publication
    // EXISTS checks in record_dodo_evidence (the pre-write gate and the
    // post-write recheck) lets a delivery whose publication moved between
    // the scope read and the evidence write commit anyway. The regression
    // detects it: a publication change during the delivery body read must
    // return 503 with nothing recorded, never an acknowledged receipt.
    name: '7.8.3 stale publication accepted for evidence',
    file: migration17, tests: ['tests/dodo-webhook-ingress.test.ts'], pattern: 'publication change during a delivery',
    edits: [
      [
        "    OR binding.generation::text IS DISTINCT FROM evidence->>'binding_generation'\n    OR NOT EXISTS (SELECT FROM commerce_access.dodo_policy(scope.environment) policy WHERE policy.publication_id = $2)\n",
        "    OR binding.generation::text IS DISTINCT FROM evidence->>'binding_generation'\n",
      ],
      [
        "    IF commerce_access.dodo_scope() IS DISTINCT FROM scope\n      OR NOT EXISTS (SELECT FROM commerce_access.dodo_policy(scope.environment) policy WHERE policy.publication_id = $2)\n",
        "    IF commerce_access.dodo_scope() IS DISTINCT FROM scope\n",
      ],
    ],
    assertion: 'a stale publication binding is never acknowledged',
  },
]

// --inventory derives the registered control set programmatically from this
// runner's own controls definition (including controls generated by spread
// mappings, which literal `grep` counts understate) and exits without
// touching the database or git. Verification records cite these counts
// instead of hand counts.
if (process.argv.includes('--inventory')) {
  const names = controls.map((control) => control.name)
  assert.equal(new Set(names).size, names.length, 'Registered control names must be unique')
  const duplicates = names.filter((name, index) => names.indexOf(name) !== index)
  assert.deepEqual(duplicates, [])
  console.log(JSON.stringify({ registered: names.length, controls: names }, null, 2))
  process.exit(0)
}

assert.ok(process.env.TEST_DATABASE_URL, 'Provide TEST_DATABASE_URL for a disposable PostgreSQL test cluster')
const ref = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${process.argv[2] ?? 'HEAD'}^{commit}`],
  { cwd: repo, encoding: 'utf8' }).trim()
const temporary = mkdtempSync(join(tmpdir(), 'rezi-commerce-mutations-'))
const checkout = join(temporary, 'worktree')
let added = false

function test(files = ['tests/commerce-store-entrypoints.test.ts'], pattern, timeout = 150_000) {
  const { status, stdout, stderr, error } = spawnSync(process.execPath,
    ['--disable-warning=ExperimentalWarning', '--test', '--test-concurrency=1',
      ...(pattern ? ['--test-name-pattern', pattern] : []), ...files],
    { cwd: join(checkout, 'packages/db'), encoding: 'utf8', timeout })
  if (error) throw error
  return { status, output: stdout + stderr }
}

const selected = process.argv[3] ? controls.filter((control) => control.name.startsWith(process.argv[3])) : controls
assert.ok(selected.length, 'At least one mutation control must match')
const baselineFiles = [...new Set(selected.flatMap((control) => control.tests ?? ['tests/commerce-store-entrypoints.test.ts']))]

try {
  execFileSync('git', ['worktree', 'add', '--quiet', '--detach', checkout, ref], { cwd: repo })
  added = true
  execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'],
    { cwd: checkout, env: { ...process.env, CI: 'true' }, stdio: 'inherit', timeout: 120_000 })
  const baseline = test(baselineFiles, undefined, 900_000)
  assert.equal(baseline.status, 0, baseline.output)
  console.log(`Baseline ${ref}: pass`)

  for (const control of selected) {
    const file = join(checkout, control.file)
    const original = readFileSync(file, 'utf8')
    let mutated = original
    for (const [before, after] of control.edits) {
      assert.equal(mutated.split(before).length, 2, `Unique mutation site required for ${control.name}`)
      // Function-form replacement: the plain string form would interpret the
      // replacement's `$` patterns (`$$` collapses to a single `$`, corrupting
      // SQL dollar-quoting and parameter references), while the function form
      // inserts the replacement verbatim.
      mutated = mutated.replace(before, () => after)
    }
    try {
      writeFileSync(file, mutated)
      const result = test(control.tests, control.pattern)
      // Accept both the Node 22 structured detail (`error: '<message>'` inside a `---` block)
      // and the Node 24 failure header (`AssertionError [ERR_ASSERTION]: <message>`), so the
      // controls run under either toolchain. Node 24 also names the awaited promise in
      // `assert.rejects` failures ("Missing expected rejection (name): …") and prints
      // diagnostic lines with trailing commas; both forms carry the exact same assertion
      // text, so recognizing them changes no control's detection strength.
      const headerPattern = new RegExp(`AssertionError \\[ERR_ASSERTION\\]: (?:Missing expected rejection(?: \\([^)]*\\))?: )?${control.assertion.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}\n`)
      const assertion = result.output.split('  ---\n').some(block => {
        const lines = block.split('\n').map(line => line.trim())
        return lines.some(line => line === "code: 'ERR_ASSERTION'" || line === "code: 'ERR_ASSERTION',") &&
          (lines.includes(`error: '${control.assertion}'`) ||
            lines.some(line => line.startsWith('error: \'Missing expected rejection') && line.endsWith(`: ${control.assertion}'`)) ||
            block.includes(control.assertion))
      }) || headerPattern.test(result.output)
      assert.equal(result.status, 1, `${control.name} must fail an assertion\n${result.output}`)
      assert.ok(assertion,
        `${control.name} did not reach the intended assertion\n${result.output}`)
      console.log(`${control.name}: ${control.assertion}`)
    } finally {
      writeFileSync(file, original)
    }
  }
} finally {
  if (added) execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: repo })
  rmSync(temporary, { recursive: true, force: true })
}
