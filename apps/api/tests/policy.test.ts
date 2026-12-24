import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { authIngress } from '@resume-studio/api-contract/auth'
import { createClerkVerifier } from '@resume-studio/auth'
import { AuthRateLimited } from '@resume-studio/rate-limit'
import { legalProjectionSnapshot, publicLegalProjection } from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { PolicyError, ProtectedDomainError } from '@resume-studio/db/policy'
import { legalPolicyFixture } from '../../../packages/config/tests/legal-fixture.ts'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import { createApi } from '../src/app.ts'
import { purchaseAdmissionGuard } from '../src/policy.ts'

const baseFixture = verificationRuntimeFixture('test')
const legalPolicy = legalPolicyFixture('test')
const runtimeFixture = { ...baseFixture, policies: { ...baseFixture.policies, legal: legalPolicy } }
const runtimeContext = verificationRuntimeContext(deployment)
const accountId = 'baa57201-9fa7-4a90-8a7d-f9778154d91c'
const headers = {
  [authIngress.gateway]: deployment.gatewaySecret,
  [authIngress.clientIp]: '127.0.0.1',
  origin: deployment.origin,
  'sec-fetch-site': 'same-origin',
  cookie: `__session=${sessionToken()}`,
}
const policyHeaders = { ...headers, [authIngress.action]: authIngress.policy, 'content-type': 'application/json' }
const protectedHeaders = { ...headers, [authIngress.action]: authIngress.protected, 'content-type': 'application/json' }

const docVersions = {
  'terms-of-service': {
    version: legalPolicy.contractual.documents['terms-of-service'].version,
    digestSha256: legalPolicy.contractual.documents['terms-of-service'].digestSha256,
  },
  'refund-pass-terms': {
    version: legalPolicy.contractual.documents['refund-pass-terms'].version,
    digestSha256: legalPolicy.contractual.documents['refund-pass-terms'].digestSha256,
  },
}

test('enforces policy API security, query validation, acceptance lifecycle, purchaseAdmissionGuard commit buffer and telemetry redaction', async (t) => {
  let active = true
  let accountStatus: 'verified' | 'setup_required' | 'access_denied' = 'verified'
  let available = true
  let failRead = false
  let failAccept = false
  let limited = false
  let legalSnap = legalProjectionSnapshot('test', publicLegalProjection(1, legalPolicy))
  let latestAcceptance: {
    acceptanceId: string
    sourceContext: 'checkout_gate' | 'settings' | 'reacceptance_notice'
    sectionVersion: string
    contractualVersion: string
    materialVersion: string
    bundleDigestSha256: string
    documentVersions: typeof docVersions
    noticeDocumentVersion: string | null
    noticeDigestSha256: string | null
    acceptedMarket: string | null
    acceptedOfferId: string | null
    acceptedAt: string
  } | null = null
  const receipts = new Map<string, {
    digest: string
    receipt: {
      status: 'recorded'
      decision: 'accepted'
      acceptanceId: string
      sourceContext: 'checkout_gate' | 'settings' | 'reacceptance_notice'
      sectionVersion: string
      contractualVersion: string
      materialVersion: string
      bundleDigestSha256: string
      documentVersions: typeof docVersions
      noticeDocumentVersion: string | null
      noticeDigestSha256: string | null
      acceptedMarket: string | null
      acceptedOfferId: string | null
      acceptedAt: string
    }
  }>()
  const reports: Array<{ outcome: string; elapsedMs: number; environment: string; policyVersion?: string; trace: string }> = []
  let readinessChecks = 0

  const clerk = createClerkVerifier(deployment, async (url) => {
    if (new URL(String(url)).pathname === '/v1/environment') {
      return Response.json({ user_settings: { sign_up: { mode: 'restricted' } } })
    }
    return Response.json(providerSession({ status: active ? 'active' : 'revoked' }))
  })

  const projected = publicLegalProjection(1, legalPolicy)
  assert.equal(projected.status, 'available')
  if (projected.status !== 'available') assert.fail()

  const authDeps = {
    deployment,
    clerk,
    store: {
      resolve: async () => accountStatus === 'verified' ? { status: 'verified' as const, accountId } : { status: accountStatus },
      provision: async () => { assert.fail('policy routes must not provision') },
    },
    limiter: {
      reserve: async () => {
        if (limited) throw new AuthRateLimited(30)
        return () => undefined
      },
    },
    runtimeContext,
    currentRuntime: () => runtimeFixture,
    report: (event: (typeof reports)[number]) => reports.push(event),
  }

  let admissionError: 'none' | 'eligibility_required' | 'stale_policy' | 'domain_error' | 'commit_boundary' = 'none'
  const policyStore = {
    environment: 'test' as const,
    issuer: deployment.issuer,
    async checkReadiness() { readinessChecks++ },
    async read(actor: { accountId: string }, _ctx: unknown, query?: { market?: string; offerId?: string }) {
      assert.equal(actor.accountId, accountId)
      if (failRead) throw new PolicyError('unavailable')
      if (!available) return { status: 'unavailable' as const }
      const acceptanceStatus = !latestAcceptance
        ? 'acceptance_required' as const
        : (query?.market && latestAcceptance.acceptedMarket && latestAcceptance.acceptedMarket !== query.market)
          ? 'scope_mismatch' as const
          : 'accepted_current' as const
      return {
        status: 'available' as const,
        acceptanceStatus,
        appliesToClarification: false,
        requestedScopeSupported: query?.market !== 'SYNTH-XX',
        purchasedTermsPreserved: true,
        policy: {
          policyVersion: projected.policyVersion,
          notice: projected.notice,
          contractual: projected.contractual,
        },
        latestAcceptance,
      }
    },
    async accept(actor: { accountId: string }, input: {
      requestId: string
      expectedContractualVersion: string
      expectedBundleDigest: string
      market?: string
      offerId?: string
      sourceContext: 'checkout_gate' | 'settings' | 'reacceptance_notice'
    }) {
      assert.equal(actor.accountId, accountId)
      if (failAccept) throw new PolicyError('unavailable')
      const digest = JSON.stringify({
        expectedContractualVersion: input.expectedContractualVersion,
        expectedBundleDigest: input.expectedBundleDigest,
        market: input.market ?? null,
        offerId: input.offerId ?? null,
        sourceContext: input.sourceContext,
      })
      const existing = receipts.get(input.requestId)
      if (existing) {
        if (existing.digest !== digest) throw new PolicyError('idempotency_conflict')
        return existing.receipt
      }
      if (!available) throw new PolicyError('policy_unavailable')
      if (input.market === 'SYNTH-XX') throw new PolicyError('scope_unavailable')
      if (input.expectedContractualVersion !== legalPolicy.contractual.version ||
          input.expectedBundleDigest !== legalPolicy.contractual.bundleDigestSha256) {
        throw new PolicyError('stale_policy')
      }
      const receipt = {
        status: 'recorded' as const,
        decision: 'accepted' as const,
        acceptanceId: randomUUID(),
        sourceContext: input.sourceContext,
        sectionVersion: legalPolicy.version,
        contractualVersion: legalPolicy.contractual.version,
        materialVersion: legalPolicy.contractual.materialVersion,
        bundleDigestSha256: legalPolicy.contractual.bundleDigestSha256,
        documentVersions: docVersions,
        noticeDocumentVersion: null,
        noticeDigestSha256: null,
        acceptedMarket: input.market ?? null,
        acceptedOfferId: input.offerId ?? null,
        acceptedAt: '2026-12-22T12:00:00.000Z',
      }
      receipts.set(input.requestId, { digest, receipt })
      latestAcceptance = { ...receipt }
      return receipt
    },
    async withPurchaseAdmission<T>(
      actor: { accountId: string },
      _ctx: unknown,
      request: { market: string; offerId: string },
      run: (tx: never, admission: {
        accountId: string
        eligibilityEventId: string
        eligibilityPublicationId: string
        eligibilityPolicyVersion: string
        eligibilityStatementVersion: string
        eligibilityQualificationId: string
        acceptanceId: string
        policyPublicationId: string
        policyCatalogId: string
        contractualVersion: string
        materialVersion: string
        bundleDigestSha256: string
        documentVersions: typeof docVersions
        noticeDocumentVersion: string | null
        noticeDigestSha256: string | null
        legalQualificationId: string
        acceptedAt: string
        recheck: () => Promise<never>
      }) => Promise<T>,
    ): Promise<T> {
      assert.equal(actor.accountId, accountId)
      assert.equal(request.market, 'SYNTH-AA')
      if (admissionError === 'eligibility_required') throw new PolicyError('eligibility_required')
      if (admissionError === 'stale_policy') throw new PolicyError('stale_policy')
      const admission = {
        accountId,
        eligibilityEventId: randomUUID(),
        eligibilityPublicationId: randomUUID(),
        eligibilityPolicyVersion: 'elig.1',
        eligibilityStatementVersion: 'stmt.1',
        eligibilityQualificationId: 'qual-a.1',
        acceptanceId: latestAcceptance?.acceptanceId ?? randomUUID(),
        policyPublicationId: randomUUID(),
        policyCatalogId: randomUUID(),
        contractualVersion: legalPolicy.contractual.version,
        materialVersion: legalPolicy.contractual.materialVersion,
        bundleDigestSha256: legalPolicy.contractual.bundleDigestSha256,
        documentVersions: docVersions,
        noticeDocumentVersion: null,
        noticeDigestSha256: null,
        legalQualificationId: legalPolicy.qualification,
        acceptedAt: '2026-12-22T12:00:00.000Z',
        recheck: async () => admission as never,
      }
      const fakeTx = { execute: async () => ({ rows: [] }) } as never
      const result = await run(fakeTx, admission as never)
      if (admissionError === 'commit_boundary') {
        throw new PolicyError('policy_unavailable')
      }
      return result
    },
  }

  const { app } = createApi(
    fixtureBindings,
    async () => {},
    authDeps,
    undefined,
    undefined,
    undefined,
    { readLegalSnapshot: () => legalSnap, policy: policyStore },
  )

  const guard = purchaseAdmissionGuard(authDeps, policyStore)
  app.post('/api/test-policy-guard', guard(async (_request, reply, { admission, tx }) => {
    assert.ok(tx)
    reply.code(201).header('x-admitted', 'yes').send({ acceptanceId: admission.acceptanceId })
    if (admissionError === 'domain_error') {
      throw new ProtectedDomainError('conflict', 'checkout_already_exists', 409)
    }
  }))

  await app.ready()
  t.after(() => app.close())
  assert.equal(readinessChecks, 1)

  // Public /api/legal endpoint with no-store & foreign-environment fail-closed check
  const legalOk = await app.inject({ method: 'GET', url: routes.apiPublicLegal })
  assert.equal(legalOk.statusCode, 200)
  assert.equal(legalOk.headers['cache-control'], 'no-store')
  assert.equal(legalOk.json().projection.status, 'available')

  legalSnap = legalProjectionSnapshot('development', publicLegalProjection(1, legalPolicy))
  const legalWrongEnv = await app.inject({ method: 'GET', url: routes.apiPublicLegal })
  assert.equal(legalWrongEnv.statusCode, 200)
  assert.equal(legalWrongEnv.json().projection.status, 'unavailable')

  // Unauthenticated / untrusted / bad query checks
  assert.equal((await app.inject({ method: 'GET', url: routes.policy })).statusCode, 403)
  assert.equal((await app.inject({ method: 'GET', url: routes.policy, headers: { ...headers, cookie: '' } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: `${routes.policy}?unknown=1`, headers })).statusCode, 400)
  assert.equal((await app.inject({ method: 'GET', url: `${routes.policy}?market=us`, headers })).statusCode, 400)

  const view0 = await app.inject({ method: 'GET', url: `${routes.policy}?market=SYNTH-AA`, headers })
  assert.equal(view0.statusCode, 200)
  assert.equal(view0.headers['cache-control'], 'no-store')
  assert.equal(view0.json().acceptanceStatus, 'acceptance_required')

  // CSRF / strict body validation on POST /api/policy/acceptance
  assert.equal((await app.inject({
    method: 'POST', url: routes.policyAcceptance,
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify({}),
  })).statusCode, 403)
  assert.equal((await app.inject({
    method: 'POST', url: routes.policyAcceptance,
    headers: policyHeaders,
    payload: JSON.stringify({ requestId: randomUUID(), extra: true }),
  })).statusCode, 400)

  const reqId = randomUUID()
  const acceptBody = {
    requestId: reqId,
    expectedContractualVersion: legalPolicy.contractual.version,
    expectedBundleDigest: legalPolicy.contractual.bundleDigestSha256,
    market: 'SYNTH-AA',
    offerId: 'offer-pass-30d',
    sourceContext: 'checkout_gate' as const,
  }
  const acceptRes = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders, payload: JSON.stringify(acceptBody),
  })
  assert.equal(acceptRes.statusCode, 200)
  const receipt = acceptRes.json()
  assert.equal(receipt.status, 'recorded')
  assert.equal(receipt.contractualVersion, legalPolicy.contractual.version)

  const replayRes = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders, payload: JSON.stringify(acceptBody),
  })
  assert.equal(replayRes.statusCode, 200)
  assert.equal(replayRes.json().acceptanceId, receipt.acceptanceId)

  const conflictRes = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders,
    payload: JSON.stringify({ ...acceptBody, market: 'SYNTH-BB' }),
  })
  assert.equal(conflictRes.statusCode, 409)
  assert.equal(conflictRes.json().status, 'idempotency_conflict')

  const scopeBad = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders,
    payload: JSON.stringify({ ...acceptBody, requestId: randomUUID(), market: 'SYNTH-XX' }),
  })
  assert.equal(scopeBad.statusCode, 403)
  assert.equal(scopeBad.json().status, 'scope_unavailable')

  const staleRes = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders,
    payload: JSON.stringify({ ...acceptBody, requestId: randomUUID(), expectedContractualVersion: 'contract.stale' }),
  })
  assert.equal(staleRes.statusCode, 409)
  assert.equal(staleRes.json().status, 'stale_policy')

  // Unavailable states
  available = false
  const viewUnavailable = await app.inject({ method: 'GET', url: routes.policy, headers })
  assert.equal(viewUnavailable.statusCode, 200)
  assert.equal(viewUnavailable.json().status, 'unavailable')
  failRead = true
  const read503 = await app.inject({ method: 'GET', url: routes.policy, headers })
  assert.equal(read503.statusCode, 503)
  assert.ok(read503.json().trace)
  failRead = false
  failAccept = true
  const accept503 = await app.inject({
    method: 'POST', url: routes.policyAcceptance, headers: policyHeaders,
    payload: JSON.stringify({ ...acceptBody, requestId: randomUUID() }),
  })
  assert.equal(accept503.statusCode, 503)
  assert.ok(accept503.json().trace)
  failAccept = false
  available = true

  // purchaseAdmissionGuard: buffers response until TX & commit boundary succeed
  assert.equal((await app.inject({
    method: 'POST', url: '/api/test-policy-guard', headers: protectedHeaders,
    payload: JSON.stringify({ market: 'bad', offerId: 'offer-pass-30d' }),
  })).statusCode, 400)

  const guardOk = await app.inject({
    method: 'POST', url: '/api/test-policy-guard', headers: protectedHeaders,
    payload: JSON.stringify({ market: 'SYNTH-AA', offerId: 'offer-pass-30d' }),
  })
  assert.equal(guardOk.statusCode, 201)
  assert.equal(guardOk.headers['x-admitted'], 'yes')
  assert.equal(guardOk.json().acceptanceId, receipt.acceptanceId)

  admissionError = 'domain_error'
  const guardDomain = await app.inject({
    method: 'POST', url: '/api/test-policy-guard', headers: protectedHeaders,
    payload: JSON.stringify({ market: 'SYNTH-AA', offerId: 'offer-pass-30d' }),
  })
  assert.equal(guardDomain.statusCode, 409)
  assert.equal(guardDomain.headers['x-admitted'], undefined)
  assert.equal(guardDomain.json().status, 'checkout_already_exists')

  admissionError = 'commit_boundary'
  const guardBoundary = await app.inject({
    method: 'POST', url: '/api/test-policy-guard', headers: protectedHeaders,
    payload: JSON.stringify({ market: 'SYNTH-AA', offerId: 'offer-pass-30d' }),
  })
  assert.equal(guardBoundary.statusCode, 503)
  assert.equal(guardBoundary.headers['x-admitted'], undefined)
  assert.equal(guardBoundary.json().status, 'policy_unavailable')
  admissionError = 'none'

  // Rate limit + revoked session + telemetry redaction check
  limited = true
  const rateRes = await app.inject({ method: 'GET', url: routes.policy, headers })
  assert.equal(rateRes.statusCode, 429)
  assert.equal(rateRes.headers['retry-after'], '30')
  limited = false

  active = false
  assert.equal((await app.inject({ method: 'GET', url: routes.policy, headers })).statusCode, 401)
  active = true
  accountStatus = 'setup_required'
  assert.equal((await app.inject({ method: 'GET', url: routes.policy, headers })).statusCode, 403)

  assert.ok(reports.length > 0)
  const serializedReports = JSON.stringify(reports)
  assert.doesNotMatch(serializedReports, /SYNTH-AA|offer-pass-30d|127\.0\.0\.1|baa57201|user_/)
})
