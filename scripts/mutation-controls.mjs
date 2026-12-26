import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const commerce = 'packages/db/src/commerce.ts'
const migration = 'packages/db/migrations/0012_catalog_prices_access_grants.sql'
const controls = [
  {
    name: 'Denial payload validation', file: commerce,
    edits: [[
      "  if (hasOutcomePayload(row)) throw new CommerceError('commerce_unavailable')\n  return new CommerceError(map[row.outcome])",
      '  return new CommerceError(map[row.outcome])',
    ]],
    assertion: 'denial with pass fields',
  },
  {
    name: 'Effective account binding', file: commerce,
    edits: [["row.outcome !== 'effective' || row.account_id !== actor.accountId ||", "row.outcome !== 'effective' ||"]],
    assertion: 'effective result for another account',
  },
  {
    name: 'Protected domain infrastructure precedence', file: commerce,
    edits: [
      [
        "if (!isInfrastructureFailure(error, context) &&\n            (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true))",
        'if (error instanceof ProtectedDomainError || preserveDomainError?.(error) === true)',
      ],
      [
        '    if (!isInfrastructureFailure(error, context) &&\n        (error instanceof CommerceError || (preservedError && error === preservedError.error)))',
        '    if (error instanceof CommerceError || (preservedError && error === preservedError.error))',
      ],
    ],
    assertion: 'abort overrides ProtectedDomainError',
  },
  {
    name: 'Gate 1 stale policy translation', file: commerce,
    edits: [[
      "        if (denial) throw denial\n        if (row.outcome !== 'admitted'",
      "        if (denial) throw row.outcome === 'stale_policy' ? new CommerceError('access_denied') : denial\n        if (row.outcome !== 'admitted'",
    ]],
    assertion: 'material publication requires new acceptance',
  },
  {
    name: 'Competing activation outcome', file: commerce,
    edits: [[
      "  active_pass: 'active_pass',\n})\nconst transitionErrorMap",
      "  active_pass: 'conflict',\n})\nconst transitionErrorMap",
    ]],
    assertion: 'the competing payment must fail as active_pass',
  },
  {
    name: 'Final checkout probe', file: migration,
    edits: [[
      'OR quote_rerun.active_merchant IS DISTINCT FROM quote.active_merchant\n    OR NOT commerce_access.active_offer_matches(admit_checkout.bound_environment, catalog_price_id) THEN',
      'OR quote_rerun.active_merchant IS DISTINCT FROM quote.active_merchant THEN',
    ]],
    assertion: 'final offer probe must reject admission after INSERT',
  },
]

assert.ok(process.env.TEST_DATABASE_URL, 'Provide TEST_DATABASE_URL for a disposable PostgreSQL test cluster')
const ref = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${process.argv[2] ?? 'HEAD'}^{commit}`],
  { cwd: repo, encoding: 'utf8' }).trim()
const temporary = mkdtempSync(join(tmpdir(), 'rezi-commerce-mutations-'))
const checkout = join(temporary, 'worktree')
let added = false

function test() {
  const { status, stdout, stderr, error } = spawnSync(process.execPath,
    ['--test', 'tests/commerce-store-entrypoints.test.ts'],
    { cwd: join(checkout, 'packages/db'), encoding: 'utf8', timeout: 90_000 })
  if (error) throw error
  return { status, output: stdout + stderr }
}

try {
  execFileSync('git', ['worktree', 'add', '--quiet', '--detach', checkout, ref], { cwd: repo })
  added = true
  execFileSync('pnpm', ['install', '--offline', '--frozen-lockfile', '--ignore-scripts'],
    { cwd: checkout, env: { ...process.env, CI: 'true' }, stdio: 'inherit', timeout: 120_000 })
  const baseline = test()
  assert.equal(baseline.status, 0, baseline.output)
  console.log(`Baseline ${ref}: pass`)

  for (const control of controls) {
    const file = join(checkout, control.file)
    const original = readFileSync(file, 'utf8')
    let mutated = original
    for (const [before, after] of control.edits) {
      assert.equal(mutated.split(before).length, 2, `Unique mutation site required for ${control.name}`)
      mutated = mutated.replace(before, after)
    }
    try {
      writeFileSync(file, mutated)
      const result = test()
      const assertion = result.output.split('  ---\n').some(block => {
        const lines = block.split('\n').map(line => line.trim())
        return lines.includes("code: 'ERR_ASSERTION'") &&
          ['', 'Missing expected rejection: '].some(prefix => lines.includes(`error: '${prefix}${control.assertion}'`))
      })
      assert.equal(result.status, 1, `${control.name} must fail an assertion\n${result.output}`)
      assert.ok(assertion,
        `${control.name} did not reach the intended assertion\n${result.output}`)
      console.log(`${control.name}: ${control.assertion}`)
    } finally {
      writeFileSync(file, original)
    }
  }
} finally {
  if (added) execFileSync('git', ['worktree', 'remove', '--force', checkout], { cwd: repo })
  rmSync(temporary, { recursive: true, force: true })
}
