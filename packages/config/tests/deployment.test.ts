import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DeploymentConfigError,
  readApiDeployment,
  readDatabaseDeployment,
  readSiteDeployment,
} from '../src/deployment.ts'
import { isWorkspacePath } from '../src/routes.ts'

const development = { APP_ENVIRONMENT: 'development', PUBLIC_ORIGIN: 'http://localhost:8787' }
const staging = { APP_ENVIRONMENT: 'staging', PUBLIC_ORIGIN: 'https://staging.example.test' }

test('accepts local site and hosted API bindings without projecting unrelated inputs', () => {
  assert.deepEqual(readSiteDeployment(development), {
    environment: 'development',
    origin: 'http://localhost:8787',
  })
  assert.deepEqual(readApiDeployment({ ...staging, PORT: '10000', PRIVATE_VALUE: 'fixture' }), {
    environment: 'staging',
    origin: 'https://staging.example.test',
    port: 10000,
  })
})

test('rejects missing, cross-environment and malformed origins and ports without echoing values', () => {
  for (const inputs of [
    {},
    { ...development, PUBLIC_ORIGIN: staging.PUBLIC_ORIGIN },
    { ...staging, PUBLIC_ORIGIN: development.PUBLIC_ORIGIN },
    { ...staging, PUBLIC_ORIGIN: 'http://staging.example.test' },
    { ...staging, PUBLIC_ORIGIN: 'https://fixture@staging.example.test' },
    { ...staging, PUBLIC_ORIGIN: 'https://staging.example.test/fixture' },
    { ...staging, PUBLIC_ORIGIN: 'fixture' },
  ]) {
    assert.throws(() => readSiteDeployment(inputs), (error) => (
      error instanceof DeploymentConfigError && !error.message.includes('fixture')
    ))
  }
  for (const port of [undefined, -1, '65536', '1e3', ' ', 1.2]) {
    assert.throws(() => readApiDeployment({ ...development, PORT: port }), /PORT/)
  }
})

test('matches workspace and operator route segment boundaries on the shared origin', () => {
  for (const path of ['/app', '/app/checkout/status', '/ops', '/ops/settings']) {
    assert.equal(isWorkspacePath(path), true, path)
  }
  for (const path of ['/', '/tools/file-check', '/application', '/ops-help', '/api/healthz']) {
    assert.equal(isWorkspacePath(path), false, path)
  }
})

test('validates database environments and quarantines private bindings from errors', () => {
  const localUrl = 'postgresql://app@localhost:5432/resume_test'
  const hostedUrl = 'postgresql://app:fixture@db.example.test/resume?sslmode=verify-full'
  assert.deepEqual(readDatabaseDeployment({ ...development, DATABASE_URL: localUrl }), {
    connectionUrl: localUrl,
    timeoutMs: 5000,
  })
  assert.equal(readDatabaseDeployment({ ...staging, DATABASE_URL: hostedUrl }).connectionUrl, hostedUrl)
  for (const inputs of [
    { ...staging, DATABASE_URL: localUrl },
    { ...development, DATABASE_URL: hostedUrl },
    { ...staging, DATABASE_URL: hostedUrl.replace('verify-full', 'disable') },
    { ...development, DATABASE_URL: `${localUrl}?host=db.example.test` },
    { ...staging, DATABASE_URL: `${hostedUrl}&sslmode=disable` },
  ]) {
    assert.throws(() => readDatabaseDeployment(inputs), (error) => (
      error instanceof DeploymentConfigError && /DATABASE_URL/.test(error.message) && !error.message.includes('fixture')
    ))
  }
})
