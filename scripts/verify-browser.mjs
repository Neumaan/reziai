import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const axe = require('axe-core')

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

function findBrowserBinary() {
  // BROWSER_BIN lets local verification target an explicit Chromium binary; CI and the
  // standard environments keep using the fixed candidate list.
  const override = process.env.BROWSER_BIN
  if (override) {
    if (!existsSync(override)) throw new Error(`BROWSER_BIN does not exist: ${override}`)
    return override
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/brave-browser',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`No Chromium-based browser found in standard paths (${candidates.join(', ')})`)
}

// A bounded delay used only by the scenario servers to reproduce late-arriving refreshed
// content deterministically (#215, #220): the post-409 policy/eligibility reloads land after
// the synchronous stale notice, so the harness waits for the refreshed state instead of
// reading it immediately.
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function safeStaticPath(root, pathname) {
  const normalized = normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, '')
  const resolved = join(root, normalized === '/' ? 'index.html' : normalized)
  if (!resolved.startsWith(root)) return undefined
  return resolved
}

function startStaticServers() {
  const webDist = join(process.cwd(), 'apps/web/dist')
  const protoDist = join(process.cwd(), 'apps/web/prototype/dist')
  const marketingClient = join(process.cwd(), 'apps/marketing/dist/client')
  for (const dir of [webDist, protoDist, marketingClient]) {
    if (!existsSync(dir)) {
      throw new Error(`Missing built directory ${dir}. Run "pnpm build" first.`)
    }
  }
  const marketingCssFiles = readdirSync(join(marketingClient, '_astro')).filter((f) => f.endsWith('.css'))
  assert.ok(marketingCssFiles.length >= 1, 'Expected compiled marketing CSS asset in apps/marketing/dist/client/_astro')
  const marketingCss = marketingCssFiles[0]

  const livePresentation = {
    schemaVersion: 1,
    publicationVersion: 7,
    presentation: {
      schemaVersion: 1,
      version: 'presentation.7',
      brand: {
        '--rs-brand-canvas': '#FFFEFB',
        '--rs-brand-primary': '#002350',
        '--rs-brand-accent': '#DE3546',
        '--rs-brand-highlight': '#FFDF94',
      },
    },
  }

  const publishableKey = `pk_test_${Buffer.from('resume-verify.clerk.accounts.dev$').toString('base64url')}`
  const authConfig = {
    version: 'auth-presentation.1',
    publishableKey,
    issuer: 'https://resume-verify.clerk.accounts.dev',
    publicSignup: false,
    copy: {
      signIn: 'Sign in to Resume Studio',
      signupClosed: 'Signup is closed',
      existingAccount: 'Sign in to an existing account',
    },
  }
  const marketA = {
    code: 'US',
    marketPolicyVersion: 'market.us.1',
    minimumAgeYears: 18,
    statement: {
      version: 'stmt.us.1',
      text: 'Synthetic verification fixture: I am an adult in the US. This is not production legal copy.',
    },
  }
  const marketB = {
    code: 'CA',
    marketPolicyVersion: 'market.ca.2',
    minimumAgeYears: 18,
    statement: {
      version: 'stmt.ca.2',
      text: 'Updated synthetic verification fixture: I am an adult in CA. This is not production legal copy.',
    },
  }
  const recordedAt = '2026-12-22T12:00:00.000Z'
  const eligibleView = {
    status: 'eligible',
    market: marketA.code,
    marketPolicyVersion: marketA.marketPolicyVersion,
    evidenceClass: 'self-attestation',
    statementVersion: marketA.statement.version,
    attestedAt: recordedAt,
  }
  const eligibilityScenario = {
    name: 'fallback',
    attested: false,
    stale: false,
    revoked: false,
    reads: 0,
    posts: [],
  }
  const policyV1 = {
    policyVersion: 'legal.1',
    notice: {
      version: 'legal-notice.1',
      documentVersion: 'synthetic-privacy-notice.1',
      title: 'Synthetic Privacy Notice',
      summary: 'Synthetic informational privacy notice summary.',
      bodyPlainText: 'SYNTHETIC PRIVACY NOTICE v1.',
      digestSha256: '1'.repeat(64),
      changeNotice: {
        kind: 'initial',
        summaryPlainText: 'Initial privacy notice.',
        announcedAt: '2026-12-20T00:00:00.000Z',
        effectiveAt: '2026-12-21T00:00:00.000Z',
        supersedesVersion: null,
      },
    },
    contractual: {
      version: 'legal-contract.1',
      materialVersion: 'legal-contract.1',
      bundleDigestSha256: 'a'.repeat(64),
      acceptanceScope: {
        marketScope: { kind: 'all-qualified' },
        offerScope: { kind: 'all-active' },
      },
      linkedPrivacyNotice: null,
      documents: {
        'terms-of-service': {
          version: 'synthetic-tos.1',
          title: 'Synthetic Terms of Service',
          summary: 'Synthetic candidate terms summary.',
          bodyPlainText: 'SYNTHETIC TERMS [plain-text-only] & v1.',
          digestSha256: '2'.repeat(64),
        },
        'refund-pass-terms': {
          version: 'synthetic-refund.1',
          title: 'Synthetic Pass & Refund Rules',
          summary: 'Synthetic pass rules summary.',
          bodyPlainText: 'SYNTHETIC PASS RULES v1.',
          digestSha256: '3'.repeat(64),
        },
      },
      changeNotice: {
        kind: 'initial',
        summaryPlainText: 'Initial contractual terms.',
        announcedAt: '2026-12-20T00:00:00.000Z',
        effectiveAt: '2026-12-21T00:00:00.000Z',
        supersedesVersion: null,
        reacceptanceRequired: true,
      },
    },
  }
  const policyV1Clarified = {
    policyVersion: 'legal.2',
    notice: {
      ...policyV1.notice,
      version: 'legal-notice.2',
      documentVersion: 'synthetic-privacy-notice.2',
      changeNotice: {
        ...policyV1.notice.changeNotice,
        kind: 'clarification',
        summaryPlainText: 'Clarified notice formatting only.',
        supersedesVersion: 'legal-notice.1',
      },
    },
    contractual: {
      ...policyV1.contractual,
      version: 'legal-contract.1.clarified',
      bundleDigestSha256: 'b'.repeat(64),
      changeNotice: {
        ...policyV1.contractual.changeNotice,
        kind: 'clarification',
        summaryPlainText: 'Clarified section spacing without material changes.',
        supersedesVersion: 'legal-contract.1',
        reacceptanceRequired: false,
      },
    },
  }
  const policyV2Material = {
    policyVersion: 'legal.3',
    notice: policyV1.notice,
    contractual: {
      ...policyV1.contractual,
      version: 'legal-contract.2',
      materialVersion: 'legal-contract.2',
      bundleDigestSha256: 'c'.repeat(64),
      documents: {
        'terms-of-service': {
          ...policyV1.contractual.documents['terms-of-service'],
          version: 'synthetic-tos.2',
          bodyPlainText: 'UPDATED MATERIAL TERMS v2.',
          digestSha256: '4'.repeat(64),
        },
        'refund-pass-terms': policyV1.contractual.documents['refund-pass-terms'],
      },
      changeNotice: {
        ...policyV1.contractual.changeNotice,
        kind: 'material',
        summaryPlainText: 'Updated contractual arbitration and pass terms.',
        supersedesVersion: 'legal-contract.1',
        reacceptanceRequired: true,
      },
    },
  }
  const policyScenario = {
    name: 'fallback',
    accepted: false,
    stale: false,
    acceptanceId: '00000000-0000-4000-8000-000000000099',
    reads: 0,
    posts: [],
  }
  // #255 (Topic 12.3 §6): the checkout-status fixture projection. The states and
  // polling triple mirror the api-contract checkoutStatus view exactly; this is
  // technical browser verification of the read-only page, never D9 acceptance of
  // the buyer-facing copy (docs/v1.0/255-D9-COPY-INVENTORY.md).
  const checkoutTerms = {
    durationDays: 30,
    refundTermsRef: 'synthetic-refund.1',
    expiryTermsRef: 'synthetic-refund.1',
    allowances: {
      allowancesSchemaVersion: 1,
      units: [
        { unit: 'ai.completions.budget', definitionVersion: 1, included: 4 },
        { unit: 'exports.document.credits', definitionVersion: 1, included: 2 },
      ],
    },
  }
  const checkoutStatusScenario = { name: 'pending_preparing', reads: 0, holdNextResponse: null,
    expiry: Date.now() + 10 * 60_000, maxDurationMs: 300_000, maxDelayMs: 2000, initialMs: 1000,
    inFlight: 0, maxInFlight: 0 }
  const sessionScenario = { holdNextResponse: null }

  function resetCheckoutStatusScenario(name) {
    checkoutStatusScenario.name = name
    checkoutStatusScenario.reads = 0
    checkoutStatusScenario.inFlight = 0
    checkoutStatusScenario.maxInFlight = 0
    checkoutStatusScenario.initialMs = 1000
  }

  function resetEligibilityScenario(name) {
    eligibilityScenario.name = name
    eligibilityScenario.attested = false
    eligibilityScenario.stale = false
    eligibilityScenario.revoked = false
    eligibilityScenario.reads = 0
    eligibilityScenario.posts = []
    policyScenario.name = 'fallback'
  }

  function resetPolicyScenario(name) {
    eligibilityScenario.name = 'fallback'
    policyScenario.name = name
    policyScenario.accepted = false
    policyScenario.stale = false
    policyScenario.reads = 0
    policyScenario.posts = []
  }

  function sendJson(res, statusCode, payload) {
    res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
        if (raw.length > 64 * 1024) reject(new Error('Request body too large'))
      })
      req.on('end', () => {
        try {
          resolve(raw ? JSON.parse(raw) : undefined)
        } catch (error) {
          reject(error)
        }
      })
      req.on('error', reject)
    })
  }

  let authConfigReads = 0
  const webServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/app/presentation') {
      sendJson(res, 200, livePresentation)
      return
    }
    if (url.pathname === '/app/legal') {
      sendJson(res, 200, {
        schemaVersion: 1,
        publicationVersion: 7,
        status: 'available',
        policyVersion: policyV1.policyVersion,
        notice: policyV1.notice,
        contractual: policyV1.contractual,
      })
      return
    }
    if (url.pathname === '/app/auth/config') {
      authConfigReads++
      const enabled = eligibilityScenario.name !== 'fallback' || policyScenario.name !== 'fallback'
      sendJson(res, 200, enabled ? authConfig : { status: 'verification_disabled' })
      return
    }
    if (url.pathname === '/api/commerce/checkout-status' && req.method === 'GET') {
      checkoutStatusScenario.reads++
      checkoutStatusScenario.inFlight++
      checkoutStatusScenario.maxInFlight = Math.max(checkoutStatusScenario.maxInFlight, checkoutStatusScenario.inFlight)
      res.on('close', () => { checkoutStatusScenario.inFlight-- })
      const payload = checkoutStatusScenario.name === 'no_checkout' ? { status: 'no_checkout' } : {
        status: 'selected',
        selection: 'unresolved',
        state: checkoutStatusScenario.name === 'awaiting' ? 'pending_awaiting_confirmation' : 'pending_preparing',
        checkoutLifecycle: 'pending',
        dispatchPhase: 'not_dispatched',
        paymentDisposition: null,
        expiresAt: new Date(checkoutStatusScenario.expiry).toISOString(),
        purchasedTerms: checkoutTerms,
        pendingCheckout: true,
        effectivePassForSelectedCheckout: false,
        polling: { initialMs: checkoutStatusScenario.initialMs, maxDelayMs: checkoutStatusScenario.maxDelayMs, maxDurationMs: checkoutStatusScenario.maxDurationMs },
      }
      const held = checkoutStatusScenario.holdNextResponse
      checkoutStatusScenario.holdNextResponse = null
      const reply = () => {
        if (!res.destroyed) sendJson(res, 200, payload)
      }
      if (held) void held.then(reply)
      else reply()
      return
    }
    if (url.pathname === '/api/auth/session' && req.method === 'GET') {
      if (eligibilityScenario.name === 'fallback' && policyScenario.name === 'fallback') {
        sendJson(res, 503, { status: 'unavailable' })
        return
      }
      const held = sessionScenario.holdNextResponse
      sessionScenario.holdNextResponse = null
      if (held) await held
      if (!res.destroyed) sendJson(res, 200, {
        status: 'verified',
        accountId: '00000000-0000-4000-8000-000000000001',
        policyVersion: 'identity.1',
      })
      return
    }
    if (url.pathname === '/api/policy' && req.method === 'GET') {
      policyScenario.reads++
      // The refreshed material policy loads late after the 409 (#215): the async reload
      // triggered by the stale_policy handler must not be observed as instantly available.
      if (policyScenario.name === 'stale-material-update' && policyScenario.stale) await sleep(400)
      if (policyScenario.name === 'fallback') {
        sendJson(res, 200, { status: 'unavailable' })
        return
      }
      if (policyScenario.name === 'policy-unavailable') {
        sendJson(res, 503, { status: 'unavailable' })
        return
      }
      if (policyScenario.name === 'clarification-banner') {
        sendJson(res, 200, {
          status: 'available',
          acceptanceStatus: 'accepted_current',
          appliesToClarification: true,
          requestedScopeSupported: true,
          purchasedTermsPreserved: true,
          policy: policyV1Clarified,
          latestAcceptance: {
            acceptanceId: policyScenario.acceptanceId,
            sourceContext: 'settings',
            sectionVersion: policyV1.policyVersion,
            contractualVersion: policyV1.contractual.version,
            materialVersion: policyV1.contractual.materialVersion,
            bundleDigestSha256: policyV1.contractual.bundleDigestSha256,
            documentVersions: {
              'terms-of-service': {
                version: policyV1.contractual.documents['terms-of-service'].version,
                digestSha256: policyV1.contractual.documents['terms-of-service'].digestSha256,
              },
              'refund-pass-terms': {
                version: policyV1.contractual.documents['refund-pass-terms'].version,
                digestSha256: policyV1.contractual.documents['refund-pass-terms'].digestSha256,
              },
            },
            noticeDocumentVersion: null,
            noticeDigestSha256: null,
            acceptedMarket: null,
            acceptedOfferId: null,
            acceptedAt: recordedAt,
          },
        })
        return
      }
      const activePol = policyScenario.name === 'stale-material-update' && policyScenario.stale
        ? policyV2Material
        : policyV1
      const acceptanceStatus = policyScenario.accepted
        ? 'accepted_current'
        : policyScenario.stale
          ? 'stale_version'
          : 'acceptance_required'
      sendJson(res, 200, {
        status: 'available',
        acceptanceStatus,
        appliesToClarification: false,
        requestedScopeSupported: true,
        purchasedTermsPreserved: true,
        policy: activePol,
        latestAcceptance: policyScenario.accepted ? {
          acceptanceId: policyScenario.acceptanceId,
          sourceContext: policyScenario.stale ? 'reacceptance_notice' : 'settings',
          sectionVersion: activePol.policyVersion,
          contractualVersion: activePol.contractual.version,
          materialVersion: activePol.contractual.materialVersion,
          bundleDigestSha256: activePol.contractual.bundleDigestSha256,
          documentVersions: {
            'terms-of-service': {
              version: activePol.contractual.documents['terms-of-service'].version,
              digestSha256: activePol.contractual.documents['terms-of-service'].digestSha256,
            },
            'refund-pass-terms': {
              version: activePol.contractual.documents['refund-pass-terms'].version,
              digestSha256: activePol.contractual.documents['refund-pass-terms'].digestSha256,
            },
          },
          noticeDocumentVersion: null,
          noticeDigestSha256: null,
          acceptedMarket: null,
          acceptedOfferId: null,
          acceptedAt: recordedAt,
        } : null,
      })
      return
    }
    if (url.pathname === '/api/policy/acceptance' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { status: 'invalid_request' })
        return
      }
      policyScenario.posts.push(body)
      if (policyScenario.name === 'stale-material-update' && !policyScenario.stale) {
        policyScenario.stale = true
        sendJson(res, 409, { status: 'stale_policy' })
        return
      }
      const activePol = policyScenario.stale ? policyV2Material : policyV1
      if (body?.expectedContractualVersion !== activePol.contractual.version ||
          body?.expectedBundleDigest !== activePol.contractual.bundleDigestSha256) {
        sendJson(res, 409, { status: 'stale_policy' })
        return
      }
      policyScenario.accepted = true
      sendJson(res, 200, {
        status: 'recorded',
        decision: 'accepted',
        acceptanceId: policyScenario.acceptanceId,
        sourceContext: body.sourceContext,
        sectionVersion: activePol.policyVersion,
        contractualVersion: activePol.contractual.version,
        materialVersion: activePol.contractual.materialVersion,
        bundleDigestSha256: activePol.contractual.bundleDigestSha256,
        documentVersions: {
          'terms-of-service': {
            version: activePol.contractual.documents['terms-of-service'].version,
            digestSha256: activePol.contractual.documents['terms-of-service'].digestSha256,
          },
          'refund-pass-terms': {
            version: activePol.contractual.documents['refund-pass-terms'].version,
            digestSha256: activePol.contractual.documents['refund-pass-terms'].digestSha256,
          },
        },
        noticeDocumentVersion: null,
        noticeDigestSha256: null,
        acceptedMarket: null,
        acceptedOfferId: null,
        acceptedAt: recordedAt,
      })
      return
    }
    if (url.pathname === '/api/eligibility' && req.method === 'GET') {
      eligibilityScenario.reads++
      // The refreshed market list loads late after the 409 (#220): the async reload
      // triggered by the stale_policy handler must not be observed as instantly available.
      if (eligibilityScenario.name === 'stale-policy' && eligibilityScenario.stale) await sleep(400)
      if (eligibilityScenario.name === 'policy-unavailable') {
        sendJson(res, 503, { status: 'unavailable' })
        return
      }
      if (eligibilityScenario.name === 'attestation') {
        sendJson(res, 200, eligibilityScenario.attested
          ? eligibleView
          : { status: 'attestation_required', markets: [marketA] })
        return
      }
      if (eligibilityScenario.name === 'revocation') {
        sendJson(res, 200, eligibilityScenario.revoked
          ? { status: 'attestation_required', markets: [marketA] }
          : eligibleView)
        return
      }
      if (eligibilityScenario.name === 'stale-policy') {
        sendJson(res, 200, eligibilityScenario.stale
          ? { status: 'market_unavailable', markets: [marketB] }
          : { status: 'attestation_required', markets: [marketA] })
        return
      }
      sendJson(res, 200, { status: 'policy_unavailable' })
      return
    }
    if (url.pathname === '/api/eligibility/attestation' && req.method === 'POST') {
      let body
      try {
        body = await readJsonBody(req)
      } catch {
        sendJson(res, 400, { status: 'invalid_request' })
        return
      }
      eligibilityScenario.posts.push(body)
      if (body?.action === 'revoke') {
        eligibilityScenario.revoked = true
        sendJson(res, 200, { status: 'recorded', decision: 'revoked', recordedAt })
        return
      }
      if (body?.action === 'attest' && eligibilityScenario.name === 'stale-policy') {
        eligibilityScenario.stale = true
        sendJson(res, 409, { status: 'stale_policy' })
        return
      }
      if (body?.action === 'attest' && eligibilityScenario.name === 'attestation') {
        if (body.market !== marketA.code || body.confirm !== true ||
            body.expectedMarketPolicyVersion !== marketA.marketPolicyVersion ||
            body.expectedStatementVersion !== marketA.statement.version) {
          sendJson(res, 400, { status: 'invalid_request' })
          return
        }
        eligibilityScenario.attested = true
        sendJson(res, 200, {
          status: 'recorded',
          decision: 'attested',
          market: marketA.code,
          evidenceClass: 'self-attestation',
          marketPolicyVersion: marketA.marketPolicyVersion,
          statementVersion: marketA.statement.version,
          recordedAt,
        })
        return
      }
      sendJson(res, 400, { status: 'invalid_request' })
      return
    }
    if (url.pathname === '/' || url.pathname === '/marketing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Resume Studio</title>
    <link rel="stylesheet" href="/_astro/${marketingCss}" />
  </head>
  <body style="--rs-brand-canvas:#FFFEFB;--rs-brand-primary:#002350;--rs-brand-accent:#DE3546;--rs-brand-highlight:#FFDF94;--rs-text-muted:#5C687A"
    data-presentation-version="presentation.7" data-publication-version="7">
    <main class="min-h-dvh bg-canvas px-6 py-12 text-ink">
      <nav aria-label="Account"><a class="font-semibold text-primary underline" href="/app/sign-in">Sign in</a></nav>
      <h1 class="font-editorial text-4xl">Resume Studio</h1>
      <p class="mt-3 text-muted">The service is currently unavailable.</p>
    </main>
  </body>
</html>`)
      return
    }
    if (url.pathname.startsWith('/_astro/')) {
      const target = safeStaticPath(marketingClient, url.pathname)
      if (target && existsSync(target)) {
        res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'application/octet-stream' })
        res.end(readFileSync(target))
        return
      }
    }
    const assetPath = url.pathname.startsWith('/app/assets/')
      ? safeStaticPath(webDist, url.pathname.slice('/app'.length))
      : url.pathname.startsWith('/assets/')
        ? safeStaticPath(webDist, url.pathname)
        : join(webDist, 'index.html')
    if (!assetPath || !existsSync(assetPath)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'content-type': mimeTypes[extname(assetPath)] ?? 'text/html; charset=utf-8' })
    res.end(readFileSync(assetPath))
  })

  const protoServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    let target = safeStaticPath(protoDist, url.pathname)
    if (!target || !existsSync(target)) {
      target = join(protoDist, 'index.html')
    }
    res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'text/html; charset=utf-8' })
    res.end(readFileSync(target))
  })

  return new Promise((resolve, reject) => {
    webServer.listen(0, '127.0.0.1', () => {
      protoServer.listen(0, '127.0.0.1', () => {
        const webAddr = webServer.address()
        const protoAddr = protoServer.address()
        if (!webAddr || typeof webAddr === 'string' || !protoAddr || typeof protoAddr === 'string') {
          reject(new Error('Failed to bind local verification HTTP servers'))
          return
        }
        resolve({
          webOrigin: `http://127.0.0.1:${webAddr.port}`,
          protoOrigin: `http://127.0.0.1:${protoAddr.port}`,
          getAuthConfigReads: () => authConfigReads,
          resetEligibilityScenario,
          eligibilityScenario,
          resetPolicyScenario,
          policyScenario,
          resetCheckoutStatusScenario,
          checkoutStatusScenario,
          sessionScenario,
          close: () => new Promise((done) => {
            webServer.closeAllConnections?.()
            protoServer.closeAllConnections?.()
            webServer.close(() => protoServer.close(() => done()))
          }),
        })
      })
    })
  })
}

async function startMarketingWorker() {
  const probe = http.createServer()
  await new Promise((done, reject) => probe.once('error', reject).listen(0, '127.0.0.1', done))
  const { port } = probe.address()
  await new Promise((done) => probe.close(done))
  const origin = `http://127.0.0.1:${port}`
  const builtServer = resolve('apps/marketing/dist/server')
  const generated = JSON.parse(readFileSync(join(builtServer, 'wrangler.json'), 'utf8'))
  const directory = mkdtempSync(join(tmpdir(), 'rezi-marketing-worker-'))
  const config = join(directory, 'wrangler.json')
  writeFileSync(config, JSON.stringify({
    name: generated.name,
    main: resolve(builtServer, generated.main),
    compatibility_date: generated.compatibility_date,
    compatibility_flags: generated.compatibility_flags,
    assets: { ...generated.assets, directory: resolve(builtServer, generated.assets.directory) },
    rules: generated.rules,
    no_bundle: true,
    vars: { APP_ENVIRONMENT: 'development', PUBLIC_ORIGIN: origin },
  }))
  const child = spawn(resolve('apps/marketing/node_modules/.bin/wrangler'), [
    'dev', '--local', '--config', config, '--ip', '127.0.0.1', '--port', String(port),
  ], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-4000) })
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-4000) })
  const closed = new Promise((done) => child.once('close', done))
  async function close() {
    if (child.exitCode === null) child.kill()
    await closed
    rmSync(directory, { recursive: true, force: true })
  }
  try {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline && child.exitCode === null) {
      const response = await fetch(`${origin}/terms`, { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
      if (response) {
        assert.equal(response.status, 200, output)
        assert.match(await response.text(), /data-legal-status="unavailable"/, output)
        return { origin, close }
      }
      await new Promise((done) => setTimeout(done, 100))
    }
    throw new Error(`Compiled Marketing Worker did not start: ${output}`)
  } catch (error) {
    await close()
    throw error
  }
}

async function launchBrowser() {
  const binary = findBrowserBinary()
  const profileDir = mkdtempSync(join(tmpdir(), 'rezi-browser-'))
  const child = spawn(binary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--metrics-recording-only',
    '--no-service-autorun',
    '--password-store=basic',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })

  let ws
  try {
    const port = await new Promise((resolve, reject) => {
      let stderr = ''
      let settled = false
      const devToolsPortPath = join(profileDir, 'DevToolsActivePort')
      const cleanup = () => {
        clearTimeout(timer)
        clearInterval(portFileTimer)
        child.stderr.off('data', onData)
        child.off('exit', onExit)
      }
      const finishResolve = (foundPort) => {
        if (settled) return
        settled = true
        cleanup()
        child.stderr.destroy()
        resolve(foundPort)
      }
      const finishReject = (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const timer = setTimeout(() => {
        finishReject(new Error(`Timed out waiting for headless browser port (${binary}): ${stderr}`))
      }, 45_000)
      const portFileTimer = setInterval(() => {
        if (!existsSync(devToolsPortPath)) return
        try {
          const [firstLine] = readFileSync(devToolsPortPath, 'utf8').trim().split(/\r?\n/)
          const parsed = Number(firstLine)
          if (Number.isInteger(parsed) && parsed > 0) finishResolve(parsed)
        } catch {
          // Ignore partial write while Chromium flushes DevToolsActivePort.
        }
      }, 200)
      const onData = (chunk) => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
        if (match) finishResolve(Number(match[1]))
      }
      const onExit = (code) => {
        finishReject(new Error(`Headless browser exited early (${code}, ${binary}): ${stderr}`))
      }
      child.stderr.on('data', onData)
      child.once('exit', onExit)
    })
    const deadline = Date.now() + 10_000
    let pageTarget
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`)
        if (res.ok) {
          const targets = await res.json()
          pageTarget = targets.find((t) => t.type === 'page') ?? targets[0]
          if (pageTarget?.webSocketDebuggerUrl) break
        }
      } catch {
        // Retry briefly while DevTools HTTP listener finishes binding targets.
      }
      await new Promise((done) => setTimeout(done, 100))
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('No page target found in headless browser')
    }
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', (err) => reject(err), { once: true })
    })
  } catch (error) {
    child.stderr.destroy()
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    rmSync(profileDir, { recursive: true, force: true })
    throw error
  }

  let nextId = 1
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id) {
      const entry = pending.get(msg.id)
      if (entry) {
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`))
        else entry.resolve(msg.result)
      }
    } else if (msg.method) {
      const callbacks = listeners.get(msg.method)
      if (callbacks) {
        for (const fn of callbacks) fn(msg.params)
      }
    }
  })

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { method, resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const on = (method, handler) => {
    const set = listeners.get(method) ?? new Set()
    set.add(handler)
    listeners.set(method, set)
  }

  const once = (method, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    const set = listeners.get(method) ?? new Set()
    const timer = setTimeout(() => {
      set.delete(wrapper)
      reject(new Error(`Timed out waiting for CDP event ${method}`))
    }, timeoutMs)
    const wrapper = (params) => {
      clearTimeout(timer)
      set.delete(wrapper)
      resolve(params)
    }
    set.add(wrapper)
    listeners.set(method, set)
  })

  return {
    send,
    on,
    once,
    async evalJs(expression) {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (res.exceptionDetails) {
        throw new Error(`Browser eval exception: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`)
      }
      return res.result?.value
    },
    async close() {
      child.stderr.destroy()
      try {
        ws.close()
      } catch {
        // ignore close failure
      }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((done) => child.once('exit', done))
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
        await Promise.race([exited, new Promise((done) => setTimeout(done, 1000))])
      }
      rmSync(profileDir, { recursive: true, force: true })
    },
  }
}

const CLERK_STUB_SCRIPT = `(() => {
  const session = {
    id: 'sess_browser_verify',
    status: 'active',
    actor: null,
    factorVerificationAge: null,
    lastActiveToken: { jwt: { claims: {} } },
    getToken: async () => 'browser-verify-token',
  };
  const user = { id: 'user_browser_verify', organizationMemberships: [] };
  let state = { user, session, organization: null, client: { sessions: [session] } };
  const listeners = new Set();
  const statusListeners = new Set();
  const Clerk = {
    loaded: false,
    status: 'loading',
    session,
    user,
    client: { sessions: [session] },
    __internal_lastEmittedResources: state,
    addListener(listener, options) {
      listeners.add(listener);
      if (!options || options.skipInitialEmit !== true) {
        try { listener(state); } catch {}
      }
      return () => listeners.delete(listener);
    },
    on(event, listener) {
      if (event === 'status') {
        statusListeners.add(listener);
        try { listener(Clerk.status); } catch {}
      }
    },
    off(event, listener) {
      if (event === 'status') statusListeners.delete(listener);
    },
    load: async () => {
      Clerk.loaded = true;
      Clerk.status = 'ready';
      for (const listener of [...listeners]) {
        try { listener(state); } catch {}
      }
      for (const listener of [...statusListeners]) {
        try { listener(Clerk.status); } catch {}
      }
    },
    signOut: async () => globalThis.replaceFixtureSession(null),
    __internal_updateProps: async () => {},
  };
  globalThis.Clerk = Clerk;
  globalThis.replaceFixtureSession = (id) => {
    const nextSession = id ? { ...session, id } : null;
    const client = { sessions: nextSession ? [nextSession] : [] };
    state = { user: nextSession ? user : null, session: nextSession, organization: null, client };
    Object.assign(Clerk, { ...state, __internal_lastEmittedResources: state });
    for (const listener of [...listeners]) listener(state);
  };
})();`

const CLERK_UI_STUB_SCRIPT = `globalThis.__internal_ClerkUICtor = globalThis.__internal_ClerkUICtor || function ClerkUI() {};`

async function installClerkInterception(browser) {
  await browser.send('Fetch.enable', {
    patterns: [{ urlPattern: '*clerk.accounts.dev*', requestStage: 'Request' }],
  })
  browser.on('Fetch.requestPaused', (params) => {
    const isUi = params.request.url.includes('/npm/@clerk/ui@') || params.request.url.includes('ui.browser.js')
    const script = isUi ? CLERK_UI_STUB_SCRIPT : CLERK_STUB_SCRIPT
    void browser.send('Fetch.fulfillRequest', {
      requestId: params.requestId,
      responseCode: 200,
      responseHeaders: [
        { name: 'content-type', value: 'application/javascript; charset=utf-8' },
        { name: 'access-control-allow-origin', value: '*' },
        { name: 'cache-control', value: 'no-store' },
      ],
      body: Buffer.from(script).toString('base64'),
    }).catch((error) => {
      console.error('Failed to fulfill Clerk verification stub:', error)
    })
  })
}

async function waitForHeading(browser, expected, label) {
  const result = await browser.evalJs(`new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      const h1 = document.querySelector('h1')?.textContent?.trim() ?? ''
      if (h1 === ${JSON.stringify(expected)}) return resolve(h1)
      if (Date.now() - start > 8000) {
        return resolve('TIMEOUT:' + h1 + '|' + (document.body?.innerText ?? '').slice(0, 300))
      }
      setTimeout(check, 25)
    }
    check()
  })`)
  assert.equal(result, expected, `${label} expected heading "${expected}" but got "${result}"`)
}

async function clickWhenReady(browser, description, elementExpression, label) {
  const clicked = await browser.evalJs(`new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      const element = ${elementExpression}
      if (element && !element.disabled) {
        element.click()
        return resolve(true)
      }
      if (Date.now() - start > 5000) return resolve(false)
      setTimeout(check, 25)
    }
    check()
  })`)
  assert.equal(clicked, true, `${label} could not click ${description}`)
}

async function waitForBodyText(browser, expected, label) {
  const found = await browser.evalJs(`new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      if ((document.body?.innerText ?? '').includes(${JSON.stringify(expected)})) return resolve(true)
      if (Date.now() - start > 5000) return resolve(false)
      setTimeout(check, 25)
    }
    check()
  })`)
  assert.equal(found, true, `${label} missing expected body text: ${expected}`)
}

// Bounded wait for asynchronously refreshed UI state (#215, #220): the expression must
// evaluate truthy within the window, so a state that never appears fails the check instead
// of a stale read racing the reload.
async function waitForEval(browser, description, expression, label, timeoutMs = 5000) {
  const found = await browser.evalJs(`new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      if (Boolean(${expression})) return resolve(true)
      if (Date.now() - start > ${timeoutMs}) return resolve(false)
      setTimeout(check, 25)
    }
    check()
  })`)
  assert.equal(found, true, `${label} missing expected state: ${description}`)
}

function consumeExpectedNetworkErrors(entries, expected) {
  const matched = []
  const remaining = []
  for (const raw of entries) {
    let entry
    try {
      entry = JSON.parse(raw)
    } catch {
      remaining.push(raw)
      continue
    }
    const isExpected = expected.some(({ status, suffix }) =>
      entry.source === 'network' &&
      String(entry.text).includes(`status of ${status}`) &&
      String(entry.url).endsWith(suffix))
    if (isExpected) matched.push(entry)
    else remaining.push(raw)
  }
  const required = expected.reduce((sum, item) => sum + item.count, 0)
  assert.ok(
    matched.length >= required,
    `Expected at least ${required} expected HTTP rejection network log(s), saw ${matched.length}: ${JSON.stringify(matched)}`,
  )
  return remaining
}

async function checkPageAccessibility(browser, label, heading, consoleErrors, exceptions) {
  const layout = await browser.evalJs(`({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  })`)
  assert.ok(layout.overflow <= 0, `${label} horizontal overflow: ${layout.overflow}px`)
  assert.equal(layout.reducedMotion, true, `${label} reduced motion preference`)
  await browser.evalJs(`${axe.source}; true`)
  const violations = await browser.evalJs(`axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } })
    .then((r) => r.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      nodes: v.nodes.length,
      targets: v.nodes.map((n) => n.html.slice(0, 120)),
      help: v.help,
    })))`)
  assert.deepEqual(violations, [], `${label} WCAG 2a/2aa axe violations: ${JSON.stringify(violations)}`)
  assert.deepEqual(consoleErrors, [], `${label} console errors: ${consoleErrors.join('; ')}`)
  assert.deepEqual(exceptions, [], `${label} uncaught exceptions: ${exceptions.join('; ')}`)
  console.log(`PASS ${label} h1="${heading}" axe_violations=0 console_errors=0`)
}

async function verifyCheckoutRevalidation(browser, servers) {
  const label = 'checkout auth revalidation'
  const scenario = servers.checkoutStatusScenario
  servers.resetPolicyScenario('initial-accept')
  servers.policyScenario.accepted = true
  const clock = await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    (() => {
      const wall = Date.now.bind(Date)
      const elapsed = performance.now.bind(performance)
      window.quoteClocks = { wall: 0, elapsed: 0 }
      Date.now = () => wall() + window.quoteClocks.wall
      performance.now = () => elapsed() + window.quoteClocks.elapsed
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    })()
  ` })

  async function visit({ quoteMs = 30000, durationMs = 30000 } = {}) {
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = durationMs
    scenario.maxDelayMs = 1000
    scenario.expiry = Date.now() + quoteMs
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await waitForHeading(browser, 'Current checkout', label)
    assert.equal(scenario.reads, 1, 'one initial checkout status read')
  }

  const setClocks = (wall, elapsed) => browser.evalJs(
    `Object.assign(window.quoteClocks, {wall:${wall}, elapsed:${elapsed}}); true`)
  const visibility = (state) => browser.evalJs(`
    Object.defineProperty(document, 'visibilityState', {configurable:true, value:${JSON.stringify(state)}})
    document.dispatchEvent(new Event('visibilitychange')); true`)
  const focus = () => browser.evalJs(`window.dispatchEvent(new Event('focus')); true`)
  const manual = () => clickWhenReady(browser, 'manual status recheck',
    `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Recheck status')`, label)
  async function waitForCount(wanted) {
    for (let attempt = 0; attempt < 80 && scenario.reads < wanted; attempt++) await sleep(25)
    assert.equal(scenario.reads, wanted, 'checkout GET count')
  }
  async function assertNoFurtherGets(count, assertion) {
    await sleep(1150)
    assert.equal(scenario.reads, count, assertion)
  }

  try {
    await visit({ quoteMs: 8000 })
    await visibility('hidden')
    await setClocks(-60000, 8500)
    await visibility('visible')
    await focus()
    await waitForHeading(browser, 'Current checkout', label)
    assert.equal(scenario.reads, 1, 'refocus after monotonic quote expiry performs no automatic GET')
    await manual()
    await waitForCount(2)
    await assertNoFurtherGets(2, 'manual recheck after rollback retains the original quote deadline')

    await visit({ durationMs: 4000 })
    const verify = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = verify.promise
    try {
      await focus()
      await waitForHeading(browser, 'Checking your session', label)
      assert.equal(await browser.evalJs(`!![...document.querySelectorAll('h1')].find(h => h.textContent === 'Current checkout')`), false,
        'protected checkout content is hidden while authentication is unresolved')
      await focus()
      await focus()
    } finally {
      verify.resolve()
    }
    await waitForHeading(browser, 'Current checkout', label)
    assert.equal(scenario.reads, 1, 'repeated focus performs no new immediate GET')
    await waitForCount(2)
    await setClocks(0, 4500)
    await assertNoFurtherGets(2, 'same-session revalidation does not renew the visit deadline')

    await visit()
    await setClocks(35000, 0)
    const authResponse = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = authResponse.promise
    try {
      await focus()
      await waitForHeading(browser, 'Checking your session', label)
    } finally {
      authResponse.resolve()
    }
    await waitForHeading(browser, 'Current checkout', label)
    await setClocks(0, 0)
    await manual()
    await waitForCount(2)
    await assertNoFurtherGets(2, 'wall-clock expiry observed on revalidation remains stopped')

    scenario.expiry = Date.now() + 60000
    await manual()
    await waitForCount(3)
    await waitForCount(4)
    await browser.evalJs(`window.replaceFixtureSession('sess_replacement'); true`)
    await waitForCount(5)
    await waitForHeading(browser, 'Current checkout', label)
    const signOut = 'Sign out'
    await clickWhenReady(browser, signOut,
      `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Sign out')`, label)
    await waitForHeading(browser, 'Sign in to Resume Studio', label)
    await assertNoFurtherGets(5, 'logout cancels all previous-session timers')
    await browser.evalJs(`window.replaceFixtureSession('sess_signed_back_in'); true`)
    await waitForCount(6)

    scenario.name = 'no_checkout'
    await manual()
    await waitForHeading(browser, 'No checkout', label)
    await waitForCount(7)
    await focus()
    await waitForHeading(browser, 'No checkout', label)
    await assertNoFurtherGets(7, 'refocus preserves the terminal automatic polling stop')
    console.log('PASS checkout auth revalidation: hidden 1→1, manual 1→2, retained visit 1→2 only, new quote 2→4, new session 4→5, logout 5→5, terminal 7→7 GETs')
  } finally {
    servers.sessionScenario.holdNextResponse = null
    scenario.expiry = Date.now() + 10 * 60_000
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 2000
    await browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: clock.identifier })
  }
}


// #255 third-round P1/P2 regressions: the two confirmed lifecycle failures and the
// adjacent transitions they expose. The page-level visibility override, the fixture
// clock and the held responses make every trigger deterministic; the server-side GET
// counter, the in-flight high-water mark and the pending-timer instrumentation make
// every observation exact.
async function verifyCheckoutLiveness(browser, servers) {
  const label = 'checkout liveness'
  const scenario = servers.checkoutStatusScenario
  servers.resetPolicyScenario('initial-accept')
  servers.policyScenario.accepted = true
  const clock = await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    (() => {
      const wall = Date.now.bind(Date)
      const elapsed = performance.now.bind(performance)
      window.quoteClocks = { wall: 0, elapsed: 0 }
      Date.now = () => wall() + window.quoteClocks.wall
      performance.now = () => elapsed() + window.quoteClocks.elapsed
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    })()
  ` })
  const visibility = (state) => browser.evalJs(`
    Object.defineProperty(document, 'visibilityState', {configurable:true, value:${JSON.stringify(state)}})
    document.dispatchEvent(new Event('visibilitychange')); true`)
  const focus = () => browser.evalJs(`window.dispatchEvent(new Event('focus')); true`)
  const pendingTimers = () => browser.evalJs('window.__pendingPollingTimers()')
  const pollingMode = () => browser.evalJs(
    `document.querySelector('[data-checkout-polling]')?.getAttribute('data-checkout-polling') ?? null`)
  async function waitForCount(wanted, timeoutMs = 4000) {
    for (let attempt = 0; attempt < timeoutMs / 25 && scenario.reads < wanted; attempt++) await sleep(25)
    assert.equal(scenario.reads, wanted, 'checkout GET count')
  }
  async function assertStableCount(count, ms = 1200) {
    await sleep(ms)
    assert.equal(scenario.reads, count, 'checkout GET count stays stable')
  }

  try {
    // P1: authentication completes while the page is hidden. The visit must not be
    // stranded in loading — no GET may run while hidden, and becoming visible must
    // trigger exactly the eligible initial read.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 1000
    scenario.expiry = Date.now() + 60_000
    const authHold = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = authHold.promise
    const loaded = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded
    await waitForBodyText(browser, 'Verifying account access', label)
    await visibility('hidden')
    authHold.resolve()
    await sleep(300)
    assert.equal(scenario.reads, 0, 'no checkout GET while authentication completed hidden')
    assert.equal(await pendingTimers(), 0, 'no polling timer while hidden')

    // Becoming visible triggers the eligible initial read; repeated visibility and
    // focus events during it abort and retry it single-flight, never duplicates.
    const statusHold = Promise.withResolvers()
    scenario.holdNextResponse = statusHold.promise
    await visibility('visible')
    await waitForCount(1, 3000)
    await visibility('hidden')
    await visibility('visible')
    await waitForCount(2, 3000)
    statusHold.resolve()
    await waitForHeading(browser, 'Current checkout', label)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs observed: ${scenario.maxInFlight}`)
    // The focus revalidation restores the live schedule within the original
    // deadlines: exactly one continuation, one scheduled timer, no duplicates.
    await focus()
    await waitForCount(3, 4000)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs through revalidation: ${scenario.maxInFlight}`)
    assert.equal(await pendingTimers(), 1, 'exactly one scheduled recheck timer after recovery')

    // P2: refocus interrupts an in-flight automatic GET. The continuation must be
    // restored within the original deadlines and the UI marker must stay truthful.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 8000
    scenario.expiry = Date.now() + 60_000
    const loaded2 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded2
    await waitForCount(1)
    const autoHold = Promise.withResolvers()
    scenario.holdNextResponse = autoHold.promise
    await sleep(1300)
    assert.equal(scenario.reads, 2, 'the scheduled automatic read is in flight')
    assert.equal(await pendingTimers(), 0, 'no additional timer while the automatic read runs')
    await focus()
    await waitForHeading(browser, 'Current checkout', label)
    autoHold.resolve()
    // The interrupted read recovers: exactly one continuation fires, single-flight.
    await waitForCount(3, 4000)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs after interruption: ${scenario.maxInFlight}`)
    // The UI polling marker must match the live continuation (a scheduled timer or
    // an in-flight read) at every observation point.
    for (let attempt = 0; attempt < 20; attempt++) {
      const mode = await pollingMode()
      const timers = await pendingTimers()
      assert.ok(mode !== 'automatic' || timers >= 1 || scenario.inFlight >= 1,
        `UI claims automatic rechecks with ${timers} timers and ${scenario.inFlight} in-flight reads`)
      await sleep(100)
    }
    // The visit budget (8000ms) bounds the recovered schedule: after the budget
    // passes, no further automatic read can ever be scheduled.
    await sleep(9500)
    const frozen = scenario.reads
    await assertStableCount(frozen, 2000)

    // Adjacent: an interrupted initial read retries exactly once through a
    // revalidation while no completed state exists.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 300_000
    const loaded3 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded3
    const initialHold = Promise.withResolvers()
    scenario.holdNextResponse = initialHold.promise
    await waitForCount(1, 3000)
    await focus()
    initialHold.resolve()
    await waitForCount(2, 4000)
    await waitForHeading(browser, 'Current checkout', label)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs during initial interruption: ${scenario.maxInFlight}`)

    // Adjacent: session replacement during an in-flight automatic read aborts it
    // and the replacement visit performs its own single initial read.
    servers.resetCheckoutStatusScenario('pending_preparing')
    const loaded4 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded4
    await waitForCount(1)
    const replaceHold = Promise.withResolvers()
    scenario.holdNextResponse = replaceHold.promise
    await sleep(1300)
    await browser.evalJs(`window.replaceFixtureSession('sess_liveness_b'); true`)
    replaceHold.resolve()
    await sleep(400)
    await waitForHeading(browser, 'Current checkout', label)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs across session replacement: ${scenario.maxInFlight}`)
    await waitForCount(3, 4000)
    // The replacement visit owns its own schedule; nothing from the replaced
    // session survives it.
    await sleep(1500)
    assert.ok(scenario.reads >= 3, 'the replacement visit reads on its own schedule')
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs on the replacement visit: ${scenario.maxInFlight}`)

    // P2 (follow-up): natural polling cutoff — the visit budget expiring with no
    // response in flight — ends the continuation with zero timers and zero in-flight
    // requests. The rendered polling marker must follow (manual), not keep claiming
    // automatic rechecks from the last response's render.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.initialMs = 1000
    scenario.maxDelayMs = 1000
    scenario.maxDurationMs = 3000
    scenario.expiry = Date.now() + 60_000
    const loaded6 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded6
    await waitForHeading(browser, 'Current checkout', label)
    await sleep(4500)
    const cutoffReads = scenario.reads
    await assertStableCount(cutoffReads, 2000)
    assert.equal(await pendingTimers(), 0, 'no pending recheck timer after natural cutoff')
    assert.equal(await pollingMode(), 'manual', 'natural cutoff renders the manual polling status')

    // P1 (follow-up): rapid visibility restoration BEFORE the canceled initial GET
    // settles must re-acquire the eligible initial read. The hidden→visible pair is
    // dispatched in one task, so the aborted fetch's settlement cannot run between
    // the two handlers — the exact stranding ordering.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 2000
    scenario.expiry = Date.now() + 60_000
    const loaded5 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded5
    const firstHold = Promise.withResolvers()
    scenario.holdNextResponse = firstHold.promise
    await waitForCount(1, 4000)
    const secondHold = Promise.withResolvers()
    scenario.holdNextResponse = secondHold.promise
    await browser.evalJs(`
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange')); true`)
    firstHold.resolve()
    await waitForCount(2, 4000)
    secondHold.resolve()
    await waitForHeading(browser, 'Current checkout', label)
    await waitForCount(3, 5000)
    assert.equal(await pendingTimers(), 1, 'exactly one recheck timer after rapid restoration')

    // Remaining blocker (fifth-round review): visibility loss during authentication
    // revalidation. The checkout screen unmounts and removes its visibility listener
    // while the visit schedule stays retained concealed; repeated hide/show pairs
    // during the pending revalidation must leave the automatic schedule discarded
    // (§3.6) — authentication completion must not resurrect it.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 2000
    scenario.expiry = Date.now() + 60_000
    const loaded7 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded7
    await waitForHeading(browser, 'Current checkout', label)
    assert.equal(await pendingTimers(), 1, 'one scheduled recheck before revalidation')
    const reauthHold = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = reauthHold.promise
    await focus()
    await waitForBodyText(browser, 'Verifying account access', label)
    assert.equal(await pendingTimers(), 0, 'the revalidation concealment clears the scheduled timer')
    // Repeated visibility transitions while authentication remains pending.
    await visibility('hidden')
    await visibility('visible')
    await visibility('hidden')
    await visibility('visible')
    reauthHold.resolve()
    await waitForHeading(browser, 'Current checkout', label)
    // §3.6: no automatic GET, no automatic timer, no automatic request in flight,
    // and the rendered marker offers manual rechecks only.
    await assertStableCount(1, 2000)
    assert.equal(await pendingTimers(), 0, 'no automatic recheck timer after the discard')
    assert.equal(scenario.inFlight, 0, 'no automatic request in flight after the discard')
    assert.equal(await pollingMode(), 'manual', 'the discarded schedule renders manual rechecks')
    // The explicit manual recheck follows the approved contract: one read, and its
    // response schedules a fresh recheck within the original visit budget.
    await clickWhenReady(browser, 'recheck status button',
      `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Recheck status')`, label)
    await waitForCount(2, 4000)
    await sleep(400)
    assert.equal(await pendingTimers(), 1, 'the manual response schedules one fresh recheck')
    assert.equal(await pollingMode(), 'automatic', 'the manual response restores a live continuation')
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs through the manual recheck: ${scenario.maxInFlight}`)

    // Adjacent: session replacement during authentication revalidation — the
    // discarded retained visit (and every listener) cannot affect the fresh visit.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 2000
    scenario.expiry = Date.now() + 60_000
    const loaded8 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded8
    await waitForHeading(browser, 'Current checkout', label)
    const revalReplaceHold = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = revalReplaceHold.promise
    await focus()
    await waitForBodyText(browser, 'Verifying account access', label)
    await visibility('hidden')
    await browser.evalJs(`window.replaceFixtureSession('sess_reval_b'); true`)
    revalReplaceHold.resolve()
    // The replacement mounts while hidden (no initial read — §3.6), then the
    // eligible initial read fires exactly once on the visible restoration.
    await visibility('visible')
    await waitForCount(2, 5000)
    await waitForHeading(browser, 'Current checkout', label)
    assert.ok(scenario.maxInFlight <= 1, `concurrent checkout GETs across revalidation replacement: ${scenario.maxInFlight}`)
    await sleep(1500)
    assert.ok(scenario.reads >= 2, 'the replacement visit reads on its own schedule')

    // Adjacent: natural cutoff during the temporary unmount — the visit budget
    // expires while authentication is pending; the remount must not re-arm.
    servers.resetCheckoutStatusScenario('pending_preparing')
    scenario.maxDurationMs = 3000
    scenario.maxDelayMs = 2000
    scenario.expiry = Date.now() + 60_000
    const loaded9 = browser.once('Page.loadEventFired')
    await browser.send('Page.navigate', { url: servers.webOrigin + '/app/checkout/status' })
    await loaded9
    await waitForHeading(browser, 'Current checkout', label)
    const cutoffHold = Promise.withResolvers()
    servers.sessionScenario.holdNextResponse = cutoffHold.promise
    await focus()
    await waitForBodyText(browser, 'Verifying account access', label)
    // The 3000ms visit budget expires during the concealment window.
    await sleep(3600)
    cutoffHold.resolve()
    await waitForHeading(browser, 'Current checkout', label)
    await assertStableCount(1, 2000)
    assert.equal(await pendingTimers(), 0, 'a budget exhausted during the unmount never re-arms')
    assert.equal(await pollingMode(), 'manual', 'the exhausted budget renders manual rechecks')

    console.log(`PASS checkout liveness: hidden auth 0→visible initial read, single-flight flips, revalidation recovery 1 timer, interrupted automatic recovers within budget, marker consistent, replacement isolated, rapid restoration re-acquires, revalidation visibility discard preserved (${scenario.reads} GETs)`)
  } finally {
    servers.sessionScenario.holdNextResponse = null
    servers.checkoutStatusScenario.holdNextResponse = null
    scenario.expiry = Date.now() + 10 * 60_000
    scenario.maxDurationMs = 300_000
    scenario.maxDelayMs = 2000
    scenario.initialMs = 1000
    await browser.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: clock.identifier })
  }
}

async function run() {
  const servers = await startStaticServers()
  let marketing
  let browser
  const consoleErrors = []
  const exceptions = []

  try {
    if (!process.argv.includes('--checkout-revalidation')) marketing = await startMarketingWorker()
    browser = await launchBrowser()
    await browser.send('Page.enable')
    await browser.send('Runtime.enable')
    await browser.send('Log.enable')
    await installClerkInterception(browser)
    // #255 P1-1: instrument window.setTimeout/clearTimeout so the checkout-status
    // section can observe the polling schedule's live timers. Only recheck-scale
    // delays (>= 900ms) are tracked; short incidental timers are ignored, and a
    // cleared or naturally fired handle leaves the set when it is cleared.
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      (() => {
        const pending = new Set()
        const origSet = window.setTimeout, origClear = window.clearTimeout
        window.setTimeout = function (handler, delay, ...rest) {
          const id = origSet.call(window, handler, delay, ...rest)
          if (typeof delay === 'number' && delay >= 900) pending.add(id)
          return id
        }
        window.clearTimeout = function (id, ...rest) {
          origClear.call(window, id, ...rest)
          pending.delete(id)
          return undefined
        }
        window.__pendingPollingTimers = () => pending.size
      })()
    ` })
    if (process.argv.includes('--checkout-revalidation')) {
      await verifyCheckoutRevalidation(browser, servers)
      return
    }
    if (process.argv.includes('--checkout-liveness')) {
      await verifyCheckoutLiveness(browser, servers)
      return
    }
    browser.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') consoleErrors.push(JSON.stringify(params.args))
    })
    browser.on('Runtime.exceptionThrown', (params) => {
      exceptions.push(params.exceptionDetails?.text ?? JSON.stringify(params.exceptionDetails))
    })
    browser.on('Log.entryAdded', (params) => {
      if (params.entry?.level === 'error') consoleErrors.push(JSON.stringify(params.entry))
    })

    const targets = [
      { label: 'marketing-ssr', url: `${servers.webOrigin}/marketing` },
      { label: 'terms-ssr', url: `${marketing.origin}/terms` },
      { label: 'privacy-ssr', url: `${marketing.origin}/privacy` },
      { label: 'web-app', url: `${servers.webOrigin}/app`, checkWebProjection: true },
      { label: 'web-privacy-route', url: `${servers.webOrigin}/app/settings/privacy`, checkWebProjection: true },
      { label: 'web-policy-route', url: `${servers.webOrigin}/app/settings/policy`, checkWebProjection: true },
      { label: 'prototype-studio', url: `${servers.protoOrigin}/`, checkPrototype: true },
    ]
    const viewports = [
      { name: 'desktop', width: 1440, height: 900, mobile: false },
      { name: 'mobile', width: 390, height: 844, mobile: true },
    ]

    for (const target of targets) {
      for (const viewport of viewports) {
        consoleErrors.length = 0
        exceptions.length = 0

        await browser.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.mobile ? 2 : 1,
          mobile: viewport.mobile,
        })
        await browser.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        })

        const loaded = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: target.url })
        await loaded

        // Wait until app renders non-loading heading or interactive studio root and settle async fetches
        const ready = await browser.evalJs(`new Promise((resolve) => {
          const start = Date.now()
          const check = () => {
            const h1 = document.querySelector('h1')
            if (h1 && !h1.textContent?.includes('Opening account access')) {
              return resolve(h1.textContent?.trim() ?? '')
            }
            const studioInput = document.querySelector('main input[aria-label="Resume name"]')
            if (studioInput) {
              return resolve(studioInput.getAttribute('aria-label') ?? 'studio')
            }
            if (Date.now() - start > 5000) return resolve(h1?.textContent?.trim() ?? 'TIMEOUT')
            setTimeout(check, 25)
          }
          check()
        })`)
        assert.notEqual(ready, 'TIMEOUT', `${target.label} (${viewport.name}) timed out waiting for render`)
        assert.notEqual(ready, '', `${target.label} (${viewport.name}) missing h1`)

        if (target.checkWebProjection) {
          const readsBefore = servers.getAuthConfigReads()
          const webCheck = await browser.evalJs(`(() => {
            const wrapper = document.querySelector('[data-publication-version]')
            const style = wrapper ? getComputedStyle(wrapper) : undefined
            const btn = document.querySelector('button')
            const btnLabel = btn?.textContent?.trim()
            if (btn) btn.click()
            return {
              pubVersion: wrapper?.getAttribute('data-publication-version'),
              presVersion: wrapper?.getAttribute('data-presentation-version'),
              highlight: style?.getPropertyValue('--rs-brand-highlight').trim().toUpperCase(),
              btnLabel,
              overflow: document.documentElement.scrollWidth - window.innerWidth,
            }
          })()`)
          assert.equal(webCheck.pubVersion, '7', `${target.label} (${viewport.name}) live publicationVersion`)
          assert.equal(webCheck.presVersion, 'presentation.7')
          assert.equal(webCheck.highlight, '#FFDF94')
          assert.equal(webCheck.btnLabel, 'Try again')
          assert.ok(webCheck.overflow <= 0, `${target.label} (${viewport.name}) horizontal overflow: ${webCheck.overflow}px`)
          await new Promise((done) => setTimeout(done, 100))
          assert.ok(servers.getAuthConfigReads() > readsBefore, `${target.label} Try again button triggered config retry`)
        } else {
          const layout = await browser.evalJs(`({
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          })`)
          assert.ok(layout.overflow <= 0, `${target.label} (${viewport.name}) horizontal overflow: ${layout.overflow}px`)
          assert.equal(layout.reducedMotion, true)
        }

        if (target.checkPrototype && viewport.name === 'desktop') {
          const interactive = await browser.evalJs(`(() => {
            const buttons = [...document.querySelectorAll('button')].filter((b) => !b.disabled)
            return buttons.length
          })()`)
          assert.ok(interactive >= 3, 'Expected interactive controls in prototype')
        }

        // Inject axe-core and enforce zero WCAG 2a / 2aa violations
        await browser.evalJs(`${axe.source}; true`)
        const violations = await browser.evalJs(`axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } })
          .then((r) => r.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            nodes: v.nodes.length,
            targets: v.nodes.map((n) => n.html.slice(0, 120)),
            help: v.help,
          })))`)
        assert.deepEqual(
          violations,
          [],
          `${target.label} (${viewport.name}) WCAG 2a/2aa axe violations: ${JSON.stringify(violations)}`,
        )

        const pageErrors = target.url.startsWith(marketing.origin)
          ? consumeExpectedNetworkErrors(consoleErrors, [{ status: 404, suffix: '/favicon.ico', count: 0 }])
          : consoleErrors
        assert.deepEqual(pageErrors, [], `${target.label} (${viewport.name}) console errors: ${pageErrors.join('; ')}`)
        assert.deepEqual(exceptions, [], `${target.label} (${viewport.name}) uncaught exceptions: ${exceptions.join('; ')}`)
        console.log(`PASS ${target.label} [${viewport.name}] h1="${ready}" axe_violations=0 console_errors=0`)
      }
    }

    const eligibilityScenarios = [
      { name: 'attestation', initialHeading: 'Confirm market and adult eligibility', finalHeading: 'Workspace ready' },
      { name: 'revocation', initialHeading: 'Workspace ready', finalHeading: 'Confirm market and adult eligibility' },
      { name: 'stale-policy', initialHeading: 'Confirm market and adult eligibility', finalHeading: 'Review updated eligibility policy' },
      { name: 'policy-unavailable', initialHeading: 'Eligibility unavailable', finalHeading: 'Eligibility unavailable' },
    ]

    for (const scenario of eligibilityScenarios) {
      for (const viewport of viewports) {
        const label = `eligibility-${scenario.name} [${viewport.name}]`
        consoleErrors.length = 0
        exceptions.length = 0
        servers.resetEligibilityScenario(scenario.name)

        await browser.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.mobile ? 2 : 1,
          mobile: viewport.mobile,
        })
        await browser.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        })

        const loaded = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: `${servers.webOrigin}/app` })
        await loaded
        await waitForHeading(browser, scenario.initialHeading, label)

        const posts = () => servers.eligibilityScenario.posts
        const selectAndSubmitAttestation = async () => {
          await clickWhenReady(browser, 'market US radio', `document.querySelector('#elig-market-US')`, label)
          await clickWhenReady(browser, 'attestation confirmation checkbox', `document.querySelector('#eligibility-confirm-checkbox')`, label)
          await clickWhenReady(browser, 'attestation submit button',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Confirm and submit self-attestation')`, label)
        }
        const revokeAttestation = async () => {
          await clickWhenReady(browser, 'revoke trigger',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Revoke self-attestation')`, label)
          await clickWhenReady(browser, 'confirm revocation',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Confirm revocation')`, label)
        }

        if (scenario.name === 'attestation') {
          await selectAndSubmitAttestation()
          await waitForHeading(browser, scenario.finalHeading, label)
          const text = await browser.evalJs(`document.body.innerText`)
          assert.match(text, /Active market: US/, `${label} active market summary`)
          assert.doesNotMatch(text, /Checking current eligibility/, `${label} stale eligibility copy must clear after attestation`)
          assert.equal(posts().length, 1, `${label} attestation POST count`)
          const [post] = posts()
          assert.equal(post.action, 'attest')
          assert.equal(post.market, 'US')
          assert.equal(post.expectedMarketPolicyVersion, 'market.us.1')
          assert.equal(post.expectedStatementVersion, 'stmt.us.1')
          assert.equal(post.confirm, true)
          assert.match(post.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
          assert.ok(servers.eligibilityScenario.reads >= 2, `${label} reload after attestation`)
        } else if (scenario.name === 'revocation') {
          await revokeAttestation()
          await waitForHeading(browser, scenario.finalHeading, label)
          await waitForBodyText(browser,
            'Your self-attestation was revoked. Candidate features stay closed unless you submit a new self-attestation.', label)
          assert.equal(posts().length, 1, `${label} revocation POST count`)
          const [post] = posts()
          assert.equal(post.action, 'revoke')
          assert.match(post.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
          assert.ok(servers.eligibilityScenario.reads >= 2, `${label} reload after revocation`)
        } else if (scenario.name === 'stale-policy') {
          await selectAndSubmitAttestation()
          await waitForHeading(browser, scenario.finalHeading, label)
          await waitForBodyText(browser,
            'The market policy or statement changed. Review the updated terms and confirm again, or revoke your self-attestation below.', label)
          // The stale notice is published synchronously, but the replacement markets arrive
          // asynchronously with the delayed post-409 status reload, so the refreshed market
          // option is awaited explicitly and separately before the market assertions (#220).
          await waitForEval(browser, 'refreshed CA market option',
            `Boolean(document.querySelector('#elig-market-CA'))`, label)
          const text = await browser.evalJs(`document.body.innerText`)
          assert.match(text, /CA \(Minimum age 18\+\)/, `${label} shows updated market`)
          assert.match(text, /Policy market\.ca\.2/, `${label} shows updated market policy version`)
          assert.match(text, /Statement stmt\.ca\.2/, `${label} shows updated statement version`)
          assert.match(text, /Self-attestation revocation/, `${label} keeps revocation available after stale policy`)
          assert.equal(posts().length, 1, `${label} stale attestation POST count`)
          assert.equal(posts()[0].action, 'attest')
          assert.ok(servers.eligibilityScenario.reads >= 2, `${label} reload after stale policy`)
        } else {
          const text = await browser.evalJs(`document.body.innerText`)
          assert.match(text, /Protected candidate features remain closed\./, `${label} fail-closed policy unavailable copy`)
          assert.match(text, /Self-attestation revocation/, `${label} keeps revocation available when policy unavailable`)
          await revokeAttestation()
          await waitForBodyText(browser, 'Your self-attestation was revoked. Candidate access remains closed.', label)
          assert.equal(posts().length, 1, `${label} policy-independent revocation POST count`)
          assert.equal(posts()[0].action, 'revoke')
          assert.ok(servers.eligibilityScenario.reads >= 2, `${label} reload after policy-independent revocation`)
        }

        let unexpectedConsoleErrors = consoleErrors
        if (scenario.name === 'stale-policy') {
          unexpectedConsoleErrors = consumeExpectedNetworkErrors(consoleErrors, [
            { status: 409, suffix: '/api/eligibility/attestation', count: 1 },
          ])
        } else if (scenario.name === 'policy-unavailable') {
          unexpectedConsoleErrors = consumeExpectedNetworkErrors(consoleErrors, [
            { status: 503, suffix: '/api/eligibility', count: 2 },
          ])
        }
        await checkPageAccessibility(browser, label, scenario.finalHeading, unexpectedConsoleErrors, exceptions)
      }
    }

    for (const viewport of viewports) {
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.mobile ? 2 : 1,
        mobile: viewport.mobile,
      })
      for (const scenario of [
        { name: 'initial-accept', kind: 'acceptance-required', text: 'Accept current contractual terms before purchase' },
        { name: 'policy-unavailable', kind: 'policy-unavailable', text: 'Contractual terms and checkout readiness are temporarily unavailable' },
      ]) {
        const label = `workspace-${scenario.kind} [${viewport.name}]`
        consoleErrors.length = 0
        exceptions.length = 0
        servers.resetEligibilityScenario('revocation')
        servers.resetPolicyScenario(scenario.name)
        const loaded = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: `${servers.webOrigin}/app` })
        await loaded
        await waitForBodyText(browser, scenario.text, label)
        assert.equal(await browser.evalJs(
          `Boolean(document.querySelector('[data-policy-banner-kind="${scenario.kind}"] a[href="/app/settings/policy"]'))`,
        ), true, `${label} policy settings link`)
        const errors = scenario.name === 'policy-unavailable'
          ? consumeExpectedNetworkErrors(consoleErrors, [{ status: 503, suffix: '/api/policy', count: 1 }])
          : consoleErrors
        await checkPageAccessibility(browser, label, 'Workspace ready', errors, exceptions)
      }
    }

    const policyScenarios = [
      {
        name: 'initial-accept',
        initialHeading: 'Accept current contractual terms',
        finalHeading: 'Policy acceptance active',
      },
      {
        name: 'clarification-banner',
        initialHeading: 'Policy acceptance active',
        finalHeading: 'Policy acceptance active',
      },
      {
        name: 'stale-material-update',
        initialHeading: 'Accept current contractual terms',
        finalHeading: 'Policy acceptance active',
      },
      {
        name: 'policy-unavailable',
        initialHeading: 'Legal policy unavailable',
        finalHeading: 'Legal policy unavailable',
      },
    ]

    for (const scenario of policyScenarios) {
      for (const viewport of viewports) {
        const label = `policy-${scenario.name} [${viewport.name}]`
        consoleErrors.length = 0
        exceptions.length = 0
        servers.resetPolicyScenario(scenario.name)

        await browser.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.mobile ? 2 : 1,
          mobile: viewport.mobile,
        })
        await browser.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        })

        // Clear browser-local dismissal state before starting each scenario
        const initLoad = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: `${servers.webOrigin}/app/settings/policy` })
        await initLoad
        await browser.evalJs(`window.localStorage.clear(); true`)
        const loaded = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: `${servers.webOrigin}/app/settings/policy` })
        await loaded
        await waitForHeading(browser, scenario.initialHeading, label)

        const posts = () => servers.policyScenario.posts
        if (scenario.name === 'initial-accept') {
          const domCheck = await browser.evalJs(`(() => {
            const box = document.querySelector('#policy-accept-checkbox')
            const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Accept current terms')
            return {
              hasBox: Boolean(box),
              checked: box?.checked,
              btnDisabled: btn?.disabled,
              injectedElements: document.querySelectorAll('not-html').length,
              hasLiteralText: (document.body?.innerText ?? '').includes('SYNTHETIC TERMS [plain-text-only] & v1.'),
            }
          })()`)
          assert.equal(domCheck.hasBox, true, `${label} checkbox missing`)
          assert.equal(domCheck.checked, false, `${label} checkbox must not be prechecked`)
          assert.equal(domCheck.btnDisabled, true, `${label} submit must stay disabled until checked`)
          assert.equal(domCheck.injectedElements, 0, `${label} plain text must not parse as HTML`)
          assert.equal(domCheck.hasLiteralText, true, `${label} plain text missing`)

          await clickWhenReady(browser, 'policy acceptance checkbox', `document.querySelector('#policy-accept-checkbox')`, label)
          await clickWhenReady(browser, 'accept policy submit button',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Accept current terms')`, label)
          await waitForHeading(browser, scenario.finalHeading, label)
          await waitForBodyText(browser, 'Recorded acceptance', label)
          assert.equal(posts().length, 1, `${label} acceptance POST count`)
          assert.equal(posts()[0].sourceContext, 'settings')
          assert.equal(posts()[0].expectedContractualVersion, 'legal-contract.1')
          assert.equal(posts()[0].expectedBundleDigest, 'a'.repeat(64))
          assert.ok(servers.policyScenario.reads >= 2, `${label} reload after accept`)
        } else if (scenario.name === 'clarification-banner') {
          const bannerBefore = await browser.evalJs(
            `Boolean(document.querySelector('[data-policy-banner-kind="non-material-notice"]'))`,
          )
          assert.equal(bannerBefore, true, `${label} expected dismissible clarification banner`)
          await clickWhenReady(browser, 'dismiss notice button',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Dismiss notice')`, label)
          const bannerAfter = await browser.evalJs(
            `Boolean(document.querySelector('[data-policy-banner-kind="non-material-notice"]'))`,
          )
          assert.equal(bannerAfter, false, `${label} expected banner to dismiss locally`)
          assert.equal(posts().length, 0, `${label} banner dismissal must never POST to backend`)

          const reloaded = browser.once('Page.loadEventFired')
          await browser.send('Page.reload')
          await reloaded
          await waitForHeading(browser, scenario.finalHeading, label)
          const bannerPersistedDismiss = await browser.evalJs(
            `Boolean(document.querySelector('[data-policy-banner-kind="non-material-notice"]'))`,
          )
          assert.equal(bannerPersistedDismiss, false, `${label} expected browser-local dismissal to persist across reload`)
        } else if (scenario.name === 'stale-material-update') {
          await clickWhenReady(browser, 'initial policy checkbox', `document.querySelector('#policy-accept-checkbox')`, label)
          await clickWhenReady(browser, 'initial accept button',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Accept current terms')`, label)
          await waitForHeading(browser, 'Review updated terms', label)
          await waitForBodyText(browser,
            'The published contractual terms or linked privacy notice changed. Review the updated terms and confirm acceptance again.',
            label)
          // The refreshed material banner appears asynchronously with the post-409 policy
          // reload (the scenario server delivers it late by design), so wait for it before
          // asserting that it cannot be dismissed (#215).
          await waitForEval(browser, 'non-dismissible material banner',
            `Boolean(document.querySelector('[data-policy-banner-kind="material-required"]'))`, label)
          const staleState = await browser.evalJs(`(() => ({
            checked: document.querySelector('#policy-accept-checkbox')?.checked,
            hasMaterialBanner: Boolean(document.querySelector('[data-policy-banner-kind="material-required"]')),
            hasDismissBtn: [...document.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Dismiss notice'),
            text: document.body?.innerText ?? '',
          }))()`)
          assert.equal(staleState.checked, false, `${label} checkbox must reset on stale_policy`)
          assert.equal(staleState.hasMaterialBanner, true, `${label} expected non-dismissible material banner`)
          assert.equal(staleState.hasDismissBtn, false, `${label} material update banner must not be dismissible`)
          assert.match(staleState.text, /UPDATED MATERIAL TERMS v2\./)

          await clickWhenReady(browser, 'updated policy checkbox', `document.querySelector('#policy-accept-checkbox')`, label)
          await clickWhenReady(browser, 'reaccept submit button',
            `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Accept current terms')`, label)
          await waitForHeading(browser, scenario.finalHeading, label)
          assert.equal(posts().length, 2, `${label} expected stale 409 + reacceptance POST`)
          assert.equal(posts()[1].expectedContractualVersion, 'legal-contract.2')
          assert.equal(posts()[1].sourceContext, 'reacceptance_notice')
        } else {
          await waitForBodyText(browser,
            'New purchases and checkout remain closed while existing purchased pass terms stay preserved.', label)
          assert.equal(posts().length, 0, `${label} must not submit while unavailable`)
        }

        let unexpectedConsoleErrors = consoleErrors
        if (scenario.name === 'stale-material-update') {
          unexpectedConsoleErrors = consumeExpectedNetworkErrors(consoleErrors, [
            { status: 409, suffix: '/api/policy/acceptance', count: 1 },
          ])
        } else if (scenario.name === 'policy-unavailable') {
          unexpectedConsoleErrors = consumeExpectedNetworkErrors(consoleErrors, [
            { status: 503, suffix: '/api/policy', count: 1 },
          ])
        }
        await checkPageAccessibility(browser, label, scenario.finalHeading, unexpectedConsoleErrors, exceptions)
      }
    }

    // #255 (Topic 12.3 §6): the read-only checkout-status page against the fixture
    // endpoint. Technical browser verification only — the copy rendered here is the
    // D9-proposed text pending product-owner and legal approval
    // (docs/v1.0/255-D9-COPY-INVENTORY.md); this section claims no D9 acceptance.
    {
      const label = 'checkout-status [desktop]'
      consoleErrors.length = 0
      exceptions.length = 0
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width: 1440, height: 900, deviceScaleFactor: 1, mobile: false,
      })
      await browser.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      })

      // Enter through the real authenticated shell: attested eligibility and an
      // accepted contractual policy gate the checkout-status route.
      servers.resetEligibilityScenario('attestation')
      const shellLoaded = browser.once('Page.loadEventFired')
      await browser.send('Page.navigate', { url: `${servers.webOrigin}/app` })
      await shellLoaded
      await waitForHeading(browser, 'Confirm market and adult eligibility', label)
      await clickWhenReady(browser, 'market US radio', `document.querySelector('#elig-market-US')`, label)
      await clickWhenReady(browser, 'attestation confirmation checkbox', `document.querySelector('#eligibility-confirm-checkbox')`, label)
      await clickWhenReady(browser, 'attestation submit button',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Confirm and submit self-attestation')`, label)
      await waitForHeading(browser, 'Workspace ready', label)
      servers.policyScenario.name = 'initial-accept'
      const policyReload = browser.once('Page.loadEventFired')
      await browser.send('Page.navigate', { url: `${servers.webOrigin}/app/settings/policy` })
      await policyReload
      await waitForHeading(browser, 'Accept current contractual terms', label)
      await clickWhenReady(browser, 'policy acceptance checkbox', `document.querySelector('#policy-accept-checkbox')`, label)
      await clickWhenReady(browser, 'accept policy submit button',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Accept current terms')`, label)
      await waitForEval(browser, 'policy acceptance committed',
        `[...document.querySelectorAll('button')].every((b) => b.textContent?.trim() !== 'Accept current terms')`, label)

      // The read-only status page itself.
      servers.resetCheckoutStatusScenario('pending_preparing')
      const statusLoaded = browser.once('Page.loadEventFired')
      await browser.send('Page.navigate', { url: `${servers.webOrigin}/app/checkout/status` })
      await statusLoaded
      await waitForHeading(browser, 'Current checkout', label)
      await waitForBodyText(browser, 'Pending — preparing', label)
      await waitForBodyText(browser, 'Your checkout is being prepared. Nothing is reported about any charge at this stage.', label)
      await waitForBodyText(browser, 'Quote window closes:', label)
      await waitForBodyText(browser, '30-day pass', label)
      await waitForEval(browser, 'automatic recheck marker',
        `document.querySelector('[data-checkout-polling="automatic"]') != null`, label)
      // §3.6: the automatic recheck fires (initialMs 1000, doubling capped at 2000).
      await new Promise((done) => setTimeout(done, 1700))
      assert.ok(servers.checkoutStatusScenario.reads >= 2, `${label} automatic recheck reads`)
      // Hold the next manual response beyond the pending automatic timeout.
      // The manual GET must stay in flight without another scheduled read.
      servers.resetCheckoutStatusScenario('awaiting')
      const manualResponse = Promise.withResolvers()
      servers.checkoutStatusScenario.holdNextResponse = manualResponse.promise
      try {
        await clickWhenReady(browser, 'recheck status button',
          `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Recheck status')`, label)
        await waitForEval(browser, 'manual recheck in flight',
          `[...document.querySelectorAll('button')].some((b) => b.disabled && b.textContent?.trim() === 'Checking…')`, label)
        await new Promise((done) => setTimeout(done, 2200))
        assert.equal(servers.checkoutStatusScenario.reads, 1, `${label} an automatic GET must not preempt the held manual read`)
      } finally {
        manualResponse.resolve()
      }
      await waitForBodyText(browser, 'Pending — awaiting confirmation', label)
      assert.ok(servers.checkoutStatusScenario.reads >= 1, `${label} manual recheck read`)
      // P1-1: after the manual recheck's response replaced the pending automatic
      // timer, exactly one live recheck-scale timer remains (never a duplicate), and
      // over the following window the schedule reads at its own cadence with no
      // duplicated reads (the fixture polling is 1000ms initial / 2000ms cap).
      await new Promise((done) => setTimeout(done, 400))
      const pendingTimers = await browser.evalJs('window.__pendingPollingTimers()')
      assert.ok(pendingTimers <= 1, `${label} duplicate polling timers after manual recheck: ${pendingTimers}`)
      const readsAtManual = servers.checkoutStatusScenario.reads
      await new Promise((done) => setTimeout(done, 5000))
      const readsInWindow = servers.checkoutStatusScenario.reads - readsAtManual
      assert.ok(readsInWindow >= 1 && readsInWindow <= 3,
        `${label} duplicate scheduled reads after manual recheck: ${readsInWindow} reads in 5s`)
      // A no_checkout response renders the no-checkout branch and stops the schedule.
      servers.resetCheckoutStatusScenario('no_checkout')
      await clickWhenReady(browser, 'recheck status button',
        `[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Recheck status')`, label)
      await waitForHeading(browser, 'No checkout', label)
      await waitForBodyText(browser, 'There is no checkout for this account yet.', label)
      const readsAtStop = servers.checkoutStatusScenario.reads
      await new Promise((done) => setTimeout(done, 2500))
      assert.equal(servers.checkoutStatusScenario.reads, readsAtStop,
        `${label} polling must stop after the no-checkout response`)
      // The same accessibility and console-error discipline as every other page.
      await checkPageAccessibility(browser, label, 'No checkout', consoleErrors, exceptions)
      console.log(`PASS ${label} automatic_reads>=2 manual_recheck=state_change polling_stops=no_checkout`)
    }
    await verifyCheckoutRevalidation(browser, servers)
    // The checkout liveness scenarios are part of the required browser verification
    // (hosted CI runs this default path), not an optional local-only mode; the
    // --checkout-liveness flag still runs them standalone for focused reproduction.
    await verifyCheckoutLiveness(browser, servers)
  } finally {
    await browser?.close()
    await marketing?.close()
    await servers.close()
  }
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
