// RS-009 E5 remediation — discriminating mutation controls for the shared
// document/render package and the #264 snapshot hardening.
//
// Eight controls, one invariant each. The harness mirrors the E1 harness
// guarantees exactly:
//   1. A passing unmodified baseline runs first (document-render + config
//      editor-policy suites).
//   2. Each control applies exactly ONE textual mutation to the committed
//      implementation and changes exactly ONE intended invariant.
//   3. The designated behavioral test executes in an ISOLATED, DISPOSABLE GIT
//      WORKTREE — the main working tree is never mutated, and cleanup is
//      verified after every control.
//   4. The control passes only when the designated test FAILS AT THE ACTUAL
//      INTENDED ASSERTION: the harness parses the node:test TAP output and
//      requires (a) the designated test to be among the failing tests, (b)
//      the failure to be an ERR_ASSERTION whose diagnostic contains the
//      expected assertion message, (c) the expected message NOT to be a
//      substring of the test title (no title matching), and (d) no module
//      compilation or load errors anywhere in the output. Compilation
//      errors, unrelated exceptions and wrong-reason failures are rejected.
//   5. The worktree is removed and `git worktree list` is verified clean.
//
// Usage (from the repository root, with a clean working tree):
//   node scripts/e5-mutation-controls.mjs
// The E5 controls need no browser binary: every designated test is a node
// suite in the shared package or the config contract.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repo = new URL('..', import.meta.url).pathname
const packageDir = 'packages/document-render'
const configDir = 'packages/config'
const nodeFlags = ['--disable-warning=ExperimentalWarning']
const moduleErrorPattern = /Error \[ERR_MODULE_NOT_FOUND\]|SyntaxError \[|ERR_INVALID_TYPESCRIPT_SYNTAX|ERR_UNKNOWN_MODULE_FORMAT/

function run(command, cwd, env = {}) {
  return spawnSync(command.args[0], command.args.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 96 * 1024 * 1024 })
}

function gitStatus() {
  return execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })
}

function worktreeList() {
  return execFileSync('git', ['worktree', 'list'], { cwd: repo, encoding: 'utf8' })
}

// ---- isolated worktree management -----------------------------------------
function createWorktree() {
  const dir = mkdtempSync(join(tmpdir(), 'reziai-e5-mutation-'))
  execFileSync('git', ['worktree', 'add', '--detach', dir, 'HEAD'], { cwd: repo, encoding: 'utf8' })
  const install = spawnSync('corepack', ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'], { cwd: dir, encoding: 'utf8' })
  if (install.status !== 0) {
    removeWorktree(dir)
    throw new Error(`worktree dependency installation failed:\n${install.stdout}\n${install.stderr}`)
  }
  return dir
}

function removeWorktree(dir) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: repo, stdio: 'ignore' })
  } catch {
    rmSync(dir, { recursive: true, force: true })
    try { execFileSync('git', ['worktree', 'prune'], { cwd: repo, stdio: 'ignore' }) } catch { /* none */ }
  }
}

function applyMutation(root, file, replacements) {
  const path = join(root, file)
  let content = readFileSync(path, 'utf8')
  for (const { find, replace } of replacements) {
    if (!content.includes(find)) {
      throw new Error(`mutation anchor not found in ${file}: ${JSON.stringify(find.slice(0, 90))}`)
    }
    if (content.split(find).length > 2) {
      throw new Error(`mutation anchor is not unique in ${file}: ${JSON.stringify(find.slice(0, 90))}`)
    }
    content = content.replace(find, replace)
  }
  writeFileSync(path, content)
}

// ---- TAP failure diagnostics ----------------------------------------------
function parseTapFailures(tap) {
  const failures = []
  const lines = tap.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)not ok \d+ - (.+)$/)
    if (!match) continue
    const indent = match[1]
    const block = []
    for (let next = index + 1; next < lines.length; next += 1) {
      const line = lines[next]
      if (line.trim() === '' || line.trim() === '...') { block.push(line); continue }
      const lineIndent = line.match(/^(\s*)/)?.[1] ?? ''
      if (lineIndent.length <= indent.length && /^(not )?ok \d+ |^# |^1\.\.\d|^TAP/.test(line.trim() === line ? line : line.trimStart())) {
        if (/^(not )?ok \d+ |^# |^1\.\.\d/.test(line.trim())) break
      }
      block.push(line)
      if (block.length > 400) break
    }
    failures.push({ name: match[2], block: block.join('\n') })
  }
  return failures
}

function controlPasses({ output, designatedName, expectedReason }) {
  if (moduleErrorPattern.test(output)) {
    return { pass: false, detail: 'the run failed to load or compile (module/syntax error), which is not behavioral evidence' }
  }
  const failures = parseTapFailures(output)
  if (failures.length === 0) {
    return { pass: false, detail: 'no failing test was reported at all' }
  }
  const designated = failures.filter((failure) => failure.name.includes(designatedName) && failure.block.includes('ERR_ASSERTION'))
  if (designated.length === 0) {
    const named = failures.find((failure) => failure.name.includes(designatedName))
    if (!named) {
      return { pass: false, detail: `the designated test "${designatedName}" did not fail (failing: ${failures.map((f) => f.name.slice(0, 40)).join(' | ')})` }
    }
    return { pass: false, detail: `the designated test failed without an assertion diagnostic (wrong-reason failure): ${named.block.split('\n').filter((line) => line.includes('error') || line.includes('code')).join(' | ').slice(0, 160)}` }
  }
  if (!designated.some((failure) => failure.block.includes(expectedReason))) {
    return { pass: false, detail: `the designated test failed at a different assertion than the intended one; expected the diagnostic to contain "${expectedReason}"` }
  }
  if (designatedName.includes(expectedReason)) {
    return { pass: false, detail: 'the expected reason is a substring of the designated test title (title matching is not accepted)' }
  }
  return { pass: true, detail: `failed at the intended assertion: "${expectedReason}"` }
}

// ---- designated test commands ----------------------------------------------
const packageTest = (testFile, namePattern) => ({
  name: namePattern,
  cwdRelative: packageDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', '--test-name-pattern', namePattern, `tests/${testFile}`] },
  env: {},
})
const configTest = (namePattern) => ({
  name: namePattern,
  cwdRelative: configDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', '--test-name-pattern', namePattern, 'tests/editor-policy.test.ts'] },
  env: {},
})

// ---- the controls -----------------------------------------------------------
const controls = [
  {
    id: 1,
    mutation: 'Validate and record the caller\'s settings object separately (drop the snapshot-before-validation in renderInputsFor)',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `  const snapshot = snapshotForValidation(settings)
  assertRendererSafeSettings(snapshot, policy)
  return deepFreeze(renderInputsSchema.parse({
    schemaVersion: editorRenderInputsSchemaVersion,
    policyVersion: policy.version,
    settings: snapshot,
  }))`,
      replace: `  assertRendererSafeSettings(settings, policy) // mutation 1: validation and the record read the caller's object separately
  return deepFreeze(renderInputsSchema.parse({
    schemaVersion: editorRenderInputsSchemaVersion,
    policyVersion: policy.version,
    settings,
  }))`,
    }],
    designated: configTest('a stateful settings impostor cannot make the record disagree with the validated values'),
    expectedReason: 'the record carries the first-read template',
  },
  {
    id: 2,
    mutation: 'Generate the Word document from the caller\'s record reference instead of the revalidated frozen record',
    file: 'packages/document-render/src/docx.ts',
    apply: () => [{
      find: `  const attempt = record.settings as EffectiveRenderSettings
  const blob = await Packer.toBlob(buildWordDocument(snapshot, attempt))`,
      replace: `  const attempt = ((inputs as { settings?: EffectiveRenderSettings }).settings ?? record.settings) as EffectiveRenderSettings // mutation 2: consume the caller's record reference
  const blob = await Packer.toBlob(buildWordDocument(snapshot, attempt))`,
    }],
    designated: packageTest('docx.test.ts', 'an impostor record cannot make the Word bytes disagree with the validated record'),
    expectedReason: 'the bytes are generated from the revalidated frozen record',
  },
  {
    id: 3,
    mutation: 'Accept any content without validation (remove the render-content boundary)',
    file: 'packages/document-render/src/content.ts',
    apply: () => [{
      find: `export function snapshotResumeContent(value: unknown): ResumeContent {
  const document = plainObject(value, 'the resume document')`,
      replace: `export function snapshotResumeContent(value: unknown): ResumeContent {
  if (value && typeof value === 'object') return value as ResumeContent // mutation 3: content validation removed
  const document = plainObject(value, 'the resume document')`,
    }],
    designated: packageTest('docx.test.ts', 'malformed content is rejected before any Word bytes are generated'),
    expectedReason: 'malformed content is rejected at the boundary with a render-content error',
  },
  {
    id: 4,
    mutation: 'Normalize invalid render inputs to the policy defaults instead of rejecting them',
    file: 'packages/document-render/src/validate.ts',
    apply: () => [{
      find: `  const snapshot = snapshotForValidation(value)
  const parsed = renderInputsSchema.parse(snapshot)`,
      replace: `  const snapshot = snapshotForValidation(value)
  const parsed = renderInputsSchema.safeParse(snapshot).success
    ? renderInputsSchema.parse(snapshot)
    : renderInputsSchema.parse({ schemaVersion: 1, policyVersion: policy.version, settings: policy.newDraftDefaults }) // mutation 4: invalid input silently normalized`,
    }],
    designated: packageTest('validate.test.ts', 'invalid untrusted input never yields a record'),
    expectedReason: 'must never produce a record',
  },
  {
    id: 5,
    mutation: 'Render the PDF sections from the hardcoded registry order instead of the record\'s section order',
    file: 'packages/document-render/src/pdf-document.ts',
    apply: () => [
      {
        find: `import type { EffectiveRenderSettings } from '@resume-studio/config/editor-policy'`,
        replace: `import { editorSectionIds, type EffectiveRenderSettings } from '@resume-studio/config/editor-policy'`,
      },
      {
        find: `      settings.sectionOrder.filter((section) => hasContent(resume, section)).map((section) =>`,
        replace: `      ;([...editorSectionIds] as typeof settings.sectionOrder).filter((section) => hasContent(resume, section)).map((section) => // mutation 5`,
      },
    ],
    designated: packageTest('parity.test.ts', 'PDF/DOCX parity matrix'),
    expectedReason: 'the PDF heading order matches the record\'s section order',
  },
  {
    id: 6,
    mutation: 'Introduce a second Word geometry source with divergent rounding (bypass the contract conversions)',
    file: 'packages/document-render/src/docx.ts',
    apply: () => [{
      find: `  const margin = rendererUnitConversions.marginTwips(settings.margins)`,
      replace: `  const margin = Math.floor(settings.margins * 20) // mutation 6: a second geometry source with divergent rounding`,
    }],
    designated: packageTest('docx.test.ts', 'the Word bytes carry the validated record values, not the caller\'s mutable object'),
    expectedReason: 'the emitted margins are the record\'s validated conversion',
  },
  {
    id: 7,
    mutation: 'Render the PDF from the caller\'s content reference instead of the validated snapshot',
    file: 'packages/document-render/src/render.ts',
    apply: () => [{
      find: `  const element = createElement(ResumePDF, { resume: snapshot, settings: attempt }) as ReactElement<DocumentProps>
  const blob = await pdf(element).toBlob()
  return { blob, inputs: record }
}

/**
 * Generate the resume PDF from renderer-safe effective settings.`,
      replace: `  const element = createElement(ResumePDF, { resume: content as never, settings: attempt }) as ReactElement<DocumentProps> // mutation 7: render the caller's reference
  const blob = await pdf(element).toBlob()
  return { blob, inputs: record }
}

/**
 * Generate the resume PDF from renderer-safe effective settings.`,
    }],
    designated: packageTest('render.test.ts', 'the PDF bytes carry the validated content snapshot, not the caller\'s document'),
    expectedReason: 'the PDF text carries the validated content snapshot',
  },
  {
    id: 8,
    mutation: 'Trust a passed render-input record without revalidating it (remove the PDF record revalidation)',
    file: 'packages/document-render/src/render.ts',
    apply: () => [{
      find: `export async function renderPdfFromInputs(inputs: unknown, content: unknown, policy: EditorPolicy = activeEditorPolicy): Promise<PdfRenderResult> {
  const record = validateRenderInputs(inputs, policy)`,
      replace: `export async function renderPdfFromInputs(inputs: unknown, content: unknown, policy: EditorPolicy = activeEditorPolicy): Promise<PdfRenderResult> {
  const record = inputs as RenderInputs // mutation 8: record revalidation removed`,
    }],
    designated: packageTest('render.test.ts', 'an impostor record cannot make the PDF bytes disagree with the validated record'),
    expectedReason: 'the revalidated record carries the first-read margins',
  },
]

// ---- self-checks ------------------------------------------------------------
for (const control of controls) {
  if (control.designated.name?.includes(control.expectedReason)) {
    console.error(`Control ${control.id} expected reason is a substring of its designated test title — refusing to run a title-matching control.`)
    process.exit(1)
  }
}

// ---- baseline and the shared control worktree -------------------------------
if (gitStatus() !== '') {
  console.error('Refusing to run mutation controls on a dirty working tree (restore reliability).')
  process.exit(1)
}
function worktreeStatus(dir) {
  return execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })
}
function restoreWorktreeFile(dir, file) {
  execFileSync('git', ['checkout', '--', file], { cwd: dir, encoding: 'utf8' })
}

const worktree = createWorktree()
let exitCode = 0
try {
  let baselineOk = true
  for (const baseline of [
    { label: 'document-render suite', ...packageTest('*.test.ts', '.*') },
    { label: 'config editor-policy suite', ...configTest('.*') },
  ]) {
    const result = run(baseline.command, join(worktree, baseline.cwdRelative), baseline.env)
    if (result.status !== 0) {
      console.error(`BASELINE FAILED: ${baseline.label}\n${result.stdout.slice(-4000)}\n${result.stderr.slice(-2000)}`)
      baselineOk = false
      break
    }
    console.log(`baseline PASS: ${baseline.label}`)
  }
  if (!baselineOk) {
    exitCode = 1
  } else {
    const outcomes = []
    for (const control of controls) {
      let status = 'UNEXPECTED'
      let detail = ''
      try {
        if (worktreeStatus(worktree) !== '') {
          throw new Error('the control worktree is not pristine before the mutation')
        }
        applyMutation(worktree, control.file, control.apply())
        const designated = control.designated
        const result = run(designated.command, join(worktree, designated.cwdRelative), designated.env)
        const output = `${result.stdout}\n${result.stderr}`
        if (result.status === 0) {
          status = 'FAIL'
          detail = 'the designated regression test still passed under the mutation (insufficient coverage)'
        } else {
          const verdict = controlPasses({ output, designatedName: designated.name, expectedReason: control.expectedReason })
          status = verdict.pass ? 'PASS' : 'FAIL'
          detail = verdict.detail
        }
      } catch (error) {
        status = 'FAIL'
        detail = `mutation harness error: ${error instanceof Error ? error.message : String(error)}`
      } finally {
        restoreWorktreeFile(worktree, control.file)
        if (worktreeStatus(worktree) !== '') {
          status = 'FAIL'
          detail = `worktree restoration verification failed:\n${worktreeStatus(worktree)}`
        }
      }
      outcomes.push({ id: control.id, status, detail })
      console.log(`${status === 'PASS' ? 'PASS ' : 'FAIL '} control ${control.id}: ${control.mutation} — ${detail}`)
    }
    const failed = outcomes.filter((outcome) => outcome.status !== 'PASS')
    console.log(`\n${outcomes.filter((o) => o.status === 'PASS').length}/${controls.length} mutation controls passed`)
    if (failed.length > 0) exitCode = 1
  }
} finally {
  removeWorktree(worktree)
  const list = worktreeList()
  const listLines = list.split('\n').filter(Boolean)
  const mainWorktreePath = repo.replace(/\/+$/, '')
  const onlyMainWorktreeRemains = listLines.length === 1 && listLines[0].split(/\s+/)[0] === mainWorktreePath
  if (!onlyMainWorktreeRemains) {
    console.error(`worktree cleanup verification failed:\n${list}`)
    exitCode = 1
  }
}
process.exit(exitCode)
