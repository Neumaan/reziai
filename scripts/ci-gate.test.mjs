import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'

import { GateError, decideResults, decideBootstrap } from './ci-gate.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const GATE_CLI = join(HERE, 'ci-gate.mjs')

// ---------------------------------------------------------------------------
// Decision table (P1-1): exactly the expected successful verification path.
// ---------------------------------------------------------------------------

const FULL_PASS = { eventName: 'pull_request', bootstrap: 'false', classifyResult: 'success', classifyMode: 'full', fullResult: 'success', docsResult: 'skipped' }
const DOCS_PASS = { eventName: 'pull_request', bootstrap: 'false', classifyResult: 'success', classifyMode: 'docs', fullResult: 'skipped', docsResult: 'success' }

test('decideResults accepts the two exactly-expected successful paths', () => {
  const full = decideResults(FULL_PASS)
  assert.equal(full.ok, true, full.reason)
  const docs = decideResults(DOCS_PASS)
  assert.equal(docs.ok, true, docs.reason)
})

test('classification failure, cancellation and skip never authorize a merge, even with both execution jobs skipped', () => {
  for (const classifyResult of ['failure', 'cancelled', 'skipped']) {
    const decision = decideResults({ ...FULL_PASS, classifyResult, fullResult: 'skipped', docsResult: 'skipped' })
    assert.equal(decision.ok, false, classifyResult)
    assert.match(decision.reason, /a merge cannot be authorized/)
  }
  for (const classifyResult of ['', undefined, 'weird']) {
    const decision = decideResults({ ...FULL_PASS, classifyResult })
    assert.equal(decision.ok, false)
    assert.match(decision.reason, /missing or invalid/)
  }
})

test('an unexpected full-verification conclusion never authorizes a merge', () => {
  for (const fullResult of ['failure', 'cancelled', 'skipped', undefined]) {
    const decision = decideResults({ ...FULL_PASS, fullResult })
    assert.equal(decision.ok, false, String(fullResult))
    assert.match(decision.reason, /full verification was/)
  }
  // The documentation job running alongside full verification is an
  // unexpected path, not a stronger one.
  const unexpected = decideResults({ ...FULL_PASS, docsResult: 'success' })
  assert.equal(unexpected.ok, false)
  assert.match(unexpected.reason, /not the expected verification path/)
})

test('an unexpected documentation-verification conclusion never authorizes a merge', () => {
  for (const docsResult of ['failure', 'cancelled', 'skipped', undefined]) {
    const decision = decideResults({ ...DOCS_PASS, docsResult })
    assert.equal(decision.ok, false, String(docsResult))
    assert.match(decision.reason, /documentation verification was/)
  }
  const unexpected = decideResults({ ...DOCS_PASS, fullResult: 'success' })
  assert.equal(unexpected.ok, false)
  assert.match(unexpected.reason, /not the expected verification path/)
})

test('a missing or invalid classification mode never authorizes a merge', () => {
  for (const classifyMode of ['', undefined, 'fast']) {
    const decision = decideResults({ ...FULL_PASS, classifyMode })
    assert.equal(decision.ok, false)
    assert.match(decision.reason, /no valid mode/)
  }
})

test('push events must receive full verification', () => {
  const pass = decideResults({ ...FULL_PASS, eventName: 'push' })
  assert.equal(pass.ok, true, pass.reason)
  const docs = decideResults({ ...DOCS_PASS, eventName: 'push' })
  assert.equal(docs.ok, false)
  assert.match(docs.reason, /push events must receive full verification/)
})

// ---------------------------------------------------------------------------
// Bootstrap rollout control (P1-4): the documentation fast path stays
// disabled while the trusted scripts are not on the target base.
// ---------------------------------------------------------------------------

test('decideBootstrap disables the documentation fast path during initial rollout', () => {
  const full = decideBootstrap({ bootstrap: 'true', classifyMode: 'full' })
  assert.equal(full.ok, true)
  const docs = decideBootstrap({ bootstrap: 'true', classifyMode: 'docs' })
  assert.equal(docs.ok, false)
  assert.match(docs.reason, /initial rollout/)
  const normal = decideBootstrap({ bootstrap: 'false', classifyMode: 'docs' })
  assert.equal(normal.ok, true)
})

// ---------------------------------------------------------------------------
// CLI integration: live pull-request revalidation at the final gate.
// ---------------------------------------------------------------------------

// A local GitHub API mock serving the live pull request exactly as the gate
// requests it.
async function startApiMock(t, { pull, failWith = null, trackRequests = false } = {}) {
  const requests = []
  const server = http.createServer((request, response) => {
    if (trackRequests) requests.push(`${request.method} ${request.url}`)
    if (failWith) {
      response.statusCode = failWith.status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(failWith.body ?? {}))
      return
    }
    const url = new URL(request.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)
    response.setHeader('content-type', 'application/json')
    if (parts[3] === 'pulls' && parts.length === 5) {
      response.end(JSON.stringify(pull))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, requests }
}

const HEAD = 'a'.repeat(64)
const BASE = 'b'.repeat(64)
const LIVE_PULL = { number: 1, state: 'open', head: { sha: HEAD }, base: { ref: 'main', sha: BASE } }

function runGate(api, { env = {}, apiUrl } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [GATE_CLI], {
      env: {
        ...process.env,
        CI_EVENT_NAME: 'pull_request',
        CI_PR_NUMBER: '1',
        CI_CLASSIFIED_HEAD: HEAD,
        CI_CLASSIFIED_BASE: BASE,
        CI_BASE_REF: 'main',
        CI_BOOTSTRAP: 'false',
        GATE_CLASSIFY_RESULT: 'success',
        GATE_CLASSIFY_MODE: 'full',
        GATE_FULL_RESULT: 'success',
        GATE_DOCS_RESULT: 'skipped',
        GITHUB_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'test/local',
        GITHUB_API_URL: apiUrl ?? api.url,
        ...env,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ status: code, signal, stdout, stderr })
    })
  })
}

test('the full-verification path passes with live identity confirmed', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /verdict: PASS/)
  assert.match(result.stdout, /live pull request identity confirmed/)
  assert.match(result.stdout, /pre-merge freshness check/)
})

test('the documentation path passes with live identity confirmed', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, {
    env: { GATE_CLASSIFY_MODE: 'docs', GATE_FULL_RESULT: 'skipped', GATE_DOCS_RESULT: 'success' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /verdict: PASS/)
})

test('classification failure with both execution jobs skipped fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, {
    env: { GATE_CLASSIFY_RESULT: 'failure', GATE_FULL_RESULT: 'skipped', GATE_DOCS_RESULT: 'skipped' },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /classification was failure, not successful/)
})

test('a cancelled or missing execution result fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const cancelled = await runGate(api, { env: { GATE_FULL_RESULT: 'cancelled' } })
  assert.equal(cancelled.status, 1)
  assert.match(cancelled.stderr, /full verification was cancelled/)
  const missing = await runGate(api, { env: { GATE_FULL_RESULT: '' } })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /full verification was \(missing\)|missing or invalid/)
})

test('head advancement between jobs fails closed at the gate', async (t) => {
  const api = await startApiMock(t, {
    pull: { ...LIVE_PULL, head: { sha: 'c'.repeat(64) } },
  })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull request head advanced or changed/)
})

test('base advancement before the final gate fails closed at the gate', async (t) => {
  const api = await startApiMock(t, {
    pull: { ...LIVE_PULL, base: { ref: 'main', sha: 'd'.repeat(64) } },
  })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull request base advanced or changed/)
})

test('a retargeted pull request fails closed at the gate', async (t) => {
  const api = await startApiMock(t, {
    pull: { ...LIVE_PULL, base: { ref: 'other-branch', sha: BASE } },
  })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /retargeted/)
})

test('a closed pull request fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: { ...LIVE_PULL, state: 'closed' } })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not open at the final gate/)
})

test('a pull identity mismatch from the API fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: { ...LIVE_PULL, number: 2 } })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull identity mismatch/)
})

test('GitHub API client errors fail closed at the gate', async (t) => {
  const api = await startApiMock(t, { failWith: { status: 404 } })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /returned 404 \(fail closed\)/)
})

test('GitHub API server errors fail closed after bounded retries', async (t) => {
  const api = await startApiMock(t, { failWith: { status: 500 }, trackRequests: true })
  const result = await runGate(api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unreachable after retries: HTTP 500/)
  assert.ok(api.requests.length >= 3, `expected at least 3 attempts, saw ${api.requests.length}`)
})

test('a malformed classified identity fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const badHead = await runGate(api, { env: { CI_CLASSIFIED_HEAD: 'HEAD; rm -rf /' } })
  assert.equal(badHead.status, 1)
  assert.match(badHead.stderr, /classified identity is missing or malformed/)
})

test('bootstrap rollout with a documentation fast-path decision fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, {
    env: {
      CI_BOOTSTRAP: 'true',
      GATE_CLASSIFY_MODE: 'docs',
      GATE_FULL_RESULT: 'skipped',
      GATE_DOCS_RESULT: 'success',
    },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /initial rollout/)
})

test('bootstrap rollout with full verification passes at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, { env: { CI_BOOTSTRAP: 'true' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /initial rollout \(bootstrap\): full verification only/)
})

test('push events conclude without any pull-request API access', async (t) => {
  // No server is started at all: an unreachable API URL proves the push path
  // never contacts the API.
  const result = await runGate({ url: 'http://127.0.0.1:9' }, { apiUrl: 'http://127.0.0.1:9', env: { CI_EVENT_NAME: 'push' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /push event: exact pushed head verified/)
  assert.match(result.stdout, /verdict: PASS/)
})

test('an unsupported event name fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, { env: { CI_EVENT_NAME: 'schedule' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unsupported event/)
})

test('a malformed CI_BOOTSTRAP flag fails closed at the gate', async (t) => {
  const api = await startApiMock(t, { pull: LIVE_PULL })
  const result = await runGate(api, { env: { CI_BOOTSTRAP: 'maybe' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /CI_BOOTSTRAP must be "true" or "false"/)
})

test('GateError is exported for diagnostics', () => {
  assert.equal(typeof GateError, 'function')
  assert.ok(new GateError('x') instanceof Error)
})
