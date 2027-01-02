import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { isAuthApiPath, routes } from '@resume-studio/config/routes'
import { authIngress } from '../src/auth.ts'
import { authContract } from '../src/auth-routes.ts'
import {
  checkoutAdmissionRequest, checkoutDispatchRequest, checkoutQuoteQuery, checkoutStatus, checkoutStatusPolling,
  commerceContract, passStatus, passStatusError, publicOffersView,
} from '../src/commerce.ts'
import { eligibilityContract, eligibilityError } from '../src/eligibility.ts'
import { gatewayRouteList, gatewayRoutes, matchGatewayRoute } from '../src/gateway.ts'
import { governanceContract, validateSettingsResult } from '../src/governance.ts'
import { policyContract, policyError, policyView } from '../src/policy.ts'
import { privacyContract, privacyError } from '../src/privacy.ts'

test('R-4 gatewayRouteList covers every isAuthApiPath route uniquely with matching actions and schemas', () => {
  const expectedPaths = [
    routes.authSession,
    routes.authAccount,
    routes.privacy,
    routes.privacyConsent,
    routes.eligibility,
    routes.eligibilityAttestation,
    routes.policy,
    routes.apiPassStatus,
    routes.apiCheckoutStatus,
    routes.apiCheckoutQuote,
    routes.apiCheckoutAdmission,
    routes.apiCheckoutDispatch,
    routes.policyAcceptance,
  ]
  assert.deepEqual(gatewayRouteList.map((r) => r.path), expectedPaths)
  for (const route of gatewayRouteList) {
    assert.equal(isAuthApiPath(route.path), true, route.path)
    assert.equal(matchGatewayRoute(route.path), route)
    assert.equal(gatewayRoutes[route.path], route)
    if (route.method === 'POST') {
      assert.ok(route.action)
      assert.ok(route.bodyLimit && route.bodyLimit > 0)
      assert.ok(route.input)
    } else {
      assert.equal(route.action, undefined)
      assert.equal(route.input, undefined)
    }
  }
  assert.equal(matchGatewayRoute('/api/unknown'), undefined)
  assert.equal(matchGatewayRoute(routes.apiPresentation), undefined)
  assert.equal(isAuthApiPath(routes.apiPresentation), false)
  // Topic 12.1 §5 12.1.4: the pass-status read and the Topic 12.3 §6 checkout-status read
  // are the only commerce routes on the authenticated gateway path; the public offers
  // projection is a public endpoint outside both sets.
  assert.equal(matchGatewayRoute(routes.apiPassStatus)?.method, 'GET')
  assert.equal(matchGatewayRoute(routes.apiPassStatus)?.successSchema, passStatus)
  assert.equal(matchGatewayRoute(routes.apiCheckoutStatus)?.method, 'GET')
  assert.equal(matchGatewayRoute(routes.apiCheckoutStatus)?.successSchema, checkoutStatus)
  // Topic 12.3 §§1.2–1.3 (checkpoint 12.3.2): the checkout quote/admission/dispatch
  // entry points join the authenticated gateway path — the quote as a closed GET query,
  // the two writes with the explicit commerce action, body limit and input contract.
  assert.equal(matchGatewayRoute(routes.apiCheckoutQuote)?.method, 'GET')
  assert.equal(matchGatewayRoute(routes.apiCheckoutQuote)?.query, checkoutQuoteQuery)
  assert.equal(matchGatewayRoute(routes.apiCheckoutAdmission)?.action, authIngress.commerce)
  assert.equal(matchGatewayRoute(routes.apiCheckoutAdmission)?.input, checkoutAdmissionRequest)
  assert.equal(matchGatewayRoute(routes.apiCheckoutDispatch)?.action, authIngress.commerce)
  assert.equal(matchGatewayRoute(routes.apiCheckoutDispatch)?.input, checkoutDispatchRequest)
  assert.equal(matchGatewayRoute(routes.apiPublicOffers), undefined)
  assert.equal(matchGatewayRoute(routes.apiPublicCommerce), undefined)
  assert.equal(isAuthApiPath(routes.apiPublicOffers), false)
  assert.equal(isAuthApiPath(routes.apiPublicCommerce), false)
})

test('R-4 API contract routes align with routes.ts and validate input/output schemas', () => {
  assert.equal(authContract.session['~orpc'].route.path, routes.authSession)
  assert.equal(authContract.account['~orpc'].route.path, routes.authAccount)
  assert.equal(privacyContract.view['~orpc'].route.path, routes.privacy)
  assert.equal(privacyContract.consent['~orpc'].route.path, routes.privacyConsent)
  assert.equal(eligibilityContract.view['~orpc'].route.path, routes.eligibility)
  assert.equal(eligibilityContract.attestation['~orpc'].route.path, routes.eligibilityAttestation)
  assert.equal(policyContract.view['~orpc'].route.path, routes.policy)
  assert.equal(policyContract.acceptance['~orpc'].route.path, routes.policyAcceptance)
  assert.equal(commerceContract.publicOffers['~orpc'].route.method, 'GET')
  assert.equal(commerceContract.publicOffers['~orpc'].route.path, routes.apiPublicOffers)
  assert.equal(commerceContract.passStatus['~orpc'].route.method, 'GET')
  assert.equal(commerceContract.passStatus['~orpc'].route.path, routes.apiPassStatus)
  assert.equal(commerceContract.checkoutStatus['~orpc'].route.method, 'GET')
  assert.equal(commerceContract.checkoutStatus['~orpc'].route.path, routes.apiCheckoutStatus)

  const opsPrefix = `/api${routes.operations}/`
  for (const endpoint of Object.values(governanceContract)) {
    const route = endpoint['~orpc'].route
    assert.ok(route.path?.startsWith(opsPrefix), `Unexpected ops route prefix: ${route.path}`)
  }

  // validateSettingsResult accepts both valid effects and structured findings
  assert.equal(validateSettingsResult.safeParse({
    status: 'valid',
    base: null,
    effects: [{ section: 'presentation', scope: 'public', capabilities: ['public.presentation'] }],
  }).success, true)
  assert.equal(validateSettingsResult.safeParse({
    status: 'invalid',
    findings: [{ code: 'no_change', path: 'changes', message: 'Supply a change to effective policy.' }],
    truncated: false,
  }).success, true)

  // Schema checks reject extra fields and allow expected errors
  assert.equal(privacyError.safeParse({ status: 'unavailable' }).success, true)
  assert.equal(eligibilityError.safeParse({ status: 'market_unavailable', extra: true }).success, false)
  assert.equal(policyError.safeParse({ status: 'stale_policy' }).success, true)
  assert.equal(policyError.safeParse({ status: 'scope_unavailable', extra: true }).success, false)
  assert.equal(policyView.safeParse({ status: 'unavailable' }).success, true)
  assert.ok(foundationPresentation.brand['--rs-brand-primary'])
})

test('Topic 12.1 §5 12.1.4 commerce endpoint contracts stay allowlisted and typed', () => {
  // The pass-status read resolves exactly the two approved coverage states (§2.3) and
  // rejects any unexpected field.
  assert.deepEqual(passStatus.parse({ status: 'no_effective_pass', pendingCheckout: true }),
    { status: 'no_effective_pass', pendingCheckout: true })
  assert.equal(passStatus.safeParse({ status: 'no_effective_pass' }).success, false)
  assert.equal(passStatus.safeParse({ status: 'no_effective_pass', pendingCheckout: true, checkoutId: 'secret' }).success, false)
  assert.equal(passStatusError.safeParse({ status: 'commerce_unavailable' }).success, true)
  assert.equal(passStatusError.safeParse({ status: 'commerce_unavailable', trace: randomUUID() }).success, true)
  assert.equal(passStatusError.safeParse({ status: 'enrollment_closed' }).success, false)
  assert.equal(passStatusError.safeParse({ status: 'offer_unavailable' }).success, false)
  assert.equal(passStatusError.safeParse({ status: 'access_denied', extra: true }).success, false)

  // The public offers view allowlists exactly the published projection fields and denies
  // internal route/merchant/credential/founder identifiers (§2.3).
  const offered = publicOffersView.safeParse({
    status: 'available',
    version: 'offers.1',
    offers: [{
      offerId: 'pass.synthetic', market: 'SYNTH-AA', currency: 'CAD', amountMinor: 1000,
      durationDays: 30, refundTermsRef: 'terms.1', expiryTermsSummary: 'Pass terms summary',
      sellerDisclosureLabel: 'Verification Merchant of Record',
    }],
  })
  assert.equal(offered.success, true)
  assert.equal(publicOffersView.safeParse({ status: 'unavailable' }).success, true)
  assert.equal(publicOffersView.safeParse({ status: 'unavailable', reason: 'detail' }).success, false)
  for (const internal of ['routeVersionId', 'providerPriceRef', 'merchantAccountId', 'apiCredentialRef']) {
    assert.equal(publicOffersView.safeParse({
      status: 'available', version: 'offers.1',
      offers: [{
        offerId: 'pass.synthetic', market: 'SYNTH-AA', currency: 'CAD', amountMinor: 1000,
        durationDays: 30, refundTermsRef: 'terms.1', expiryTermsSummary: 'Pass terms summary',
        sellerDisclosureLabel: 'Verification Merchant of Record', [internal]: 'leak',
      }],
    }).success, false, internal)
  }
})

test('the checkout status polling contract enforces the cross-field ordering at every parse boundary', () => {
  const polling = checkoutStatusPolling
  assert.ok(polling.safeParse({ initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000 }).success)
  assert.ok(polling.safeParse({ initialMs: 30000, maxDelayMs: 30000, maxDurationMs: 300000 }).success)
  assert.ok(!polling.safeParse({ initialMs: 30000, maxDelayMs: 1000, maxDurationMs: 120000 }).success,
    'initial above the delay cap must reject')
  assert.ok(!polling.safeParse({ initialMs: 2000, maxDelayMs: 30000, maxDurationMs: 1000 }).success,
    'initial above the visit duration must reject')
  // The union schema applies the same ordering to a full selected view.
  const view = {
    status: 'selected', selection: 'unresolved', state: 'pending_preparing',
    checkoutLifecycle: 'pending', dispatchPhase: 'not_dispatched', paymentDisposition: null,
    expiresAt: '2027-01-01T00:00:00.000Z',
    purchasedTerms: {
      durationDays: 30, refundTermsRef: 'refund.1', expiryTermsRef: 'refund.1',
      allowances: { allowancesSchemaVersion: 1, units: [{ unit: 'ai.completions.budget', definitionVersion: 1, included: 4 }] },
    },
    pendingCheckout: true, effectivePassForSelectedCheckout: false,
    polling: { initialMs: 30000, maxDelayMs: 1000, maxDurationMs: 120000 },
  } as const
  assert.ok(!checkoutStatus.safeParse(view).success, 'a cross-field-invalid polling triple rejects the view')
  assert.ok(checkoutStatus.safeParse({ ...view, polling: { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000 } }).success)
})
