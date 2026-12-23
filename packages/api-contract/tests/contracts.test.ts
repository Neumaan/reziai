import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foundationPresentation } from '@resume-studio/config/presentation'
import { isAuthApiPath, routes } from '@resume-studio/config/routes'
import { authContract } from '../src/auth-routes.ts'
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
