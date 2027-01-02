// RS-009 E1 remediation — discriminating mutation controls.
//
// Executes the mutation controls mandated by the independent reviews of
// PR #260: the ten original control objectives from the first review plus
// eleven controls covering the second review's findings.
//
// Harness guarantees (second-review repair):
//   1. A passing unmodified baseline runs first (prototype + config suites).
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
//   BROWSER_BIN=/path/to/chrome node scripts/e1-mutation-controls.mjs
// BROWSER_BIN is required for the three browser-designated controls
// (6, 13, 20); the hosted CI environment provides its standard browser.
// Controls never touch the commercial track's scripts/mutation-controls.mjs
// or scripts/verify-browser.mjs.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const repo = new URL('..', import.meta.url).pathname
const prototypeDir = 'apps/web/prototype'
const configDir = 'packages/config'
const browserBin = process.env.BROWSER_BIN
const nodeFlags = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']
const moduleErrorPattern = /Error \[ERR_MODULE_NOT_FOUND\]|SyntaxError \[|ERR_INVALID_TYPESCRIPT_SYNTAX|ERR_UNKNOWN_MODULE_FORMAT|ERR_MODULE_NOT_FOUND/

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
  const dir = mkdtempSync(join(tmpdir(), 'reziai-mutation-'))
  execFileSync('git', ['worktree', 'add', '--detach', dir, 'HEAD'], { cwd: repo, encoding: 'utf8' })
  // The worktree installs its own dependencies from the local pnpm store
  // (frozen lockfile, hardlinks from the warm store — a full install in
  // roughly ten seconds), so the mutated sources AND their dependency tree
  // are fully isolated and disposable.
  const install = spawnSync('corepack', ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline'], { cwd: dir, encoding: 'utf8' })
  if (install.status !== 0) {
    removeWorktree(dir)
    throw new Error(`worktree dependency installation failed:\n${install.stdout}\n${install.stderr}`)
  }
  return dir
}

function removeWorktree(dir) {
  try {
    execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: repo, encoding: 'utf8', stdio: 'ignore' })
  } catch {
    rmSync(dir, { recursive: true, force: true })
    try { execFileSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8', stdio: 'ignore' }) } catch { /* none */ }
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
  // Failures are collected at EVERY TAP nesting depth: top-level test failures
  // and nested subtest failures (the browser suite reports scenario failures
  // as indented subtests whose diagnostics carry the assertion messages).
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
  // Compilation or module-load failures are never behavioral evidence.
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
const protoTest = (testFile, namePattern, env = {}) => ({
  name: namePattern,
  cwdRelative: prototypeDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', '--test-name-pattern', namePattern, `tests/${testFile}`] },
  env,
})
const configTest = (namePattern) => ({
  name: namePattern,
  cwdRelative: configDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', '--test-name-pattern', namePattern, 'tests/editor-policy.test.ts'] },
  env: {},
})
// RS-009 E5: the adaptive-fit pipeline and its suite moved into the shared
// document/render package; the controls that guard pipeline invariants run
// their designated tests there (same invariants, same assertions, new home).
const packageDir = 'packages/document-render'
const packageTest = (testFile, namePattern) => ({
  name: namePattern,
  cwdRelative: packageDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', '--test-name-pattern', namePattern, `tests/${testFile}`] },
  env: {},
})
const browserTest = () => ({
  cwdRelative: prototypeDir,
  command: { args: ['node', ...nodeFlags, '--test', '--test-reporter=tap', 'tests/browser.test.ts'] },
  env: browserBin ? { BROWSER_BIN: browserBin } : {},
})

// ---- the controls -----------------------------------------------------------
// Each entry names: the single mutated file, the exact one-invariant mutation,
// the designated behavioral test, and the expected assertion diagnostic.
const controls = [
  {
    id: 1,
    mutation: 'Disconnect the Design catalog from its policy source',
    file: 'apps/web/prototype/src/Editor.tsx',
    apply: () => [{
      find: '  const controls = designControlsFor(activeEditorPolicy)',
      replace: '  const controls = { templates: [], fonts: [], paperSizes: [], fontSize: { min: 8.5, max: 15, step: 0.5, default: 11 }, margins: { min: 24, max: 72, step: 1, default: 47 }, spacing: { min: 0.75, max: 1.45, step: 0.05, default: 1 } } as ReturnType<typeof designControlsFor> // mutation 1',
    }],
    designated: protoTest('editor.test.ts', 'the design panel renders its catalog and bounds'),
    expectedReason: 'the Classic template renders from the policy catalog',
  },
  {
    id: 2,
    mutation: 'Bypass verbatim saved-preference recovery during history restoration',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `  const metadata = source && typeof source === 'object' && !Array.isArray(source)
    ? (source as { metadata?: unknown }).metadata
    : undefined`,
      replace: `  const metadata = null as unknown // mutation 2: saved preferences are not preserved verbatim`,
    }],
    designated: protoTest('history.test.ts', 'valid content with invalid layout preferences preserves the preferences verbatim'),
    expectedReason: 'saved preferences are preserved exactly, not rewritten',
  },
  {
    id: 3,
    mutation: 'Reintroduce destructive draft replacement on a malformed field',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `  const losses: string[] = []
  const content: ResumeContent = {`,
      replace: `  const losses: string[] = []
  if (typeof source.summary !== 'string') return { content: null, losses } // mutation 3: one malformed field discards the whole draft
  const content: ResumeContent = {`,
    }],
    designated: protoTest('history.test.ts', 'damaged current content recovers field by field: a malformed field never discards unrelated valid sections'),
    expectedReason: 'valid basics survive a malformed summary',
  },
  {
    id: 4,
    mutation: 'Silently persist fallback default settings over original candidate choices',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [
      {
        find: `import { createId, emptyResume, sampleResume, withSavedPreference, type Resume, type ResumeContent, type Entry, type Bullet } from './document.ts'`,
        replace: `import { createId, defaultSettings, emptyResume, sampleResume, withSavedPreference, type Resume, type ResumeContent, type Entry, type Bullet } from './document.ts'`,
      },
      {
        find: `  return { resume: history.resume, versions: history.versions, generation: history.generation }`,
        replace: `  return { resume: { ...history.resume, metadata: defaultSettings }, versions: history.versions, generation: history.generation } // mutation 4`,
      },
    ],
    designated: protoTest('history.test.ts', 'explicit candidate edits update saved preferences while automatic fallbacks never write'),
    expectedReason: 'autosave persists the explicit choice, never substituted defaults',
  },
  {
    id: 5,
    mutation: 'Disable adaptive fitting',
    file: 'packages/document-render/src/pipeline.ts',
    apply: () => [{
      find: `  const scales = (onePage ? policy.onePageFit.scaleLadder : [1] as const).slice(0, maxFitScaleRungs)`,
      replace: `  const scales = [1] as const // mutation 5: adaptive fitting disabled`,
    }],
    designated: packageTest('pipeline.test.ts', 'adaptive fitting selects a condensed rung'),
    expectedReason: 'the fitted document fits on one page',
  },
  {
    id: 6,
    mutation: 'Generate PDF bytes from raw saved settings while recording the authoritative inputs (fit loop and disposal intact)',
    file: 'apps/web/prototype/src/pdf.tsx',
    apply: () => [{
      find: `      const { blob } = await renderPdf(resume, attemptSettings, activeEditorPolicy)`,
      replace: `      const { blob } = await renderPdf(resume, (resume.metadata ?? {}) as never, activeEditorPolicy) // mutation 6`,
    }],
    designated: { ...browserTest(), name: 'P1-2: the app preview renders the recovered complete order through its normal entry' },
    expectedReason: 'must appear exactly once as a rendered section heading',
    requiresBrowser: true,
  },
  {
    id: 7,
    mutation: 'Remove effective section-order validation (resolution and schema, the one invariant both implement)',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [
      {
        find: `  const isValid = Array.isArray(value) && value.every((id) => typeof id === 'string') && isPermutation(value as string[], policy.sections.ids)
  if (isValid) return { value: [...(value as EditorSectionId[])] }`,
        replace: `  if (Array.isArray(value) && value.every((id) => typeof id === 'string')) return { value: [...(value as EditorSectionId[])] } // mutation 7: any string array is accepted`,
      },
      {
        find: `  sectionOrder: z.array(z.enum(editorSectionIds)).refine((order) => isPermutation(order, editorSectionIds),
    'Effective section order must be a complete, unique permutation of the registered V1.0 sections'),
}).superRefine((settings, ctx) => {`,
        replace: `  sectionOrder: z.array(z.enum(editorSectionIds)), // mutation 7: no permutation requirement
}).superRefine((settings, ctx) => {`,
      },
      {
        find: `  if (!isPermutation(settings.sectionOrder, policy.sections.ids)) {
    violations.push('sectionOrder is not a complete, unique permutation of the policy section registry')
  }`,
        replace: `  if (false && !isPermutation(settings.sectionOrder, policy.sections.ids)) { // mutation 7: runtime permutation assert removed
    violations.push('sectionOrder is not a complete, unique permutation of the policy section registry')
  }`,
      },
    ],
    designated: configTest('resolution resets unregistered identifiers and invalid section orders'),
    expectedReason: 'mutation target: a duplicated order is not a permutation and resets to the complete unique default',
  },
  {
    id: 8,
    mutation: 'Remove renderer-unit (twips) geometry validation from the policy boundary',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `    if (usableWidth <= 0 || usableHeight <= 0 || usableWidthTwips <= 0 || usableHeightTwips <= 0) {`,
      replace: `    if (usableWidth <= 0 || usableHeight <= 0) { // mutation 8: twips geometry removed`,
    }],
    designated: configTest('policy geometry validation keeps positive usable dimensions'),
    expectedReason: 'a 305.99pt margin maximum must be rejected (zero usable twips width after conversion)',
  },
  {
    id: 9,
    mutation: 'Remove the fit-attempt bound from the policy schema',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).max(maxFitScaleRungs).superRefine((ladder, ctx) => {`,
      replace: `const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).superRefine((ladder, ctx) => { // mutation 9`,
    }],
    designated: configTest('adaptive-fit work is bounded'),
    expectedReason: 'a 2,000-rung fit ladder must be rejected as excessive fitting work',
  },
  {
    id: 10,
    mutation: 'Ignore the configured new-draft section order',
    file: 'apps/web/prototype/src/document.ts',
    apply: () => [{
      find: `    sectionOrder: [...policy.newDraftDefaults.sectionOrder],
  }
}
export const defaultSettings: RenderSettings = defaultSettingsFor(activeEditorPolicy)`,
      replace: `    sectionOrder: [...policy.sections.defaultOrder], // mutation 10
  }
}
export const defaultSettings: RenderSettings = defaultSettingsFor(activeEditorPolicy)`,
    }],
    designated: protoTest('editor.test.ts', 'a schema-valid change to newDraftDefaults.sectionOrder reaches'),
    expectedReason: 'defaultSettingsFor consumes the configured new-draft section order',
  },
  // ---- second-remediation controls -----------------------------------------
  {
    id: 11,
    mutation: 'Treat a storage read failure as confirmed absence',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `    // A missing key (null) is the ONLY confirmed absence; a key holding any
    // bytes — including the literal text "null" — is present data and is
    // classified (unusable shapes become unrecoverable, never absent).
    raw = storage.getItem(key)
  } catch {
    return { read: { status: 'unreadable' }, tombstones: emptyTombstones(), fenced: false }
  }`,
      replace: `    raw = storage.getItem(key)
  } catch {
    return { read: { status: 'absent' }, tombstones: emptyTombstones(), fenced: false } // mutation 11: read failure treated as absence
  }`,
    }],
    designated: protoTest('storage.test.ts', 'a storage-access failure is unreadable and blocks persistence'),
    expectedReason: 'a failed read fails closed',
  },
  {
    id: 12,
    mutation: 'Initialize the sample workspace over unrecoverable existing data',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `    return { resume: emptyResume(), undo: [], redo: [], versions: [], persistence: { mode: 'blocked', reason: 'unrecoverable' } }`,
      replace: `    return { resume: sampleResume(), undo: [], redo: [], versions: [], persistence: { mode: 'blocked', reason: 'unrecoverable' } } // mutation 12`,
    }],
    designated: protoTest('storage.test.ts', 'invalid JSON, non-objects and unrecognized shapes are unrecoverable, never absent'),
    expectedReason: 'the workspace is empty, never the sample',
  },
  {
    id: 13,
    mutation: 'Disable the stale-generation deletion fence (read and write paths)',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `export function isDeadWorkspace(generation: string | undefined, contentId: string | undefined, tombstones: Tombstones): boolean {
  return tombstones.deletions.some((deletion) => {`,
      replace: `export function isDeadWorkspace(generation: string | undefined, contentId: string | undefined, tombstones: Tombstones): boolean {
  return false && tombstones.deletions.some((deletion) => { // mutation 13: deletion fencing disabled`,
    }],
    designated: { ...browserTest(), name: 'P1-2: a stale pre-deletion autosave cannot resurrect deleted content' },
    expectedReason: 'the deleted draft is not resurrected by the stale write',
    requiresBrowser: true,
  },
  {
    id: 14,
    mutation: 'Skip disposal of rejected render attempts',
    file: 'packages/document-render/src/pipeline.ts',
    apply: () => [{
      find: `    await dispose?.(output)`,
      replace: `    await Promise.resolve() // mutation 14: rejected attempts are never released`,
    }],
    designated: packageTest('pipeline.test.ts', 'full ladder exhaustion releases all rejected attempts and returns the final rung'),
    expectedReason: 'every rejected rung of the exhausted ladder was released exactly once',
  },
  {
    id: 15,
    mutation: 'Remove renderer-unit geometry validation from standalone evidence',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `      if (usableWidthTwips <= 0 || usableHeightTwips <= 0) {`,
      replace: `      if (false) { // mutation 15: renderer-unit (twips) geometry validation removed`,
    }],
    designated: configTest('standalone render-input evidence enforces renderer-safe geometry and numerics without a policy'),
    expectedReason: 'standalone evidence must reject zero-usable-twips Letter geometry',
  },
  {
    id: 16,
    mutation: 'Remove the safe numeric measure bounds',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `export function isSafeRendererMeasure(value: number): boolean {
  if (!Number.isFinite(value)) return false`,
      replace: `export function isSafeRendererMeasure(value: number): boolean {
  return true // mutation 16: safe numeric bounds removed
  if (!Number.isFinite(value)) return false`,
    }],
    designated: configTest('renderer-numeric safety: overflowing typography is rejected at the schema'),
    expectedReason: 'a font size whose converted measure is not a safe integer must be rejected by the settings schema',
  },
  {
    id: 17,
    mutation: 'Allow mutation of resolved effective settings (drop the runtime freeze)',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => [{
      find: `  return { settings: deepFreeze(validated), adjustments }`,
      replace: `  return { settings: validated, adjustments } // mutation 17: resolved settings stay mutable`,
    }],
    designated: configTest('validated policies and resolved settings are runtime-immutable'),
    expectedReason: 'mutation target: resolved effective settings are deep-frozen at the resolution boundary',
  },
  {
    id: 18,
    mutation: 'Bypass the execution-time fit-attempt bound',
    file: 'packages/document-render/src/pipeline.ts',
    apply: () => [{
      find: `  const scales = (onePage ? policy.onePageFit.scaleLadder : [1] as const).slice(0, maxFitScaleRungs)`,
      replace: `  const scales = onePage ? policy.onePageFit.scaleLadder : ([1] as const) // mutation 18: execution bound removed`,
    }],
    designated: packageTest('pipeline.test.ts', 'the fit ladder is capped at the execution boundary regardless of the supplied policy'),
    expectedReason: 'a 40-rung ladder must be capped at the execution boundary',
  },
  {
    id: 19,
    mutation: 'Normalize saved metadata to null during autosave',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `  return { resume: history.resume, versions: history.versions, generation: history.generation }`,
      replace: `  return { resume: { ...history.resume, metadata: typeof history.resume.metadata === 'object' && history.resume.metadata !== null ? history.resume.metadata : null }, versions: history.versions, generation: history.generation } // mutation 19`,
    }],
    designated: protoTest('history.test.ts', 'saved preferences of every original shape are preserved VERBATIM through restoration and autosave'),
    expectedReason: 'is preserved verbatim, never normalized to null',
  },
  {
    id: 20,
    mutation: 'Persist boundary no-op reorder actions again',
    file: 'apps/web/prototype/src/Editor.tsx',
    apply: () => [{
      find: `    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to
      || from < 0 || to < 0 || from >= order.length || to >= order.length) return current`,
      replace: `    if (from === to) return current // mutation 20: boundary no-ops fall through again`,
    }],
    designated: { ...browserTest(), name: 'P2-3: no-op design actions never persist recovered settings' },
    expectedReason: 'Alt+Up on the first section persists nothing despite no movement',
    requiresBrowser: true,
  },
  {
    id: 21,
    mutation: 'Share live references across history snapshots (drop the isolation copies)',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => [{
      find: `  const before = cloneResume(state.resume)
  const changed = change(state.resume)
  if (changed === state.resume) return state
  const resume = cloneResume(changed)`,
      replace: `  const before = state.resume // mutation 21: no snapshot isolation
  const changed = change(state.resume)
  if (changed === state.resume) return state
  const resume = changed`,
    }],
    designated: protoTest('history.test.ts', 'an in-place history callback cannot mutate named snapshots or undo entries'),
    expectedReason: 'mutation target: the named snapshot is isolated from in-place mutation',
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
// One disposable, dependency-installed worktree hosts the baseline and every
// control. The MAIN working tree is never mutated. Before and after every
// control the worktree is verified pristine (git status empty) so a mutation
// can never leak into the next control; the worktree is removed at the end
// and `git worktree list` is verified clean.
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
    { label: 'prototype suite', ...protoTest('*.test.ts', '.*') },
    { label: 'document-render suite', ...packageTest('*.test.ts', '.*') },
    { label: 'config editor-policy suite', ...configTest('.*') },
  ]) {
    if (baseline.label === 'prototype suite' && !browserBin) {
      console.log('baseline NOTE: prototype suite runs without BROWSER_BIN; the browser suite skips loudly (hosted CI runs it with its standard browser)')
    }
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
    // ---- controls ------------------------------------------------------------
    const outcomes = []
    for (const control of controls) {
      if (control.requiresBrowser && !browserBin) {
        outcomes.push({ id: control.id, status: 'SKIPPED', detail: 'BROWSER_BIN not provided' })
        console.log(`SKIP  control ${control.id}: ${control.mutation} (no BROWSER_BIN; run in an environment with a Chromium binary)`)
        continue
      }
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
