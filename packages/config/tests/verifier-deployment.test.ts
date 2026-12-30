import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeploymentConfigError,
  readVerifierDeployment,
  readVerifierSocketDirectory,
} from '../src/deployment.ts'
import {
  readOrdinaryCommerceCredentials,
  readVerifierCommerceCredentials,
} from '../src/commerce-deployment.ts'

const commerceUrl = 'postgresql://commerce_role:pw@localhost:5432/resume_test'
const verifierUrl = 'postgresql://verifier_login:pw@localhost:5432/resume_test'
const base = {
  APP_ENVIRONMENT: 'test' as const,
  DEPLOYMENT_ID: 'srv-checkpoint.241',
  COMMERCE_DATABASE_ENDPOINT: commerceUrl.replace(':pw@', '@'),
  COMMERCE_VERIFIER_DATABASE_URL: verifierUrl,
  COMMERCE_VERIFIER_SOCKET_DIR: '/run/resume-studio/srv-checkpoint.241/verifier',
  DATABASE_TIMEOUT_MS: '5000',
}

test('readVerifierDeployment binds a distinct verifier login on the same local database and deployment', () => {
  const deployment = readVerifierDeployment(base)
  assert.equal(deployment.environment, 'test')
  assert.equal(deployment.deploymentId, 'srv-checkpoint.241')
  assert.equal(deployment.database.connectionUrl, verifierUrl)
  assert.equal(deployment.database.poolMax, undefined, 'the verifier composition holds no pool')
  assert.equal(deployment.socketDirectory, '/run/resume-studio/srv-checkpoint.241/verifier')

  // The verifier login must be a distinct authenticated user of the same local
  // database as the ordinary commerce pool (Topic 7.8 §2).
  assert.throws(() => readVerifierDeployment({ ...base, COMMERCE_VERIFIER_DATABASE_URL: commerceUrl }),
    (error: unknown) => error instanceof DeploymentConfigError, 'a shared username is rejected')
  assert.throws(() => readVerifierDeployment({
    ...base, COMMERCE_VERIFIER_DATABASE_URL: 'postgresql://verifier_login:pw@localhost:5432/resume_other',
  }), (error: unknown) => error instanceof DeploymentConfigError, 'a foreign database is rejected')
  assert.throws(() => readVerifierDeployment({
    ...base, COMMERCE_DATABASE_ENDPOINT: 'postgresql://commerce_role@localhost:5433/resume_test',
  }), (error: unknown) => error instanceof DeploymentConfigError, 'a different port is rejected')
  assert.throws(() => readVerifierDeployment({
    ...base, COMMERCE_DATABASE_ENDPOINT: 'postgresql://commerce_role@example.internal:5432/resume_test',
  }), (error: unknown) => error instanceof DeploymentConfigError, 'a non-local commerce pool is rejected')

  // F-04: no verifier composition exists for staging or production.
  for (const environment of ['staging', 'production', 'development'] as const) {
    if (environment === 'development') continue
    assert.throws(() => readVerifierDeployment({ ...base, APP_ENVIRONMENT: environment }),
      (error: unknown) => error instanceof DeploymentConfigError, `${environment} has no verifier`)
  }
  assert.doesNotThrow(() => readVerifierDeployment({ ...base, APP_ENVIRONMENT: 'development' }))

  // The socket directory is deployment-specific, absolute and free of
  // traversal or trailing-slash components.
  for (const invalid of [
    'run/resume-studio/verifier',            // relative
    '/run/resume-studio/verifier/',          // trailing slash
    '/run/../verifier',                      // traversal
    '/run/resume-studio/verifier/../other', // traversal component
    '',                                      // empty
    '/run/resume studio/verifier',            // whitespace component
  ]) {
    assert.throws(() => readVerifierDeployment({ ...base, COMMERCE_VERIFIER_SOCKET_DIR: invalid }),
      (error: unknown) => error instanceof DeploymentConfigError, `socket dir ${invalid || '(empty)'} is rejected`)
  }
  // The ordinary server reads only the optional socket directory: absent means
  // no configured verifier and the private client stays unavailable.
  assert.equal(readVerifierSocketDirectory({}), undefined)
  assert.equal(readVerifierSocketDirectory({
    COMMERCE_VERIFIER_SOCKET_DIR: '/run/resume-studio/srv-checkpoint.241/verifier',
  }), '/run/resume-studio/srv-checkpoint.241/verifier')
  assert.throws(() => readVerifierSocketDirectory({ COMMERCE_VERIFIER_SOCKET_DIR: 'relative/dir' }),
    (error: unknown) => error instanceof DeploymentConfigError)
})

test('the verifier credential map accepts only tagged Dodo test material and the ordinary map cannot carry it', () => {
  const merchantAccountId = '12345678-1234-4123-8123-123456789abc'
  const candidate = { merchantAccountId, bindingGeneration: '1', apiCredentialRef: 'key.1', webhookSecretRef: 'hook.1' }
  const token = 'dodo_test_sk_identifier.secret'
  const secret = 'whsec_' + 'a'.repeat(40)
  const read = (credential = token, material = secret) => readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      'key.1': { provider: 'dodo', merchantAccountId, bindingGeneration: '1', webhookRef: 'hook.1',
        read: credential, slots: { 'fixture.current': material } },
    }),
  })
  const credentials = read()
  assert.equal(credentials.resolve(candidate)?.slot('fixture.current'), secret)
  assert.equal(credentials.resolve(candidate)?.slot('other'), undefined)
  assert.equal(credentials.resolve({ ...candidate, merchantAccountId: 'other' }), undefined)
  assert.equal(credentials.resolve({ ...candidate, bindingGeneration: '2' }), undefined)
  assert.equal(credentials.resolve({ ...candidate, webhookSecretRef: 'other' }), undefined)
  assert.equal(credentials.resolve({ ...candidate, apiCredentialRef: 'other' }), undefined)
  assert.throws(() => readVerifierDeployment({ ...base, COMMERCE_DATABASE_ENDPOINT: commerceUrl }), DeploymentConfigError)
  // Live, untagged, foreign-provider, whitespace, short and empty-segment
  // credentials never reach the verifier map.
  for (const value of [
    `live_${'a'.repeat(40)}`,                 // untagged live form
    `dodo_live_${'a'.repeat(40)}`,            // live tag
    `sk_${'a'.repeat(40)}`,                   // foreign tag
    `dodo_test_${'a'.repeat(4)}`,            // too short
    `dodo_test_a b`,                          // whitespace
    'dodo_test_a..b',                         // empty segment around a dot
    'dodo_test_.abc',                         // empty segment after the tag
    'dodo_test_abc.',                         // empty trailing segment
    `paddle_${'a'.repeat(40)}`,              // foreign provider
  ]) {
    assert.throws(() => read(value), DeploymentConfigError, `credential ${value.slice(0, 20)} is rejected`)
  }
  for (const value of ['', 'whsec_short', 'whsec_' + '!'.repeat(40), 'whsec_' + 'a'.repeat(23) + '=']) {
    assert.throws(() => read(token, value), DeploymentConfigError)
  }
  assert.throws(() => readVerifierCommerceCredentials({ APP_ENVIRONMENT: 'test' }),
    (error: unknown) => error instanceof DeploymentConfigError, 'a missing map is rejected')
  assert.throws(() => readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'staging', COMMERCE_VERIFIER_CREDENTIALS_JSON: '{}',
  }), (error: unknown) => error instanceof DeploymentConfigError, 'staging holds no verifier credentials')

  // Credential isolation: the ordinary commerce map rejects every Dodo entry,
  // so Dodo secrets cannot cross into the ordinary runtime process contract.
  for (const malformed of [
    JSON.stringify({ api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } }, webhooks: {} }),
    JSON.stringify({ api: {}, webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } } }),
    'not json',
  ]) {
    assert.throws(() => readOrdinaryCommerceCredentials({
      APP_ENVIRONMENT: 'test', COMMERCE_CREDENTIALS_JSON: malformed,
    }), (error: unknown) => error instanceof DeploymentConfigError, 'ordinary commerce never decodes Dodo secrets')
  }
  assert.equal(readOrdinaryCommerceCredentials({ APP_ENVIRONMENT: 'test' }), undefined,
    'the ordinary runtime runs without any provider credential material')
})
