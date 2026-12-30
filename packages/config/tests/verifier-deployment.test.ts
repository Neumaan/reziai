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
  COMMERCE_DATABASE_URL: commerceUrl,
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
    ...base, COMMERCE_DATABASE_URL: 'postgresql://commerce_role:pw@localhost:5433/resume_test',
  }), (error: unknown) => error instanceof DeploymentConfigError, 'a different port is rejected')
  assert.throws(() => readVerifierDeployment({
    ...base, COMMERCE_DATABASE_URL: 'postgresql://commerce_role:pw@example.internal:5432/resume_test',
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
  const credentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
      webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
    }),
  })
  assert.deepEqual(credentials.resolve('key.1', 'hook.1'), {
    apiKey: `dodo_test_${'a'.repeat(40)}`, webhookSecret: `whsec_${'a'.repeat(40)}`,
  })
  assert.equal(credentials.resolve('key.2', 'hook.1'), undefined, 'an unprovisioned API ref resolves nothing')
  assert.equal(credentials.resolve('key.1', 'hook.2'), undefined, 'an unprovisioned webhook ref resolves nothing')

  // Dotted identifier/secret form with no empty segment around a dot.
  assert.doesNotThrow(() => readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      api: { 'key.1': { provider: 'dodo', value: 'dodo_test_sk_identifier.secret' } },
      webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
    }),
  }))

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
    assert.throws(() => readVerifierCommerceCredentials({
      APP_ENVIRONMENT: 'test',
      COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
        api: { 'key.1': { provider: 'dodo', value } },
        webhooks: { 'hook.1': { provider: 'dodo', value: `whsec_${'a'.repeat(40)}` } },
      }),
    }), (error: unknown) => error instanceof DeploymentConfigError, `credential ${value.slice(0, 20)} is rejected`)
  }
  for (const value of ['', 'whsec_short', `whsec_${'!'.repeat(40)}`]) {
    assert.throws(() => readVerifierCommerceCredentials({
      APP_ENVIRONMENT: 'test',
      COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
        api: { 'key.1': { provider: 'dodo', value: `dodo_test_${'a'.repeat(40)}` } },
        webhooks: { 'hook.1': { provider: 'dodo', value } },
      }),
    }), (error: unknown) => error instanceof DeploymentConfigError, `webhook secret is rejected: ${value}`)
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
