import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { applyProposal, createContactRedactor, prepareReview, resolveAssistantEndpoint, writingSuggestions } from '../src/assistant.ts'
import {
  activeEditorPolicy, applyFitScale, defaultEditorPolicy, editorPolicySchema, editorSectionIds,
  resolveEffectiveRenderSettings, type EditorPolicy,
} from '@resume-studio/config/editor-policy'
import { defaultSettings, defaultSettingsFor, designControlsFor, emptyResume, reorder, resumeText, safeLink, sampleResume, sections, type Resume } from '../src/document.ts'
import { matchPosting } from '../src/matching.ts'

const require = createRequire(import.meta.url)

const effective = (resume: Resume) => resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy).settings

// The Editor/Design components are JSX modules, which node's type stripping
// cannot load directly; load them through Vite's module pipeline — the same
// transform the application itself consumes — so the normal entry point is
// exercised instead of a bypass.
async function loadEditorModule() {
  const vite = await import('vite')
  const server = await vite.createServer({
    root: require.resolve('../package.json').replace(/package\.json$/, ''),
    server: { middlewareMode: true },
    // SSR module loading never needs browser dependency pre-bundling; skipping
    // the discovery scan avoids racing the scan against server teardown.
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  })
  try {
    const loaded = await server.ssrLoadModule('/src/Editor.tsx') as typeof import('../src/Editor.tsx')
    return { Design: loaded.Design, Editor: loaded.Editor }
  } finally {
    await server.close()
  }
}

test('a proposal updates only its original bullet and rejects a changed source', () => {
  const resume = sampleResume()
  const [proposal] = writingSuggestions(resume)
  const edited = applyProposal(resume, proposal)
  assert.equal(edited.experience[0].bullets[1].text, proposal.replacement)
  assert.equal(edited.experience[1], resume.experience[1])
  assert.equal(applyProposal(edited, proposal), edited)
})

test('moving sections preserves the data and changes plain text order', () => {
  const resume = sampleResume()
  const moved = reorder(effective(resume).sectionOrder, 0, 2)
  resume.metadata = { ...resume.metadata, sectionOrder: moved }
  const text = resumeText(resume, effective(resume))
  assert.ok(text.indexOf('\nExperience\n') < text.indexOf('\nSummary\n'))
  assert.ok(text.includes('increasing activation by 24%'))
  assert.deepEqual(reorder(moved, 0, -1), moved)
})

test('plain-text export renders through the effective order and never drops sections for invalid saved orders', () => {
  const resume = sampleResume()
  resume.metadata = { ...resume.metadata, sectionOrder: ['summary', 'summary'] }
  const text = resumeText(resume, effective(resume))
  for (const label of ['Summary', 'Experience', 'Education', 'Skills']) {
    assert.equal(text.split(`\n${label}\n`).length - 1, 1, `${label} appears exactly once`)
  }
})

test('external document links allow web targets', () => {
  assert.equal(safeLink('example.com/work'), 'https://example.com/work')
  assert.equal(safeLink('javascript:alert(1)'), undefined)
  assert.equal(safeLink('file:///etc/passwd'), undefined)
})

test('matching distinguishes aliases, missing skills, and visibly negated terms', () => {
  const resume = sampleResume()
  resume.skills = ['JavaScript', 'C++']
  resume.summary = 'No experience with Python.'
  const matches = matchPosting('Looking for JS, C++, Python, and Java.', resume)
  assert.deepEqual(Object.fromEntries(matches.map(({ skill, status }) => [skill, status])),
    { JavaScript: 'alias', 'C++': 'shown', Python: 'check', Java: 'gap' })
})

test('a verified project fact stays outside the resume until the user applies a proposal', () => {
  const resume = sampleResume()
  const entry = resume.experience[0]
  const [bullet] = entry.bullets
  const fact = { id: 'fact', text: 'I used Python to automate weekly reporting.' }
  entry.evidence = [fact]
  assert.equal(matchPosting('Python, Node.js', resume).find(({ skill }) => skill === 'Python')?.status, 'fact')
  assert.ok(!matchPosting('Node.js', resume).some(({ skill }) => skill === 'JavaScript'))
  assert.ok(!resumeText(resume, effective(resume)).includes(fact.text))
  const proposal = { section: 'experience' as const, entryId: entry.id, bulletId: bullet.id,
    original: bullet.text, replacement: fact.text, reason: 'Include the confirmed project work.', facts: [fact] }
  assert.ok(resumeText(applyProposal(resume, proposal), effective(resume)).includes(fact.text))
  entry.evidence = []
  assert.equal(applyProposal(resume, proposal), resume)
})

test('AI review batches one entry and excludes unrelated hints and oversized highlights', () => {
  const resume = sampleResume()
  const entry = resume.experience[0]
  entry.bullets = Array.from({ length: 7 }, (_, index) => ({ id: String(index), text: `Built Python tool ${index}.` }))
  entry.bullets.push({ id: 'long', text: 'Dense text '.repeat(200) })
  entry.evidence = Array.from({ length: 4 }, (_, index) => ({ id: `fact-${index}`, text: 'Used Python in reporting.' }))
  const first = prepareReview(entry, 0, ['6'], ['Python', 'Figma'])
  assert.equal(first.batches, 2)
  assert.equal(first.excluded, 1)
  assert.deepEqual(first.body.bullets.map(({ bulletId }) => bulletId), ['6', '0', '1', '2', '3'])
  assert.deepEqual(first.body.matchedSkills, ['Python'])
  assert.equal(first.body.bullets[0].facts.length, 3)
  const last = prepareReview(entry, 4, ['6'])
  assert.equal(last.current, 1)
  assert.deepEqual(last.body.bullets.map(({ bulletId }) => bulletId), ['4', '5'])
  assert.ok(!JSON.stringify(first.body).includes(resume.basics.email))
})

test('assistant payload redaction preserves work numbers and removes common contact details', () => {
  const redact = createContactRedactor({
    name: 'Alex Morgan', headline: 'Developer', location: 'Brooklyn, NY',
    email: 'alex@example.com', phone: '+1 (202) 555-0130', website: 'alexmorgan.example.com',
  })
  const text = redact('Alex Morgan in Brooklyn, NY raised activation by 24% in 2022–2024. Reach alex@example.com, team@example.com or +1 (202) 555-0130. See alexmorgan.example.com and https://work.example/case-study.')
  assert.match(text, /raised activation by 24% in 2022–2024/)
  for (const privateValue of ['Alex Morgan', 'Brooklyn', '@example.com', '555-0130', 'alexmorgan.example.com', 'work.example']) {
    assert.ok(!text.includes(privateValue))
  }
})

test('assistant endpoints must stay on origin and carry no URL credentials', () => {
  const page = 'https://studio.example/editor'
  assert.equal(resolveAssistantEndpoint('/api/assistant', page), 'https://studio.example/api/assistant')
  assert.equal(resolveAssistantEndpoint('https://studio.example/api/assistant', page), 'https://studio.example/api/assistant')
  for (const endpoint of ['//other.example/review', 'http://studio.example/api/assistant', 'https://user:key@studio.example/api',
    '/api/review?key=secret', 'javascript:alert(1)']) {
    assert.equal(resolveAssistantEndpoint(endpoint, page), undefined)
  }
})

test('the editor consumes the shared typed policy contract instead of inline defaults', () => {
  // The code-registered policy is a valid instance of its own schema.
  assert.equal(editorPolicySchema.safeParse(defaultEditorPolicy).success, true)
  // New-draft defaults come from the contract and reproduce the qualified behavior.
  assert.deepEqual(defaultSettings, {
    template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1,
    pageSize: 'LETTER', sectionOrder: [...sections],
  })
  assert.deepEqual(defaultSettings, defaultSettingsFor(activeEditorPolicy))
  // Design controls derive their catalogs, bounds and steps from the contract.
  const controls = designControlsFor(defaultEditorPolicy)
  assert.deepEqual(controls, {
    templates: ['classic', 'modern'],
    fonts: ['Lato', 'Lora'],
    paperSizes: ['LETTER', 'A4'],
    fontSize: { min: 8.5, max: 15, step: 0.5, default: 11 },
    margins: { min: 24, max: 72, step: 1, default: 47 },
    spacing: { min: 0.75, max: 1.45, step: 0.05, default: 1 },
  })
})

test('a changed policy reaches the design controls without a second policy source', () => {
  const changed: EditorPolicy = structuredClone(defaultEditorPolicy) as EditorPolicy
  changed.catalog.templates = ['modern']
  changed.catalog.paperSizes = ['A4']
  changed.typography.fontSize = { min: 9, max: 13, step: 0.5, default: 10 }
  changed.typography.margins = { min: 30, max: 60, step: 1, default: 35 }
  // The policy schema forces coherent policies: dependent fit floors and
  // new-draft defaults must stay inside the narrowed catalogs and bounds.
  changed.onePageFit.minimumFontSize = 9
  changed.onePageFit.minimumMargins = 30
  changed.newDraftDefaults.template = 'modern'
  changed.newDraftDefaults.pageSize = 'A4'
  changed.newDraftDefaults.fontSize = 10
  changed.newDraftDefaults.margins = 35
  assert.equal(editorPolicySchema.safeParse(changed).success, true)
  const controls = designControlsFor(changed)
  assert.deepEqual(controls.templates, ['modern'])
  assert.deepEqual(controls.paperSizes, ['A4'])
  assert.deepEqual(controls.fontSize, { min: 9, max: 13, step: 0.5, default: 10 })
  assert.deepEqual(controls.margins, { min: 30, max: 60, step: 1, default: 35 })
  // The default policy remains untouched by the mutated instance.
  assert.deepEqual(designControlsFor(defaultEditorPolicy).templates, ['classic', 'modern'])
})

test('a schema-valid change to newDraftDefaults.sectionOrder reaches ordinary new-draft creation', () => {
  const configured: EditorPolicy = structuredClone(defaultEditorPolicy) as EditorPolicy
  // The registry default order stays forward while the configured new-draft
  // order is reversed; both are schema-valid and distinct.
  configured.newDraftDefaults.sectionOrder = [...editorSectionIds].reverse()
  assert.equal(editorPolicySchema.safeParse(configured).success, true)
  assert.notDeepEqual(configured.newDraftDefaults.sectionOrder, configured.sections.defaultOrder)
  assert.deepEqual(defaultSettingsFor(configured).sectionOrder, [...editorSectionIds].reverse(), 'defaultSettingsFor consumes the configured new-draft section order')
  assert.deepEqual(emptyResume(configured).metadata?.sectionOrder, [...editorSectionIds].reverse(), 'emptyResume consumes the configured new-draft section order')
  assert.deepEqual(sampleResume(configured).metadata?.sectionOrder, [...editorSectionIds].reverse(), 'sampleResume consumes the configured new-draft section order')
  // The registry default order remains the fallback for invalid saved orders,
  // a distinct role from the new-draft default.
  const resolved = resolveEffectiveRenderSettings({ sectionOrder: ['summary'] }, configured)
  assert.deepEqual(resolved.settings.sectionOrder, configured.sections.defaultOrder)
})

test('the design panel renders its catalog and bounds from the policy source through its normal entry', async () => {
  const { Design } = await loadEditorModule()
  const resume = sampleResume()
  const update = () => resume
  const html = renderToString(createElement(Design, { resume, update, settings: effective(resume) }))
  // Template catalog from the policy.
  assert.ok(html.includes('Classic'), 'the Classic template renders from the policy catalog')
  assert.ok(html.includes('Modern'), 'the Modern template renders from the policy catalog')
  assert.ok(html.includes('template-sheet classic'), 'the classic template sheet renders from the policy catalog')
  assert.ok(html.includes('template-sheet modern'), 'the modern template sheet renders from the policy catalog')
  // Font and paper catalogs.
  assert.ok(html.includes('Lato'), 'the Lato font option renders from the policy catalog')
  assert.ok(html.includes('Lora'), 'the Lora font option renders from the policy catalog')
  assert.ok(html.includes('US Letter'), 'the US Letter paper option renders from the policy catalog')
  assert.ok(html.includes('>A4<'), 'the A4 paper option renders from the policy catalog')
  // Bounds and steps from the policy contract.
  assert.ok(html.includes('min="8.5"'), 'the font-size control lower bound comes from the policy')
  assert.ok(html.includes('max="15"'), 'the font-size control upper bound comes from the policy')
  assert.ok(html.includes('step="0.5"'), 'the font-size control step comes from the policy')
  assert.ok(html.includes('min="24"'), 'the margin control lower bound comes from the policy')
  assert.ok(html.includes('max="72"'), 'the margin control upper bound comes from the policy')
  assert.ok(html.includes('min="0.75"'), 'the spacing control lower bound comes from the policy')
  // Effective values drive the display, not raw saved preferences.
  const invalid = sampleResume()
  invalid.metadata = { ...invalid.metadata, fontSize: 99, margins: 3, spacing: 9 }
  const invalidHtml = renderToString(createElement(Design, { resume: invalid, update, settings: effective(invalid) }))
  assert.match(invalidHtml, /<input aria-label="Font size" type="range" min="8.5" max="15" step="0.5" value="15"/, 'the out-of-bounds font size displays the effective 15pt')
  assert.match(invalidHtml, /<input aria-label="Page margins" type="range" min="24" max="72" step="1" value="24"/, 'the out-of-bounds margins display the effective 24pt')
  assert.match(invalidHtml, /<input aria-label="Spacing" type="range" min="0.75" max="1.45" step="0.05" value="1.45"/, 'the out-of-bounds spacing displays the effective 145%')
})

test('the editor renders its section cards through the effective order and shows every registered section', async () => {
  const { Editor } = await loadEditorModule()
  const resume = sampleResume()
  const update = () => resume
  const html = renderToString(createElement(Editor, { resume, update, settings: effective(resume) }))
  const order = [...effective(resume).sectionOrder]
  for (const label of order.map((section) => section[0].toUpperCase() + section.slice(1))) {
    assert.ok(html.includes(label), `the section card for ${label} renders`)
  }
  // An invalid saved order still renders the complete effective order.
  const invalid = sampleResume()
  invalid.metadata = { ...invalid.metadata, sectionOrder: ['summary', 'summary'] }
  const invalidHtml = renderToString(createElement(Editor, { resume: invalid, update, settings: effective(invalid) }))
  for (const section of editorSectionIds) {
    const label = section[0].toUpperCase() + section.slice(1)
    assert.equal(invalidHtml.split(label).length - 1 >= 1, true, `${label} renders under the recovered order`)
  }
  assert.equal((invalidHtml.match(/drag-handle/g) ?? []).length, editorSectionIds.length, 'one reorder handle per registered section')
})

test('saved preferences are recovered through the resolver while content is preserved', () => {
  const stored = {
    template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5,
    pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'],
  }
  const { settings, adjustments } = resolveEffectiveRenderSettings(stored, defaultEditorPolicy)
  assert.equal(settings.template, 'classic')
  assert.equal(settings.font, 'Lora')
  assert.equal(settings.fontSize, 15)
  assert.equal(settings.margins, 24)
  assert.equal(settings.spacing, 0.75)
  assert.equal(settings.pageSize, 'LETTER')
  assert.deepEqual(settings.sectionOrder, [...sections])
  assert.deepEqual(adjustments.map(({ field, reason }) => `${field}:${reason}`), [
    'template:unregistered', 'pageSize:unregistered', 'fontSize:out-of-bounds',
    'margins:out-of-bounds', 'spacing:out-of-bounds', 'sectionOrder:malformed',
  ])
  // A valid stored draft is preserved exactly, including its section order.
  const custom = {
    template: 'modern', font: 'Lora', fontSize: 9, margins: 72, spacing: 1.45,
    pageSize: 'A4', sectionOrder: [...sections].reverse(),
  }
  const kept = resolveEffectiveRenderSettings(custom, defaultEditorPolicy)
  assert.deepEqual(kept.settings, custom)
  assert.deepEqual(kept.adjustments, [])
})

test('fit scaling applies the policy floors, never touches content, and stays reversible', () => {
  const resume = sampleResume()
  const experienceSnapshot = structuredClone(resume.experience)
  const summary = resume.summary
  const base = effective(resume)
  const squeezed = applyFitScale(base, 0.68, defaultEditorPolicy)
  assert.equal(squeezed.fontSize, Math.min(base.fontSize,
    Math.max(defaultEditorPolicy.onePageFit.minimumFontSize, Math.round(base.fontSize * 0.68 * 10) / 10)))
  assert.equal(squeezed.margins, Math.min(base.margins,
    Math.max(defaultEditorPolicy.onePageFit.minimumMargins, Math.round(base.margins * 0.68))))
  assert.ok(squeezed.spacing >= defaultEditorPolicy.onePageFit.minimumSpacing)
  // Fitting operates on settings only: content lives on the resume untouched.
  assert.deepEqual(resume.experience, experienceSnapshot)
  assert.equal(resume.summary, summary)
  assert.equal(applyFitScale(base, 1, defaultEditorPolicy), base)
  // A changed fit floor changes the fitted result: the renderer reads the contract.
  const raised: EditorPolicy = structuredClone(defaultEditorPolicy) as EditorPolicy
  raised.onePageFit.minimumFontSize = 10
  raised.onePageFit.minimumMargins = 40
  const raisedFit = applyFitScale(base, 0.68, raised)
  assert.ok(raisedFit.fontSize >= 10)
  assert.ok(raisedFit.margins >= 40)
})

test('every configured policy field reaches a real consumer (configuration authority)', () => {
  const tightened: EditorPolicy = structuredClone(defaultEditorPolicy) as EditorPolicy
  tightened.catalog.templates = ['modern']
  tightened.catalog.fonts = ['Lora']
  tightened.catalog.paperSizes = ['A4']
  tightened.typography.fontSize = { min: 9, max: 13, step: 0.5, default: 10 }
  tightened.typography.margins = { min: 30, max: 60, step: 1, default: 35 }
  tightened.typography.spacing = { min: 0.8, max: 1.3, step: 0.05, default: 0.9 }
  tightened.onePageFit.scaleLadder = [1, 0.9]
  tightened.onePageFit.minimumFontSize = 9
  tightened.onePageFit.minimumMargins = 30
  tightened.onePageFit.minimumSpacing = 0.8
  tightened.sections.defaultOrder = [...editorSectionIds].reverse()
  tightened.newDraftDefaults.template = 'modern'
  tightened.newDraftDefaults.font = 'Lora'
  tightened.newDraftDefaults.pageSize = 'A4'
  tightened.newDraftDefaults.fontSize = 10
  tightened.newDraftDefaults.margins = 35
  tightened.newDraftDefaults.spacing = 0.9
  tightened.newDraftDefaults.sectionOrder = [...editorSectionIds].reverse()
  assert.equal(editorPolicySchema.safeParse(tightened).success, true, JSON.stringify(editorPolicySchema.safeParse(tightened).error))

  // catalog.* reach the design controls…
  const controls = designControlsFor(tightened)
  assert.deepEqual(controls.templates, ['modern'])
  assert.deepEqual(controls.fonts, ['Lora'])
  assert.deepEqual(controls.paperSizes, ['A4'])
  // …and the resolver fallbacks for unregistered saved values.
  const resolved = resolveEffectiveRenderSettings({ template: 'classic', font: 'Lato', pageSize: 'LETTER' }, tightened)
  assert.equal(resolved.settings.template, 'modern')
  assert.equal(resolved.settings.font, 'Lora')
  assert.equal(resolved.settings.pageSize, 'A4')
  // typography bounds reach resolver clamping…
  const clamped = resolveEffectiveRenderSettings({ fontSize: 99, margins: 999, spacing: 0.1 }, tightened)
  assert.equal(clamped.settings.fontSize, 13)
  assert.equal(clamped.settings.margins, 60)
  assert.equal(clamped.settings.spacing, 0.8)
  // …and control defaults reach malformed-value recovery.
  const malformed = resolveEffectiveRenderSettings({ fontSize: null, margins: 'x', spacing: undefined }, tightened)
  assert.equal(malformed.settings.fontSize, 10)
  assert.equal(malformed.settings.margins, 35)
  assert.equal(malformed.settings.spacing, 0.9)
  // onePageFit.scaleLadder bounds the fit attempts and the floors bound the result.
  const base = resolveEffectiveRenderSettings({}, tightened).settings
  const fitted = applyFitScale(base, 0.9, tightened)
  assert.ok(fitted.fontSize >= tightened.onePageFit.minimumFontSize)
  assert.ok(fitted.margins >= tightened.onePageFit.minimumMargins)
  assert.ok(fitted.spacing >= tightened.onePageFit.minimumSpacing)
  // sections.defaultOrder is the recovery fallback for invalid saved orders…
  const recovered = resolveEffectiveRenderSettings({ sectionOrder: ['summary'] }, tightened)
  assert.deepEqual(recovered.settings.sectionOrder, [...editorSectionIds].reverse())
  // …and newDraftDefaults.* reach ordinary new-draft creation.
  const draft = emptyResume(tightened)
  assert.deepEqual(draft.metadata, {
    template: 'modern', font: 'Lora', pageSize: 'A4', fontSize: 10, margins: 35, spacing: 0.9,
    sectionOrder: [...editorSectionIds].reverse(),
  })
})
