import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const dbRoot = fileURLToPath(new URL('..', import.meta.url))
const drizzleBin = join(dbRoot, 'node_modules', '.bin', 'drizzle-kit')

function runDrizzle(cwd: string, args: string[]) {
  return execFileSync(drizzleBin, args, {
    cwd,
    encoding: 'utf8',
  })
}

test('drizzle-kit check passes and unchanged schema generation is a clean no-op', async () => {
  const checkOutput = runDrizzle(dbRoot, ['check'])
  assert.match(checkOutput, /Everything's fine/)

  const tempDir = await mkdtemp(join(tmpdir(), 'rezi-drizzle-drift-'))
  try {
    for (const entry of ['drizzle.config.ts', 'package.json', 'tsconfig.json', 'src', 'migrations']) {
      await cp(join(dbRoot, entry), join(tempDir, entry), { recursive: true })
    }
    await symlink(join(dbRoot, 'node_modules'), join(tempDir, 'node_modules'))

    const beforeFiles = (await readdir(join(tempDir, 'migrations'))).filter((name) => name.endsWith('.sql')).sort()
    const noopOutput = runDrizzle(tempDir, ['generate', '--name', 'drift_probe'])
    const afterFiles = (await readdir(join(tempDir, 'migrations'))).filter((name) => name.endsWith('.sql')).sort()

    assert.match(noopOutput, /No schema changes, nothing to migrate/)
    assert.deepEqual(afterFiles, beforeFiles)

    // Probe a legitimate incremental schema extension to confirm only incremental DDL is generated.
    const schemaPath = join(tempDir, 'src', 'schema.ts')
    const currentSchema = await readFile(schemaPath, 'utf8')
    await writeFile(
      schemaPath,
      `${currentSchema}\nexport const auditDriftProbe = pgTable('audit_drift_probe', { id: uuid('id').primaryKey() })\n`,
    )
    runDrizzle(tempDir, ['generate', '--name', 'incremental_probe'])
    const nextFiles = (await readdir(join(tempDir, 'migrations'))).filter((name) => name.endsWith('.sql')).sort()
    assert.equal(nextFiles.length, beforeFiles.length + 1)
    const generatedName = nextFiles.find((name) => !beforeFiles.includes(name))!
    // Checkpoint 12.3.2: 0020_checkout_admission_dispatch is the newest journal
    // entry, so the probe's incremental extension generates the 0021 slot.
    assert.match(generatedName, /^0021_incremental_probe\.sql$/)
    const generatedSql = await readFile(join(tempDir, 'migrations', generatedName), 'utf8')
    assert.match(generatedSql, /CREATE TABLE "audit_drift_probe"/)
    assert.doesNotMatch(
      generatedSql,
      /CREATE TABLE "(consent_events|eligibility_events|policy_acceptance_events|policy_bundle_snapshots|accounts)"/,
    )
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})
