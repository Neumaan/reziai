import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { controls } from './controls.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = dirname(here)
const suites = readdirSync(join(pkg, 'tests')).filter((file) => file.endsWith('.test.ts')).map((file) => join('tests', file))
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function run(cwd, files, name) {
  const args = ['--disable-warning=ExperimentalWarning', '--test', '--test-reporter', join(here, 'assertions.mjs')]
  if (name) args.push('--test-name-pattern', `^${escapeRegex(name)}$`)
  const child = spawnSync(process.execPath, [...args, ...files], { cwd, encoding: 'utf8', timeout: 15_000 })
  const events = (child.stdout ?? '').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  return { events, status: child.status, error: child.error, signal: child.signal, stderr: child.stderr }
}

const baseline = run(pkg, suites)
if (baseline.error || baseline.signal || baseline.status !== 0 || !baseline.events.length || baseline.events.some((event) => !event.passed)) {
  console.error(baseline)
  throw new Error('The complete behavioral baseline must pass before mutation.')
}
const findings = []
for (const control of controls) {
  const temp = mkdtempSync(join(tmpdir(), 'ats-c1-mutation-'))
  try {
    for (const entry of ['src', 'tests', 'bench', 'fixtures', 'package.json']) cpSync(join(pkg, entry), join(temp, entry), { recursive: true })
    const path = /^(?:src|tests|bench|fixtures)[\\/]/.test(control.file) ? join(temp, control.file) : join(temp, 'src', control.file)
    const original = readFileSync(path, 'utf8')
    if (original.split(control.anchor).length !== 2) throw new Error('mutation anchor must occur exactly once')
    writeFileSync(path, original.replace(control.anchor, () => control.replacement))
    const result = run(temp, [join('tests', control.suite + '.test.ts')], control.test)
    const [attempt] = result.events
    if (result.error || result.signal || result.status !== 1 || result.events.length !== 1
      || attempt.name !== control.test || attempt.nesting !== 0 || attempt.passed || attempt.failureType !== 'testCodeFailure'
      || attempt.code !== 'ERR_ASSERTION' || !Object.entries(control.diagnostic).every(([field, value]) =>
        value instanceof RegExp ? value.test(attempt[field] ?? '') : Object.is(value, attempt[field]))) {
      throw new Error(`unexpected outcome: ${JSON.stringify(result)}`)
    }
    findings.push({ ...control, outcome: 'Killed' })
  } catch (error) {
    findings.push({ ...control, outcome: 'Failed verification' })
    console.error(`${control.label}: ${error.message}`)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
const passed = findings.filter((row) => row.outcome === 'Killed').length
const report = [
  '# Mutation verification', '',
  `The baseline passed ${baseline.events.length} tests across ${suites.length} suites. ${passed} of ${findings.length} controls failed the named behavioral assertion with the designated diagnostic.`, '',
  'Run with `pnpm --filter @resume-studio/ats-engine test:mutations`. The runner checks the structured diagnostic from the one selected test and removes each isolated source copy. Output is deterministic. To refresh this file, redirect the successful output to a temporary file, then replace this report.', '',
  '| Control | Designated test | Result |', '| --- | --- | --- |',
  ...findings.map((row) => `| ${row.label} | ${row.test} | ${row.outcome} |`), '',
].join('\n')
process.stdout.write(report)
if (passed !== findings.length) process.exitCode = 1
