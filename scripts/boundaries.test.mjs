import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

function sourceFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'prototype', 'dist'].includes(entry.name)) {
      return sourceFiles(path)
    }
    return entry.isFile() && /\.(?:[cm]?[jt]sx?|astro)$/.test(path) ? [path] : []
  })
}

test('production feature modules read deployment settings through the startup adapter', () => {
  const allowedEnvironmentReaders = new Set([
    'apps/api/src/server.ts',
    'apps/api/scripts/migrate.ts',
    'packages/db/tests/settings.ts',
  ])
  for (const file of [...sourceFiles('apps'), ...sourceFiles('packages')]) {
    if (!allowedEnvironmentReaders.has(file)) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(?:process|import\.meta)\.env\b/, file)
    }
  }
})

test('browser entry points only import public policy and exclude the standalone prototype', () => {
  const browserSources = sourceFiles('apps/web/src')
  for (const file of browserSources) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:config\/(?:src\/)?(?:deployment|auth-policy|auth-fixture|runtime|draft|capabilities|governance|eligibility-policy)|@resume-studio\/(?:auth|db|rate-limit|api-contract\/(?:auth-routes|governance))|@clerk\/backend|cloudflare:workers|(?:\.\.\/)+.*\bprototype\b)/, file)
  }
  assert.doesNotMatch(readFileSync('apps/web/index.html', 'utf8'), /prototype/, 'apps/web/index.html')
  assert.doesNotMatch(readFileSync('apps/web/worker.ts', 'utf8'), /from ['"][^'"]*prototype/, 'apps/web/worker.ts')
})
