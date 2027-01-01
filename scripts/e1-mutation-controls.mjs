// RS-009 E1 remediation — discriminating mutation controls.
//
// Executes the ten mandatory mutation controls from the independent review of
// PR #260. Each control:
//   1. starts from a passing baseline (the full targeted suites below),
//   2. applies exactly one textual mutation to the committed implementation,
//   3. runs the designated regression test and requires it to FAIL for the
//      expected reason,
//   4. restores the original file with git and verifies the tree is clean.
//
// Compilation failures and unrelated failures are not counted as behavioral
// evidence: every control names the designated test and the expected failure
// reason, and the harness reports the actual failing reason it observed.
//
// Usage (from the repository root, with a clean working tree):
//   BROWSER_BIN=/path/to/chrome node scripts/e1-mutation-controls.mjs
// BROWSER_BIN is only required for control 6, whose designated regression is
// the real-Chromium normal-entry test; the hosted CI environment provides its
// standard browser. Controls never touch the commercial track's
// scripts/mutation-controls.mjs or scripts/verify-browser.mjs.
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const repo = new URL('..', import.meta.url).pathname
const prototypeDir = `${repo}apps/web/prototype`
const configDir = `${repo}packages/config`
const browserBin = process.env.BROWSER_BIN

const nodeFlags = ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']

function run(command, cwd, env = {}) {
  return spawnSync(command.args[0], command.args.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function gitStatus() {
  return execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' })
}

function applyMutation(file, replacements) {
  let content = readFileSync(file, 'utf8')
  for (const { find, replace } of replacements) {
    if (!content.includes(find)) {
      throw new Error(`mutation anchor not found in ${file}: ${JSON.stringify(find.slice(0, 80))}`)
    }
    content = content.replace(find, replace)
  }
  writeFileSync(file, content)
}

function restore(file) {
  execFileSync('git', ['checkout', '--', file], { cwd: repo })
}

const protoTest = (testFile, namePattern, env = {}) => ({
  command: { args: ['node', ...nodeFlags, '--test', '--test-name-pattern', namePattern, `tests/${testFile}`] },
  cwd: prototypeDir,
  env,
})
const configTest = (namePattern) => ({
  command: { args: ['node', ...nodeFlags, '--test', '--test-name-pattern', namePattern, 'tests/editor-policy.test.ts'] },
  cwd: configDir,
  env: {},
})

const controls = [
  {
    id: 1,
    mutation: 'Empty/disconnect the Design catalog from its policy source',
    file: 'apps/web/prototype/src/Editor.tsx',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/Editor.tsx`, [{
      find: '  const controls = designControlsFor(activeEditorPolicy)',
      replace: '  const controls = { templates: [], fonts: [], paperSizes: [], fontSize: { min: 8.5, max: 15, step: 0.5, default: 11 }, margins: { min: 24, max: 72, step: 1, default: 47 }, spacing: { min: 0.75, max: 1.45, step: 0.05, default: 1 } } as ReturnType<typeof designControlsFor> // mutation 1',
    }]),
    designated: protoTest('editor.test.ts', 'the design panel renders its catalog and bounds'),
    expectedReason: 'the Classic template renders from the policy catalog',
  },
  {
    id: 2,
    mutation: 'Bypass effective-settings recovery during history restoration',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/history.ts`, [{
      find: '  const resume: Resume = content\n    ? { ...content, metadata: savedRenderSettings((record.resume as Resume).metadata) }\n    : sampleResume()',
      replace: '  const resume: Resume = content\n    ? { ...content, metadata: null } // mutation 2: bypass saved-preference recovery\n    : sampleResume()',
    }]),
    designated: protoTest('history.test.ts', 'valid content with invalid layout preferences preserves the preferences verbatim'),
    expectedReason: 'saved preferences are preserved exactly, not rewritten',
  },
  {
    id: 3,
    mutation: 'Reintroduce destructive draft replacement on malformed metadata',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/history.ts`, [{
      find: "  if (!resume.basics || typeof resume.title !== 'string' || typeof resume.id !== 'string') return false",
      replace: "  if (!resume.basics || !resume.metadata || typeof resume.title !== 'string' || typeof resume.id !== 'string') return false // mutation 3",
    }]),
    designated: protoTest('history.test.ts', 'the destructive-restoration scenario from the independent review is corrected'),
    expectedReason: 'an intact draft with null saved metadata must not fall back to the sample',
  },
  {
    id: 4,
    mutation: 'Silently persist fallback settings over original candidate choices',
    file: 'apps/web/prototype/src/history.ts',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/history.ts`, [
      {
        find: "import { createId, emptyResume, sampleResume, type Resume, type ResumeContent } from './document.ts'",
        replace: "import { createId, defaultSettings, emptyResume, sampleResume, type Resume, type ResumeContent } from './document.ts'",
      },
      {
        find: '  return { resume: history.resume, versions: history.versions, generation: history.generation }',
        replace: '  return { resume: { ...history.resume, metadata: defaultSettings }, versions: history.versions, generation: history.generation } // mutation 4',
      },
    ]),
    designated: protoTest('history.test.ts', 'repeated reopening never mutates stored data'),
    expectedReason: 'never mutates stored data',
  },
  {
    id: 5,
    mutation: 'Disable adaptive fitting',
    file: 'apps/web/prototype/src/render-pipeline.ts',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/render-pipeline.ts`, [{
      find: '  const scales = onePage ? policy.onePageFit.scaleLadder : [1]',
      replace: '  const scales = [1] // mutation 5: adaptive fitting disabled',
    }]),
    designated: protoTest('render.test.ts', 'adaptive fitting selects a condensed rung'),
    expectedReason: 'the fitted document fits on one page',
  },
  {
    id: 6,
    mutation: 'Generate PDF bytes from raw settings while recording normalized inputs',
    file: 'apps/web/prototype/src/pdf.tsx',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/pdf.tsx`, [
      {
        find: "import {\n  activeEditorPolicy, resolveEffectiveRenderSettings,\n  type EffectiveRenderSettings, type RenderInputs,\n} from '@resume-studio/config/editor-policy'",
        replace: "import {\n  activeEditorPolicy, renderInputsFor, resolveEffectiveRenderSettings,\n  type EffectiveRenderSettings, type RenderInputs,\n} from '@resume-studio/config/editor-policy'",
      },
      {
      find: `  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const { output, settings, fitScale, inputs } = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage,
    isCurrent,
    generate: async (attemptSettings) => {
      // Retain the source bytes for download while PDF.js transfers its own buffer.
      const blob = await pdf(<ResumePDF resume={resume} settings={attemptSettings} />).toBlob()
      const document = await getDocument({ data: await blob.arrayBuffer() }).promise
      if (!isCurrent()) {
        await document.loadingTask.destroy()
        throw new Error('Preview superseded')
      }
      return { pages: document.numPages, blob, pdf: document }
    },
  })
  return { resume, settings, blob: output.blob, pdf: output.pdf, fitScale, inputs }`,
      replace: `  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  // mutation 6: generate bytes from the raw saved preferences while recording
  // the resolved inputs — the reviewed P1-2 defect. The null-tolerant fallback
  // mirrors what the pre-remediation renderer accepted.
  const blob = await pdf(<ResumePDF resume={resume} settings={(resume.metadata ?? {}) as never} />).toBlob()
  const document = await getDocument({ data: await blob.arrayBuffer() }).promise
  return { resume, settings: base, blob, pdf: document, fitScale: 1, inputs: renderInputsFor(base, activeEditorPolicy) }`,
      },
    ]),
    designated: protoTest('browser.test.ts', '.*', browserBin ? { BROWSER_BIN: browserBin } : {}),
    expectedReason: 'must appear exactly once as a rendered section heading',
    requiresBrowser: true,
  },
  {
    id: 7,
    mutation: 'Remove effective section-order validation',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => applyMutation(`${repo}packages/config/src/editor-policy.ts`, [{
      find: `function recoveredOrder(value: unknown, policy: EditorPolicy): { value: EditorSectionId[]; adjustment?: RenderSettingsAdjustment } {
  const isValid = Array.isArray(value) && value.every((id) => typeof id === 'string') && isPermutation(value as string[], policy.sections.ids)
  if (isValid) return { value: [...(value as EditorSectionId[])] }`,
      replace: `function recoveredOrder(value: unknown, policy: EditorPolicy): { value: EditorSectionId[]; adjustment?: RenderSettingsAdjustment } {
  // mutation 7: accept any string array as an effective section order.
  if (Array.isArray(value) && value.every((id) => typeof id === 'string')) return { value: [...(value as EditorSectionId[])] }`,
    }]),
    designated: configTest('resolution resets unregistered identifiers and invalid section orders'),
    expectedReason: 'complete, unique permutation',
  },
  {
    id: 8,
    mutation: 'Remove renderer-safe geometry validation',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => applyMutation(`${repo}packages/config/src/editor-policy.ts`, [{
      find: `  for (const paperSize of policy.catalog.paperSizes) {
    const dimensions = editorPaperDimensions[paperSize]
    const usableWidth = dimensions.width - 2 * policy.typography.margins.max
    const usableHeight = dimensions.height - 2 * policy.typography.margins.max
    if (usableWidth <= 0 || usableHeight <= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['typography', 'margins', 'max'],
        message: \`Margin maximum \${policy.typography.margins.max}pt leaves a non-positive usable area on \${paperSize} (\${usableWidth}pt x \${usableHeight}pt); every registered paper size must keep positive usable dimensions\`,
      })
    }
  }`,
      replace: '  // mutation 8: cross-field geometry validation removed.',
    }]),
    designated: configTest('policy geometry validation keeps positive usable dimensions'),
    expectedReason: 'a 460pt margin maximum must be rejected',
  },
  {
    id: 9,
    mutation: 'Remove the fit-attempt bound',
    file: 'packages/config/src/editor-policy.ts',
    apply: () => applyMutation(`${repo}packages/config/src/editor-policy.ts`, [{
      find: 'const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).max(maxFitScaleRungs).superRefine((ladder, ctx) => {',
      replace: 'const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).superRefine((ladder, ctx) => { // mutation 9',
    }]),
    designated: configTest('adaptive-fit work is bounded'),
    expectedReason: 'a 2,000-rung fit ladder must be rejected',
  },
  {
    id: 10,
    mutation: 'Ignore the configured new-draft section order',
    file: 'apps/web/prototype/src/document.ts',
    apply: () => applyMutation(`${repo}apps/web/prototype/src/document.ts`, [{
      find: '    sectionOrder: [...policy.newDraftDefaults.sectionOrder],\n  }\n}\nexport const defaultSettings: RenderSettings = defaultSettingsFor(activeEditorPolicy)',
      replace: '    sectionOrder: [...policy.sections.defaultOrder], // mutation 10\n  }\n}\nexport const defaultSettings: RenderSettings = defaultSettingsFor(activeEditorPolicy)',
    }]),
    designated: protoTest('editor.test.ts', 'a schema-valid change to newDraftDefaults.sectionOrder reaches'),
    expectedReason: 'defaultSettingsFor consumes the configured new-draft section order',
  },
]

// ---- baseline ----
if (gitStatus() !== '') {
  console.error('Refusing to run mutation controls on a dirty working tree (restore reliability).')
  process.exit(1)
}

const baselines = [
  { label: 'prototype suite', ...protoTest('*.test.ts', '.*') },
  { label: 'config editor-policy suite', ...configTest('.*') },
]
for (const baseline of baselines) {
  const result = run(baseline.command, baseline.cwd, baseline.env)
  if (result.status !== 0) {
    console.error(`BASELINE FAILED: ${baseline.label}\n${result.stdout}\n${result.stderr}`)
    process.exit(1)
  }
  console.log(`baseline PASS: ${baseline.label}`)
}

// ---- controls ----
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
    control.apply()
    const result = run(control.designated.command, control.designated.cwd, control.designated.env)
    const output = `${result.stdout}\n${result.stderr}`
    if (result.status !== 0 && output.includes(control.expectedReason)) {
      status = 'PASS'
      detail = `designated test failed for the expected reason: "${control.expectedReason}"`
    } else if (result.status === 0) {
      status = 'FAIL'
      detail = 'the designated regression test still passed under the mutation (insufficient coverage)'
    } else {
      status = 'FAIL'
      const failingReason = output.split('\n').filter((line) => /AssertionError|Error:/.test(line)).slice(0, 2).join(' | ')
      detail = `the mutation failed the suite for a different reason: ${failingReason}`
    }
  } catch (error) {
    status = 'FAIL'
    detail = `mutation harness error: ${error instanceof Error ? error.message : String(error)}`
  } finally {
    restore(control.file)
    if (gitStatus() !== '') {
      outcomes.push({ id: control.id, status: 'FAIL', detail: 'restore left a dirty tree' })
      console.log(`FAIL  control ${control.id}: restore verification failed`)
      continue
    }
  }
  outcomes.push({ id: control.id, status, detail })
  console.log(`${status === 'PASS' ? 'PASS ' : 'FAIL '} control ${control.id}: ${control.mutation} — ${detail}`)
}

const failed = outcomes.filter((outcome) => outcome.status !== 'PASS')
console.log(`\n${outcomes.filter((o) => o.status === 'PASS').length}/${controls.length} mutation controls passed`)
process.exit(failed.length === 0 ? 0 : 1)
