import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeploymentConfigError,
  readDatabaseDeployment,
  readPresentationSourceDeployment,
  readPresentationSourceTimeoutMs,
  readServerDatabaseDeployments,
} from '../src/deployment.ts'
import { fetchPresentationSnapshot, projectionSnapshot, seedProjectionSnapshot } from '../src/projection.ts'

const identityUrl = 'postgresql://identity_role:pw@localhost:5432/resume_test'
const governanceUrl = 'postgresql://governance_role:pw@localhost:5432/resume_test'
const privacyUrl = 'postgresql://privacy_role:pw@localhost:5432/resume_test'
const eligibilityUrl = 'postgresql://eligibility_role:pw@localhost:5432/resume_test'
const policyUrl = 'postgresql://policy_role:pw@localhost:5432/resume_test'

test('R-3 readServerDatabaseDeployments validates per-role pools, distinct logins, and F-04 staging lock', () => {
  assert.deepEqual(readDatabaseDeployment({ APP_ENVIRONMENT: 'development', DATABASE_URL: identityUrl, DATABASE_POOL_MAX: '8' }), {
    connectionUrl: identityUrl,
    timeoutMs: 5000,
    poolMax: 8,
  })

  const configured = readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    GOVERNANCE_DATABASE_URL: governanceUrl,
    GOVERNANCE_AUTHORITY_DATABASE_URL: 'postgresql://authority_role:pw@localhost:5432/resume_test',
    GOVERNANCE_AUTHORITY_CONNECTION_BUDGET: JSON.stringify({ peakProcesses: 1, otherConnections: 4, reservedConnections: 3, connectionLimit: 100 }),
    PRIVACY_DATABASE_URL: privacyUrl,
    ELIGIBILITY_DATABASE_URL: eligibilityUrl,
    POLICY_DATABASE_URL: policyUrl,
    DEPLOYMENT_ID: 'local-deploy.1',
    DATABASE_POOL_MAX: '5',
    OUTBOX_POLL_INTERVAL_MS: '250',
    OUTBOX_BATCH_SIZE: '10',
  })
  assert.equal(configured.poolMax, 5)
  assert.equal(configured.outboxPollIntervalMs, 250)
  assert.equal(configured.outboxBatchSize, 10)
  assert.equal(configured.governance?.connectionUrl, governanceUrl)
  assert.equal(configured.privacy?.connectionUrl, privacyUrl)
  assert.equal(configured.eligibility?.connectionUrl, eligibilityUrl)
  assert.equal(configured.policy?.connectionUrl, policyUrl)

  // Shared role username across capability pools is rejected at startup without leaking credentials
  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    GOVERNANCE_DATABASE_URL: identityUrl.replace(':pw@', ':othersecret@'),
    DEPLOYMENT_ID: 'local-deploy.1',
  }), (error) => error instanceof DeploymentConfigError && !error.message.includes('othersecret') && !error.message.includes('identity_role'))

  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    GOVERNANCE_DATABASE_URL: governanceUrl,
    POLICY_DATABASE_URL: identityUrl.replace(':pw@', ':polsecret@'),
    DEPLOYMENT_ID: 'local-deploy.1',
  }), (error) => error instanceof DeploymentConfigError && !error.message.includes('polsecret') && !error.message.includes('identity_role'))

  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    POLICY_DATABASE_URL: policyUrl,
    DEPLOYMENT_ID: 'local-deploy.1',
  }), /GOVERNANCE_DATABASE_URL/)

  // Capability stores require governance + DEPLOYMENT_ID and stay blocked in staging/production
  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    ELIGIBILITY_DATABASE_URL: eligibilityUrl,
    DEPLOYMENT_ID: 'local-deploy.1',
  }), /GOVERNANCE_DATABASE_URL/)

  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'test',
    DATABASE_URL: identityUrl,
    GOVERNANCE_DATABASE_URL: governanceUrl,
  }), /DEPLOYMENT_ID/)

  assert.throws(() => readServerDatabaseDeployments({
    APP_ENVIRONMENT: 'staging',
    DATABASE_URL: 'postgresql://id_role:secret@db.example.test/resume?sslmode=verify-full',
    GOVERNANCE_DATABASE_URL: 'postgresql://gov_role:secret@db.example.test/resume?sslmode=verify-full',
    DEPLOYMENT_ID: 'staging-1',
  }), /APP_ENVIRONMENT/)
})

test('R-3 presentation source deployment and live snapshot fetching fail closed cleanly', async () => {
  assert.equal(readPresentationSourceDeployment({ APP_ENVIRONMENT: 'development', PUBLIC_ORIGIN: 'http://localhost:8787' }), undefined)
  assert.equal(readPresentationSourceTimeoutMs({ APP_ENVIRONMENT: 'development', PUBLIC_ORIGIN: 'http://localhost:8787' }), 400)
  assert.equal(readPresentationSourceTimeoutMs({
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    PRESENTATION_TIMEOUT_MS: '1250',
  }), 1250)
  assert.throws(() => readPresentationSourceTimeoutMs({
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    PRESENTATION_TIMEOUT_MS: '50',
  }), DeploymentConfigError)
  assert.throws(() => readPresentationSourceDeployment({
    APP_ENVIRONMENT: 'staging',
    PUBLIC_ORIGIN: 'https://app.example.test',
    PRESENTATION_API_ORIGIN: 'http://localhost:10000',
  }), /PRESENTATION_API_ORIGIN|PUBLIC_ORIGIN/)

  const source = readPresentationSourceDeployment({
    APP_ENVIRONMENT: 'development',
    PUBLIC_ORIGIN: 'http://localhost:8787',
    PRESENTATION_API_ORIGIN: 'http://127.0.0.1:10000',
    PRESENTATION_TIMEOUT_MS: '300',
  })!
  assert.equal(source.apiOrigin, 'http://127.0.0.1:10000')
  assert.equal(source.timeoutMs, 300)

  const seed = seedProjectionSnapshot('development')
  const valid = projectionSnapshot('development', 2, {
    ...seed.projection.presentation,
    version: 'presentation.2',
  })
  const accepted = await fetchPresentationSnapshot(source.apiOrigin, 'development', 300, async () => Response.json(valid))
  assert.equal(accepted?.publicationVersion, 2)

  // Reject wrong environment, malformed JSON, non-200 and transport throw
  const wrongEnv = projectionSnapshot('test', 3, valid.projection.presentation)
  assert.equal(await fetchPresentationSnapshot(source.apiOrigin, 'development', 300, async () => Response.json(wrongEnv)), undefined)
  assert.equal(await fetchPresentationSnapshot(source.apiOrigin, 'development', 300, async () => new Response('down', { status: 503 })), undefined)
  assert.equal(await fetchPresentationSnapshot(source.apiOrigin, 'development', 300, async () => { throw new Error('ECONNREFUSED') }), undefined)
})
