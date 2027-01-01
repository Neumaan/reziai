import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyProposal, createContactRedactor, prepareReview, resolveAssistantEndpoint, writingSuggestions } from '../src/assistant.ts'
import { defaultEditorPolicy, editorPolicySchema, normalizeRenderSettings, type EditorPolicy } from '@resume-studio/config/editor-policy'
import { defaultSettings, designControlsFor, fittedResume, resumeText, reorder, safeLink, sampleResume, sections } from '../src/document.ts'
import { matchPosting } from '../src/matching.ts'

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
  resume.metadata.sectionOrder = reorder(resume.metadata.sectionOrder, 0, 2)
  const text = resumeText(resume)
  assert.ok(text.indexOf('\nExperience\n') < text.indexOf('\nSummary\n'))
  assert.ok(text.includes('increasing activation by 24%'))
  assert.deepEqual(reorder(resume.metadata.sectionOrder, 0, -1), resume.metadata.sectionOrder)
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
  assert.ok(!resumeText(resume).includes(fact.text))
  const proposal = { section: 'experience' as const, entryId: entry.id, bulletId: bullet.id,
    original: bullet.text, replacement: fact.text, reason: 'Include the confirmed project work.', facts: [fact] }
  assert.ok(resumeText(applyProposal(resume, proposal)).includes(fact.text))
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

test('restored drafts are reconciled with the effective policy while content is preserved', () => {
  const stored = {
    template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5,
    pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'],
  }
  const { settings, adjustments } = normalizeRenderSettings(stored, defaultEditorPolicy)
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
  const kept = normalizeRenderSettings(custom, defaultEditorPolicy)
  assert.deepEqual(kept.settings, custom)
  assert.deepEqual(kept.adjustments, [])
})

test('one-page fitting applies the policy floors and never drops content', () => {
  const resume = sampleResume()
  const squeezed = fittedResume(resume, 0.68, defaultEditorPolicy)
  assert.equal(squeezed.metadata.fontSize, Math.min(resume.metadata.fontSize,
    Math.max(defaultEditorPolicy.onePageFit.minimumFontSize, Math.round(resume.metadata.fontSize * 0.68 * 10) / 10)))
  assert.equal(squeezed.metadata.margins, Math.min(resume.metadata.margins,
    Math.max(defaultEditorPolicy.onePageFit.minimumMargins, Math.round(resume.metadata.margins * 0.68))))
  assert.ok(squeezed.metadata.spacing >= defaultEditorPolicy.onePageFit.minimumSpacing)
  // Content is untouched by fitting.
  assert.deepEqual(squeezed.experience, resume.experience)
  assert.equal(squeezed.summary, resume.summary)
  assert.equal(fittedResume(resume, 1, defaultEditorPolicy), resume)
  // A changed fit floor changes the fitted result: the renderer reads the contract.
  const raised: EditorPolicy = structuredClone(defaultEditorPolicy) as EditorPolicy
  raised.onePageFit.minimumFontSize = 10
  raised.onePageFit.minimumMargins = 40
  const raisedFit = fittedResume(resume, 0.68, raised)
  assert.ok(raisedFit.metadata.fontSize >= 10)
  assert.ok(raisedFit.metadata.margins >= 40)
})
