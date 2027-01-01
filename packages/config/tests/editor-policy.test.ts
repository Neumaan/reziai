import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  defaultEditorPolicy,
  editorFontFamilies,
  editorPaperSizeIds,
  editorPolicySchema,
  editorPolicyVersion,
  editorSectionIds,
  editorTemplateIds,
  normalizeRenderSettings,
  renderInputsFor,
  renderInputsSchema,
  renderSettingsSchema,
  type EditorPolicy,
  type RenderSettings,
} from '../src/editor-policy.ts'

function validPolicyFixture(overrides: { path: string[]; value: unknown }[] = []): unknown {
  const policy: Record<string, unknown> = structuredClone(defaultEditorPolicy) as Record<string, unknown>
  for (const { path, value } of overrides) {
    let node: Record<string, unknown> = policy
    for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>
    node[path[path.length - 1]] = value
  }
  return policy
}

function policyWith(modify: (policy: EditorPolicy) => void): EditorPolicy {
  const clone = structuredClone(defaultEditorPolicy) as EditorPolicy
  modify(clone)
  return clone
}

const validSettings: RenderSettings = {
  template: 'modern',
  font: 'Lora',
  fontSize: 12.5,
  margins: 40,
  spacing: 1.1,
  pageSize: 'A4',
  sectionOrder: [...editorSectionIds].reverse(),
}

test('the code-registered V1.0 editor policy satisfies its own schema and matches the qualified prototype behavior', () => {
  const parsed = editorPolicySchema.safeParse(defaultEditorPolicy)
  assert.equal(parsed.success, true, JSON.stringify(parsed.success ? null : parsed.error.issues))
  assert.equal(parsed.success && parsed.data.version, editorPolicyVersion)
  assert.deepEqual(parsed.success && parsed.data.catalog.templates, [...editorTemplateIds])
  assert.deepEqual(parsed.success && parsed.data.catalog.fonts, [...editorFontFamilies])
  assert.deepEqual(parsed.success && parsed.data.catalog.paperSizes, ['LETTER', 'A4'])
  assert.deepEqual(parsed.success && [...(parsed.success ? parsed.data.catalog.paperSizes : [])].sort(), [...editorPaperSizeIds].sort())
  assert.deepEqual(parsed.success && parsed.data.sections.ids, [...editorSectionIds])
  // Bounds and defaults reproduce the qualified prototype exactly.
  assert.deepEqual(parsed.success && parsed.data.typography, {
    fontSize: { min: 8.5, max: 15, step: 0.5, default: 11 },
    margins: { min: 24, max: 72, step: 1, default: 47 },
    spacing: { min: 0.75, max: 1.45, step: 0.05, default: 1 },
  })
  assert.deepEqual(parsed.success && parsed.data.onePageFit, {
    scaleLadder: [1, 0.94, 0.88, 0.82, 0.75, 0.68],
    minimumFontSize: 8.5,
    minimumMargins: 24,
    minimumSpacing: 0.78,
  })
  assert.deepEqual(parsed.success && parsed.data.newDraftDefaults, {
    template: 'classic',
    font: 'Lato',
    pageSize: 'LETTER',
    fontSize: 11,
    margins: 47,
    spacing: 1,
    sectionOrder: [...editorSectionIds],
  })
})

test('the editor policy schema rejects unknown keys, duplicates and empty catalogs', () => {
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['surprise'], value: true }])).success, false)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['catalog', 'templates'], value: ['classic', 'classic'] }])).success, false)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['catalog', 'fonts'], value: [] }])).success, false)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['catalog', 'templates'], value: ['elegant'] }])).success, false)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['sections', 'ids'], value: [...editorSectionIds, 'awards'] }])).success, false)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([{ path: ['sections', 'ids'], value: editorSectionIds.slice(1) }])).success, false)
})

test('control and fit cross-field rules reject contradictory policies', () => {
  const cases: { path: string[]; value: unknown }[] = [
    [{ path: ['typography', 'fontSize'], value: { min: 15, max: 15, step: 0.5, default: 15 } }],
    [{ path: ['typography', 'margins'], value: { min: 24, max: 72, step: 1, default: 80 } }],
    [{ path: ['typography', 'spacing'], value: { min: 1.45, max: 0.75, step: 0.05, default: 1 } }],
    [{ path: ['typography', 'fontSize'], value: { min: 8.5, max: 15, step: 10, default: 11 } }],
    [{ path: ['onePageFit', 'minimumFontSize'], value: 8 }],
    [{ path: ['onePageFit', 'minimumFontSize'], value: 16 }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [1, 1, 0.8] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [0.9, 0.8] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [1, 0.94, 1.2] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [] }],
    [{ path: ['sections', 'defaultOrder'], value: [...editorSectionIds].slice(0, 5) }],
    [{ path: ['catalog', 'templates'], value: ['classic'] }, { path: ['newDraftDefaults', 'template'], value: 'modern' }],
    [{ path: ['newDraftDefaults', 'fontSize'], value: 20 }],
    [{ path: ['newDraftDefaults', 'sectionOrder'], value: [...editorSectionIds, 'summary'] }],
  ]
  for (const overrides of cases) {
    assert.equal(editorPolicySchema.safeParse(validPolicyFixture(overrides)).success, false,
      `expected rejection for ${JSON.stringify(overrides)}`)
  }
})

test('a policy may qualify a subset of the registered catalog and tighten bounds', () => {
  const narrowed = editorPolicySchema.parse(validPolicyFixture([
    { path: ['catalog', 'templates'], value: ['modern'] },
    { path: ['typography', 'fontSize'], value: { min: 9, max: 13, step: 0.5, default: 10 } },
    { path: ['onePageFit', 'minimumFontSize'], value: 9 },
    { path: ['newDraftDefaults', 'template'], value: 'modern' },
    { path: ['newDraftDefaults', 'fontSize'], value: 10 },
  ]))
  assert.deepEqual(narrowed.catalog.templates, ['modern'])
})

test('render settings require registered identifiers and finite numbers', () => {
  assert.equal(renderSettingsSchema.safeParse(validSettings).success, true)
  for (const [field, value] of [
    ['template', 'elegant'], ['font', 'Georgia'], ['pageSize', 'LEGAL'],
    ['fontSize', Number.POSITIVE_INFINITY], ['margins', '40'], ['spacing', null],
    ['sectionOrder', []], ['surprise', 1],
  ] as const) {
    const candidate = { ...validSettings, [field]: value }
    assert.equal(renderSettingsSchema.safeParse(candidate).success, false, `expected rejection: ${field}=${String(value)}`)
  }
})

test('normalization preserves valid settings exactly and reports zero adjustments', () => {
  const { settings, adjustments } = normalizeRenderSettings(validSettings, defaultEditorPolicy)
  assert.deepEqual(settings, validSettings)
  assert.deepEqual(adjustments, [])
})

test('normalization clamps out-of-bounds values and replaces malformed values with defaults', () => {
  const { settings, adjustments } = normalizeRenderSettings({
    template: 'modern',
    font: 'Lora',
    fontSize: 16,
    margins: 10,
    spacing: Number.NaN,
    pageSize: 'A4',
    sectionOrder: [...editorSectionIds],
  }, defaultEditorPolicy)
  assert.equal(settings.fontSize, 15)
  assert.equal(settings.margins, 24)
  assert.equal(settings.spacing, 1)
  assert.deepEqual(adjustments.map(({ field, reason }) => `${field}:${reason}`), [
    'fontSize:out-of-bounds',
    'margins:out-of-bounds',
    'spacing:malformed',
  ])
})

test('normalization resets unregistered identifiers and invalid section order to policy defaults', () => {
  const { settings, adjustments } = normalizeRenderSettings({
    template: 'elegant',
    font: 42,
    fontSize: 11,
    margins: 47,
    spacing: 1,
    pageSize: 'FOLIO',
    sectionOrder: ['summary', 'summary', 'skills'],
  }, defaultEditorPolicy)
  assert.equal(settings.template, defaultEditorPolicy.newDraftDefaults.template)
  assert.equal(settings.font, defaultEditorPolicy.newDraftDefaults.font)
  assert.equal(settings.pageSize, defaultEditorPolicy.newDraftDefaults.pageSize)
  assert.deepEqual(settings.sectionOrder, [...defaultEditorPolicy.sections.defaultOrder])
  assert.deepEqual(adjustments.map(({ field, reason }) => `${field}:${reason}`), [
    'template:unregistered',
    'font:malformed',
    'pageSize:unregistered',
    'sectionOrder:malformed',
  ])
})

test('normalization survives entirely malformed input without throwing', () => {
  for (const candidate of [null, undefined, 7, 'classic', [], [{ template: 'classic' }]]) {
    const { settings, adjustments } = normalizeRenderSettings(candidate, defaultEditorPolicy)
    assert.equal(settings.template, defaultEditorPolicy.newDraftDefaults.template)
    assert.equal(settings.font, defaultEditorPolicy.newDraftDefaults.font)
    assert.equal(settings.pageSize, defaultEditorPolicy.newDraftDefaults.pageSize)
    assert.ok(adjustments.length > 0)
  }
})

test('normalization is a deterministic fixed point and stays idempotent', () => {
  const stored = {
    template: 'elegant', font: 'Lora', fontSize: 99, margins: 0, spacing: 0.5,
    pageSize: 'A4', sectionOrder: ['skills'],
  }
  const first = normalizeRenderSettings(stored, defaultEditorPolicy)
  const second = normalizeRenderSettings(first.settings, defaultEditorPolicy)
  assert.deepEqual(second.settings, first.settings)
  assert.deepEqual(second.adjustments, [])
  assert.deepEqual(JSON.stringify(normalizeRenderSettings(stored, defaultEditorPolicy).settings),
    JSON.stringify(normalizeRenderSettings(structuredClone(stored), defaultEditorPolicy).settings))
})

test('normalization follows a changed policy, proving consumers read the contract instead of hardcoded values', () => {
  const tightened = policyWith((policy) => {
    policy.catalog.templates = ['modern']
    policy.typography.fontSize = { min: 9, max: 13, step: 0.5, default: 10 }
    policy.typography.margins = { min: 30, max: 60, step: 1, default: 35 }
    policy.onePageFit.minimumFontSize = 9
    policy.onePageFit.minimumMargins = 30
    policy.newDraftDefaults.template = 'modern'
    policy.newDraftDefaults.fontSize = 10
    policy.newDraftDefaults.margins = 35
    policy.sections.defaultOrder = [...editorSectionIds].reverse()
  })
  const stored = {
    template: 'classic', font: 'Lato', fontSize: 14, margins: 47, spacing: 1,
    pageSize: 'LETTER', sectionOrder: ['skills'],
  }
  const { settings, adjustments } = normalizeRenderSettings(stored, tightened)
  assert.equal(settings.template, 'modern')
  assert.equal(settings.fontSize, 13)
  assert.equal(settings.margins, 47)
  assert.deepEqual(settings.sectionOrder, [...editorSectionIds].reverse())
  assert.deepEqual(adjustments.map(({ field }) => field), ['template', 'fontSize', 'sectionOrder'])
  // The same stored draft under the default policy clamps differently and
  // resets the malformed order to the registry's default order.
  const underDefault = normalizeRenderSettings(stored, defaultEditorPolicy)
  assert.equal(underDefault.settings.template, 'classic')
  assert.equal(underDefault.settings.fontSize, 14)
  assert.deepEqual(underDefault.settings.sectionOrder, [...editorSectionIds])
  // A valid custom order survives either policy unchanged.
  const customOrder = [...editorSectionIds].reverse()
  assert.deepEqual(normalizeRenderSettings({ ...stored, sectionOrder: customOrder }, defaultEditorPolicy).settings.sectionOrder, customOrder)
})

test('render inputs carry the effective policy version and validated settings', () => {
  const inputs = renderInputsFor(validSettings, defaultEditorPolicy)
  assert.equal(renderInputsSchema.safeParse(inputs).success, true)
  assert.equal(inputs.policyVersion, editorPolicyVersion)
  assert.equal(inputs.schemaVersion, 1)
  assert.deepEqual(inputs.settings, validSettings)
  const normalized = renderInputsFor({ template: 'elegant', font: 'Lora', fontSize: 99, margins: 40, spacing: 1, pageSize: 'A4', sectionOrder: [...editorSectionIds] }, defaultEditorPolicy)
  assert.equal(normalized.settings.template, 'classic')
  assert.equal(normalized.settings.fontSize, 15)
  assert.equal(renderInputsSchema.safeParse(normalized).success, true)
  assert.equal(renderInputsSchema.safeParse({ ...inputs, surprise: true }).success, false)
})
