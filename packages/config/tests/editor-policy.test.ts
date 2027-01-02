import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeEditorPolicy, applyFitScale, assertRendererSafeSettings, defaultEditorPolicy, editorFontFamilies,
  editorPaperDimensions, editorPaperSizeIds, editorPolicySchema, editorPolicyVersion, editorSectionIds,
  editorTemplateIds, isSafeRendererMeasure, maxFitScaleRungs, parseEditorPolicy, renderInputsFor,
  renderInputsSchema, renderSettingsFields, renderSettingsSchema, rendererUnitConversions,
  resolveEffectiveRenderSettings,
  type EditorPolicy, type EffectiveRenderSettings, type RenderSettings,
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

function effectiveOf(input: unknown, policy: EditorPolicy = defaultEditorPolicy): EffectiveRenderSettings {
  return resolveEffectiveRenderSettings(input, policy).settings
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

test('the consumed policy instance is the code-registered policy validated at the trusted boundary', () => {
  assert.deepEqual(activeEditorPolicy, defaultEditorPolicy)
  assert.equal(editorPolicySchema.safeParse(activeEditorPolicy).success, true)
  // parseEditorPolicy rejects unsafe policies loudly instead of letting them
  // reach rendering.
  assert.throws(() => parseEditorPolicy(validPolicyFixture([{ path: ['typography', 'margins', 'max'], value: 460 }])), /\bmax\b|margins|geometry|usable/i)
  assert.throws(() => parseEditorPolicy({ ...defaultEditorPolicy, schemaVersion: 2 }), /schemaVersion/)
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
  const cases: { path: string[]; value: unknown }[][] = [
    [{ path: ['typography', 'fontSize'], value: { min: 15, max: 15, step: 0.5, default: 15 } }],
    [{ path: ['typography', 'margins'], value: { min: 24, max: 72, step: 1, default: 80 } }],
    [{ path: ['typography', 'spacing'], value: { min: 1.45, max: 0.75, step: 0.05, default: 1 } }],
    [{ path: ['typography', 'fontSize'], value: { min: 8.5, max: 15, step: 10, default: 11 } }],
    [{ path: ['typography', 'fontSize'], value: { min: -10, max: 15, step: 0.5, default: 11 } }],
    [{ path: ['onePageFit', 'minimumFontSize'], value: 8 }],
    [{ path: ['onePageFit', 'minimumFontSize'], value: 16 }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [1, 1, 0.8] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [0.9, 0.8] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [1, 0.94, 1.2] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [] }],
    [{ path: ['onePageFit', 'scaleLadder'], value: [1, Number.NaN] }],
    [{ path: ['sections', 'defaultOrder'], value: [...editorSectionIds].slice(0, 5) }],
    [{ path: ['catalog', 'templates'], value: ['classic'] }, { path: ['newDraftDefaults', 'template'], value: 'modern' }],
    [{ path: ['newDraftDefaults', 'fontSize'], value: 20 }],
    [{ path: ['newDraftDefaults', 'fontSize'], value: Number.POSITIVE_INFINITY }],
    [{ path: ['newDraftDefaults', 'sectionOrder'], value: [...editorSectionIds, 'summary'] }],
  ]
  for (const overrides of cases) {
    assert.equal(editorPolicySchema.safeParse(validPolicyFixture(overrides)).success, false,
      `expected rejection for ${JSON.stringify(overrides)}`)
  }
})

test('policy geometry validation keeps positive usable dimensions for every registered paper size', () => {
  // The independent-review case: 460pt margins on US Letter is rejected.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['typography', 'margins'], value: { min: 24, max: 460, step: 1, default: 47 } },
  ])).success, false, 'a 460pt margin maximum must be rejected (non-positive usable width on Letter)')
  // The second independent-review case: 305.99pt margins pass the raw point
  // check (612 - 2*305.99 = 0.02 > 0) but collapse to EXACTLY zero usable
  // width after the Word converter's twip rounding (12240 - 2*6120 = 0), so
  // the policy must be rejected on the converted representation.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 305.99, step: 1, default: 47 } },
  ])).success, false, 'a 305.99pt margin maximum must be rejected (zero usable twips width after conversion)')
  // The accepted boundary is the largest margin whose ROUNDED twip form keeps
  // positive usable width: round(305.97 * 20) = 6119 twips, 12240 - 2*6119 > 0.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 305.97, step: 1, default: 47 } },
  ])).success, true, 'the last margin value with positive usable twips width is accepted')
  // One twip past that boundary already collapses the converted usable width.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 305.975, step: 1, default: 47 } },
  ])).success, false, '305.975pt rounds to 6120 twips and leaves zero usable width')
  // Just past the point boundary: 612 - 2*306.01 < 0 is rejected.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 306.01, step: 1, default: 47 } },
  ])).success, false)
  // Every registered paper size is validated: the same margins that fit US
  // Letter are rejected when the catalog also contains the narrower A4 sheet,
  // and an A4-only catalog rejects margins Letter would accept.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['typography', 'margins'], value: { min: 24, max: 300, step: 1, default: 47 } },
  ])).success, false, 'A4 in the catalog must also keep positive usable width (595.28 - 600 < 0)')
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 300, step: 1, default: 47 } },
  ])).success, true)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['A4'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 300, step: 1, default: 47 } },
  ])).success, false)
  // The second independent-review A4 case: 297.639pt passes the raw point
  // check (595.28 - 2*297.639 = 0.002 > 0) but rounds to 5953 twips on a
  // 11906-twip sheet — exactly zero usable width.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['typography', 'margins'], value: { min: 24, max: 297.639, step: 1, default: 47 } },
  ])).success, false, 'a 297.639pt margin maximum must be rejected (zero usable A4 twips width after conversion)')
  // Usable height is validated as well (tall margins on Letter).
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['catalog', 'paperSizes'], value: ['LETTER'] },
    { path: ['typography', 'margins'], value: { min: 24, max: 400, step: 1, default: 47 } },
  ])).success, false)
})

test('adaptive-fit work is bounded: the ladder length must stay within the technical safety limit', () => {
  const ladderOf = (length: number) => [1, ...Array.from({ length: length - 1 }, (_, index) => Number((1 - (index + 1) * 0.9 / length).toFixed(6)))]
  // The independent-review case: a 2,000-attempt ladder is rejected.
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['onePageFit', 'scaleLadder'], value: ladderOf(2000) },
  ])).success, false, 'a 2,000-rung fit ladder must be rejected as excessive fitting work')
  assert.equal(maxFitScaleRungs, 32)
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['onePageFit', 'scaleLadder'], value: ladderOf(maxFitScaleRungs) },
  ])).success, true, 'exactly the safety limit is accepted')
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['onePageFit', 'scaleLadder'], value: ladderOf(maxFitScaleRungs + 1) },
  ])).success, false, 'one rung beyond the safety limit is rejected')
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

test('renderer-safe settings require registered identifiers, finite positive numbers and a complete unique section order', () => {
  assert.equal(renderSettingsSchema.safeParse(validSettings).success, true)
  for (const [field, value] of [
    ['template', 'elegant'], ['font', 'Georgia'], ['pageSize', 'LEGAL'],
    // Negative and non-finite typography must never be accepted (independent
    // review: the versioned render schema accepted negative typography).
    ['fontSize', -5], ['margins', -20], ['spacing', -0.5],
    ['fontSize', 0], ['margins', Number.NaN], ['spacing', Number.POSITIVE_INFINITY],
    ['fontSize', Number.NEGATIVE_INFINITY],
    // Duplicate and incomplete section orders must never be accepted.
    ['sectionOrder', [...editorSectionIds, 'summary']],
    ['sectionOrder', ['summary', 'summary']],
    ['sectionOrder', editorSectionIds.slice(1)],
    ['sectionOrder', editorSectionIds.slice(0, 5)],
    ['sectionOrder', []],
    ['margins', '40'], ['spacing', null], ['surprise', 1],
  ] as const) {
    const candidate = { ...validSettings, [field]: value }
    assert.equal(renderSettingsSchema.safeParse(candidate).success, false, `expected rejection: ${field}=${String(value)}`)
  }
  // Exact boundary values are accepted.
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, fontSize: 8.5, margins: 72, spacing: 0.75 }).success, true)
})

test('resolution preserves valid settings exactly and reports zero adjustments', () => {
  const { settings, adjustments } = resolveEffectiveRenderSettings(validSettings, defaultEditorPolicy)
  assert.deepEqual(settings, validSettings)
  assert.deepEqual(adjustments, [])
})

test('resolution clamps out-of-bounds values and replaces malformed values with defaults', () => {
  const { settings, adjustments } = resolveEffectiveRenderSettings({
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

test('resolution resets unregistered identifiers and invalid section orders to policy defaults', () => {
  const { settings, adjustments } = resolveEffectiveRenderSettings({
    template: 'elegant',
    font: 42,
    fontSize: 11,
    margins: 47,
    spacing: 1,
    pageSize: 'FOLIO',
    sectionOrder: ['summary', 'summary', 'skills'],
  }, defaultEditorPolicy)
  // A complete-length order with a duplicate (and a missing section) is only
  // distinguishable from a valid permutation by the uniqueness check — the
  // exact second-review mutation target.
  const duplicate = resolveEffectiveRenderSettings({
    sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'],
  }, defaultEditorPolicy)
  assert.deepEqual(duplicate.settings.sectionOrder, [...defaultEditorPolicy.sections.defaultOrder],
    'mutation target: a duplicated order is not a permutation and resets to the complete unique default')
  assert.ok(duplicate.adjustments.some(({ field, reason }) => field === 'sectionOrder' && reason === 'malformed'))
  assert.equal(settings.template, defaultEditorPolicy.newDraftDefaults.template)
  assert.equal(settings.font, defaultEditorPolicy.newDraftDefaults.font)
  assert.equal(settings.pageSize, defaultEditorPolicy.newDraftDefaults.pageSize)
  assert.deepEqual(settings.sectionOrder, [...defaultEditorPolicy.sections.defaultOrder],
    'mutation target: an invalid section order resets to the complete unique default')
  assert.deepEqual(adjustments.map(({ field, reason }) => `${field}:${reason}`), [
    'template:unregistered',
    'font:malformed',
    'pageSize:unregistered',
    'sectionOrder:malformed',
  ])
})

test('resolution survives entirely malformed saved preferences without throwing and records every recovery', () => {
  for (const candidate of [null, undefined, 7, 'classic', [], [{ template: 'classic' }]]) {
    const { settings, adjustments } = resolveEffectiveRenderSettings(candidate, defaultEditorPolicy)
    assert.equal(settings.template, defaultEditorPolicy.newDraftDefaults.template)
    assert.equal(settings.font, defaultEditorPolicy.newDraftDefaults.font)
    assert.equal(settings.pageSize, defaultEditorPolicy.newDraftDefaults.pageSize)
    assert.deepEqual(settings.sectionOrder, [...defaultEditorPolicy.sections.defaultOrder])
    // Null or missing metadata still yields one recoverable finding per field.
    assert.equal(adjustments.length, renderSettingsFields.length)
  }
})

test('resolution is a deterministic fixed point and stays idempotent', () => {
  const stored = {
    template: 'elegant', font: 'Lora', fontSize: 99, margins: 0, spacing: 0.5,
    pageSize: 'A4', sectionOrder: ['skills'],
  }
  const first = resolveEffectiveRenderSettings(stored, defaultEditorPolicy)
  const second = resolveEffectiveRenderSettings(first.settings, defaultEditorPolicy)
  assert.deepEqual(second.settings, first.settings)
  assert.deepEqual(second.adjustments, [])
  assert.deepEqual(JSON.stringify(resolveEffectiveRenderSettings(stored, defaultEditorPolicy).settings),
    JSON.stringify(resolveEffectiveRenderSettings(structuredClone(stored), defaultEditorPolicy).settings))
})

test('resolution follows a changed policy, proving consumers read the contract instead of hardcoded values', () => {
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
  const { settings, adjustments } = resolveEffectiveRenderSettings(stored, tightened)
  assert.equal(settings.template, 'modern')
  assert.equal(settings.fontSize, 13)
  assert.equal(settings.margins, 47)
  assert.deepEqual(settings.sectionOrder, [...editorSectionIds].reverse())
  assert.deepEqual(adjustments.map(({ field }) => field), ['template', 'fontSize', 'sectionOrder'])
  // The same stored draft under the default policy clamps differently and
  // resets the malformed order to the registry's default order.
  const underDefault = resolveEffectiveRenderSettings(stored, defaultEditorPolicy)
  assert.equal(underDefault.settings.template, 'classic')
  assert.equal(underDefault.settings.fontSize, 14)
  assert.deepEqual(underDefault.settings.sectionOrder, [...editorSectionIds])
  // A valid custom order survives either policy unchanged.
  const customOrder = [...editorSectionIds].reverse()
  assert.deepEqual(resolveEffectiveRenderSettings({ ...stored, sectionOrder: customOrder }, defaultEditorPolicy).settings.sectionOrder, customOrder)
})

test('policy relaxation restores eligible original preferences because saved values are never rewritten', () => {
  const stored = { ...validSettings, fontSize: 20 }
  const tightened = policyWith((policy) => {
    policy.typography.fontSize = { min: 9, max: 15, step: 0.5, default: 11 }
  })
  const underTightened = resolveEffectiveRenderSettings(stored, tightened)
  assert.equal(underTightened.settings.fontSize, 15)
  assert.ok(underTightened.adjustments.some(({ field, reason }) => field === 'fontSize' && reason === 'out-of-bounds'))
  // The same unmodified saved preferences under a relaxed policy resolve back
  // to the candidate's original choice with no adjustment.
  const relaxed = policyWith((policy) => {
    policy.typography.fontSize = { min: 8.5, max: 25, step: 0.5, default: 11 }
  })
  const underRelaxed = resolveEffectiveRenderSettings(stored, relaxed)
  assert.equal(underRelaxed.settings.fontSize, 20)
  assert.deepEqual(underRelaxed.adjustments, [])
})

test('assertRendererSafeSettings rejects unsafe values instead of letting them reach a renderer', () => {
  const policy = defaultEditorPolicy
  const asEffective = (settings: RenderSettings) => settings as unknown as EffectiveRenderSettings
  assert.doesNotThrow(() => assertRendererSafeSettings(effectiveOf(validSettings), policy))
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, fontSize: 99 }), policy), /fontSize/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, margins: -1 }), policy), /margins/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, template: 'elegant' }), policy), /template/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, font: 'Comic Sans' }), policy), /font/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, pageSize: 'FOLIO' }), policy), /pageSize/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, sectionOrder: ['summary', 'summary'] }), policy), /sectionOrder/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, sectionOrder: editorSectionIds.slice(1) }), policy), /sectionOrder/)
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, margins: 460, pageSize: 'LETTER' }), policy), /usable area/)
})

test('applyFitScale reproduces the policy floors and never leaves the validated control bounds', () => {
  const base = effectiveOf(validSettings)
  const squeezed = applyFitScale(base, 0.68, defaultEditorPolicy)
  assert.equal(squeezed.fontSize, Math.min(base.fontSize,
    Math.max(defaultEditorPolicy.onePageFit.minimumFontSize, Math.round(base.fontSize * 0.68 * 10) / 10)))
  assert.equal(squeezed.margins, Math.min(base.margins,
    Math.max(defaultEditorPolicy.onePageFit.minimumMargins, Math.round(base.margins * 0.68))))
  assert.ok(squeezed.spacing >= defaultEditorPolicy.onePageFit.minimumSpacing)
  assert.ok(squeezed.fontSize <= defaultEditorPolicy.typography.fontSize.max)
  assert.ok(squeezed.margins <= defaultEditorPolicy.typography.margins.max)
  assert.ok(squeezed.spacing <= defaultEditorPolicy.typography.spacing.max)
  // Section selection, template, font and paper size are untouched by fitting.
  assert.equal(squeezed.sectionOrder, base.sectionOrder)
  assert.equal(squeezed.template, base.template)
  assert.equal(applyFitScale(base, 1, defaultEditorPolicy), base)
  assert.throws(() => applyFitScale(base, 1.2, defaultEditorPolicy), RangeError)
  assert.throws(() => applyFitScale(base, 0, defaultEditorPolicy), RangeError)
  assert.throws(() => applyFitScale(base, Number.NaN, defaultEditorPolicy), RangeError)
  // A changed fit floor changes the fitted result: the renderer reads the contract.
  const raised = policyWith((policy) => {
    policy.onePageFit.minimumFontSize = 12
    policy.onePageFit.minimumMargins = 40
  })
  const raisedFit = applyFitScale(base, 0.68, raised)
  assert.ok(raisedFit.fontSize >= 12)
  assert.ok(raisedFit.margins >= 40)
})

test('render inputs carry the effective policy version and the exact authoritative settings', () => {
  const effective = effectiveOf(validSettings)
  const inputs = renderInputsFor(effective, defaultEditorPolicy)
  assert.equal(renderInputsSchema.safeParse(inputs).success, true)
  assert.equal(inputs.policyVersion, editorPolicyVersion)
  assert.equal(inputs.schemaVersion, 1)
  assert.deepEqual(inputs.settings, validSettings)
  // The record is derived from the authoritative effective settings, not
  // normalized after the fact: fitted settings are recorded as fitted.
  const fitted = applyFitScale(effective, 0.75, defaultEditorPolicy)
  const fittedInputs = renderInputsFor(fitted, defaultEditorPolicy)
  assert.equal(fittedInputs.settings.fontSize, fitted.fontSize)
  assert.equal(fittedInputs.settings.margins, fitted.margins)
  assert.equal(fittedInputs.settings.spacing, fitted.spacing)
  assert.equal(renderInputsSchema.safeParse({ ...fittedInputs, surprise: true }).success, false)
})

test('render inputs never silently normalize unsafe settings: the record throws instead of disagreeing with the bytes', () => {
  const asEffective = (settings: RenderSettings) => settings as unknown as EffectiveRenderSettings
  // Out-of-policy-bound values fail the policy-relative record boundary.
  assert.throws(() => renderInputsFor(asEffective({ ...validSettings, fontSize: 20 }), defaultEditorPolicy), RangeError,
    'out-of-policy-bound font size must fail loudly, not be clamped into the record')
  assert.throws(() => renderInputsFor(asEffective({ ...validSettings, sectionOrder: [...editorSectionIds].slice(0, 4) }), defaultEditorPolicy), RangeError,
    'an incomplete order must fail the policy boundary, not be replaced with the default order')
  assert.throws(() => renderInputsFor(asEffective({ ...validSettings, margins: 460 }), defaultEditorPolicy), RangeError)
  // Schema-level violations fail the versioned evidence schema itself.
  assert.throws(() => renderInputsFor(asEffective({ ...validSettings, margins: -5 }), defaultEditorPolicy))
  assert.throws(() => renderInputsFor(asEffective({ ...validSettings, sectionOrder: ['summary', 'summary'] }), defaultEditorPolicy))
})

// ---- RS-009 E1 second-remediation contracts --------------------------------

test('renderer-numeric safety: overflowing typography is rejected at the schema, not during generation', () => {
  const asEffective = (settings: RenderSettings) => settings as unknown as EffectiveRenderSettings
  // The independent-review case: Number.MAX_VALUE passes `finite().positive()`
  // but its converted renderer measures are not safe integers.
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, fontSize: Number.MAX_VALUE }).success, false,
    'mutation target: a font size whose converted measure is not a safe integer must be rejected by the settings schema')
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, spacing: 1e308 }).success, false,
    'a spacing whose line measure overflows must be rejected by the settings schema')
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, margins: Number.MAX_VALUE }).success, false)
  // Boundary behavior immediately below, at and above the safe limits: values
  // that convert to safe integers remain accepted.
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, fontSize: 1e6 }).success, true,
    'a large but safely-representable font size still passes the representation check (product bounds stay policy-owned)')
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, spacing: 1e6 }).success, true)
  // Zero-converting values are rejected: a zero measure is not renderable.
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, fontSize: 0.2 }).success, false,
    'a font size that converts to zero half-points is rejected')
  assert.equal(renderSettingsSchema.safeParse({ ...validSettings, spacing: 1e-300 }).success, false,
    'a spacing that converts to a zero line measure is rejected')
  // The runtime assert enforces the same representation-level guarantees.
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, fontSize: Number.MAX_VALUE }), defaultEditorPolicy),
    /safe renderer measure|Unsafe effective render settings/,
    'the runtime assert rejects unsafe numeric conversions')
  assert.throws(() => assertRendererSafeSettings(asEffective({ ...validSettings, spacing: 1e308 }), defaultEditorPolicy),
    /safe renderer measure/)
})

test('standalone render-input evidence enforces renderer-safe geometry and numerics without a policy', () => {
  // The independent-review case: 460pt margins previously passed the
  // standalone schema (positive finite numbers only) — the evidence schema
  // now rejects collapsing geometry and unsafe numerics on its own.
  assert.equal(renderInputsSchema.safeParse({
    schemaVersion: 1, policyVersion: editorPolicyVersion,
    settings: { ...validSettings, margins: 460 },
  }).success, false, 'mutation target: standalone evidence must reject non-positive usable geometry')
  assert.equal(renderInputsSchema.safeParse({
    schemaVersion: 1, policyVersion: editorPolicyVersion,
    settings: { ...validSettings, margins: 305.99, pageSize: 'LETTER' },
  }).success, false, 'standalone evidence must reject zero-usable-twips Letter geometry')
  assert.equal(renderInputsSchema.safeParse({
    schemaVersion: 1, policyVersion: editorPolicyVersion,
    settings: { ...validSettings, margins: 297.639, pageSize: 'A4' },
  }).success, false, 'standalone evidence must reject zero-usable-twips A4 geometry')
  assert.equal(renderInputsSchema.safeParse({
    schemaVersion: 1, policyVersion: editorPolicyVersion,
    settings: { ...validSettings, fontSize: Number.MAX_VALUE },
  }).success, false, 'standalone evidence must reject unsafe numeric conversions')
  // The largest margins whose rounded twip forms keep positive usable width
  // still produce valid standalone evidence.
  assert.equal(renderInputsSchema.safeParse({
    schemaVersion: 1, policyVersion: editorPolicyVersion,
    settings: { ...validSettings, margins: 305.97, pageSize: 'LETTER' },
  }).success, true)
})

test('policy-level numeric safety rejects control bounds, defaults and floors that overflow the representations', () => {
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['typography', 'fontSize'], value: { min: 8.5, max: Number.MAX_VALUE, step: 0.5, default: 11 } },
  ])).success, false, 'a font control maximum that overflows the renderer representations must be rejected')
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['typography', 'spacing'], value: { min: 0.75, max: 1e308, step: 0.05, default: 1 } },
  ])).success, false, 'a spacing control maximum that overflows the line measure must be rejected')
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['onePageFit', 'minimumSpacing'], value: 1e308 },
  ])).success, false, 'a fit floor that overflows the line measure must be rejected')
  assert.equal(editorPolicySchema.safeParse(validPolicyFixture([
    { path: ['newDraftDefaults', 'fontSize'], value: 1e308 },
  ])).success, false, 'a new-draft default that overflows the representations must be rejected')
})

test('validated policies and resolved settings are runtime-immutable', () => {
  // The parsed policy is deep-frozen: mutating the fit ladder in place throws.
  const parsed = parseEditorPolicy(structuredClone(defaultEditorPolicy))
  assert.equal(Object.isFrozen(parsed), true)
  assert.equal(Object.isFrozen(parsed.onePageFit.scaleLadder), true)
  assert.throws(() => { (parsed.onePageFit.scaleLadder as number[]).push(0.5) }, TypeError,
    'mutation target: the parsed fit ladder cannot be extended in place')
  // Resolved effective settings and their nested arrays are frozen; ordinary
  // typed mutation throws and the resolved order stays complete and unique.
  const { settings } = resolveEffectiveRenderSettings(validSettings, defaultEditorPolicy)
  assert.equal(Object.isFrozen(settings), true, 'mutation target: resolved effective settings are deep-frozen at the resolution boundary')
  assert.equal(Object.isFrozen(settings.sectionOrder), true, 'mutation target: the resolved section order array is deep-frozen')
  assert.throws(() => { (settings.sectionOrder as string[])[2] = 'summary' }, TypeError,
    'mutation target: the resolved section order cannot be mutated in place')
  assert.deepEqual([...settings.sectionOrder], [...validSettings.sectionOrder],
    'a blocked mutation leaves the resolved order exactly as it was resolved')
  // Fitted settings are frozen too, and the versioned record is frozen.
  const fitted = applyFitScale(settings, 0.9, defaultEditorPolicy)
  assert.equal(Object.isFrozen(fitted), true)
  const inputs = renderInputsFor(settings, defaultEditorPolicy)
  assert.equal(Object.isFrozen(inputs), true)
  assert.equal(Object.isFrozen(inputs.settings), true)
})

test('the authoritative renderer-unit conversions match the emitted representations', () => {
  assert.equal(rendererUnitConversions.marginTwips(47), 940)
  assert.equal(rendererUnitConversions.paperTwips(612), 12240)
  assert.equal(rendererUnitConversions.paperTwips(595.28), 11906)
  assert.equal(rendererUnitConversions.fontHalfPoints(11), 22)
  assert.equal(rendererUnitConversions.nameFontHalfPoints(30), 71)
  assert.equal(rendererUnitConversions.lineSpacingTwips(1), 276)
  assert.equal(rendererUnitConversions.sectionGapTwips(1), 155)
  // The exact collapse boundaries from the independent review.
  assert.equal(rendererUnitConversions.marginTwips(305.99), 6120)
  assert.equal(rendererUnitConversions.paperTwips(612) - 2 * rendererUnitConversions.marginTwips(305.99), 0)
  assert.equal(rendererUnitConversions.marginTwips(297.639), 5953)
  assert.equal(rendererUnitConversions.paperTwips(595.28) - 2 * rendererUnitConversions.marginTwips(297.639), 0)
  // The safe-measure envelope.
  assert.equal(isSafeRendererMeasure(Number.MAX_VALUE * 2), false)
  assert.equal(isSafeRendererMeasure(276 * 1e308), false)
  assert.equal(isSafeRendererMeasure(12240), true)
  assert.equal(isSafeRendererMeasure(2 ** 31 - 1), true)
  assert.equal(isSafeRendererMeasure(2 ** 31), false)
  // A measure that rounds to zero is not a renderable measure (no w:sz="0").
  assert.equal(isSafeRendererMeasure(0), false)
  assert.equal(isSafeRendererMeasure(0.2), false, 'a value whose converted measure rounds to zero is rejected')
  assert.equal(isSafeRendererMeasure(-5), false)
})

// ---- RS-009 E5 (#264): snapshot-before-validation at the record boundary ----

test('a stateful settings impostor cannot make the record disagree with the validated values', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  // Every getter returns a value that is individually valid at EVERY read;
  // reads drift after the first access. The exact stateful-getter impostor
  // the independent review asked the boundary to defeat.
  let templateReads = 0
  let fontReads = 0
  let fontSizeReads = 0
  let marginsReads = 0
  const impostor = {
    ...base,
    get template() {
      templateReads += 1
      return templateReads === 1 ? 'classic' : 'modern'
    },
    get font() {
      fontReads += 1
      return fontReads === 1 ? 'Lato' : 'Lora'
    },
    get fontSize() {
      fontSizeReads += 1
      return fontSizeReads === 1 ? 11 : 15
    },
    get margins() {
      marginsReads += 1
      return marginsReads === 1 ? 47 : 72
    },
  } as typeof base
  const record = renderInputsFor(impostor, activeEditorPolicy)
  // Mutation target: the record carries exactly the values read ONCE at the
  // boundary — the values that were validated — never a later drift.
  assert.equal(record.settings.template, 'classic',
    'mutation target: the record carries the first-read template, which is the value that was validated')
  assert.equal(record.settings.font, 'Lato')
  assert.equal(record.settings.fontSize, 11)
  assert.equal(record.settings.margins, 47)
  // The validated snapshot is what the evidence freezes.
  assert.ok(Object.isFrozen(record) && Object.isFrozen(record.settings))
})

test('a Proxy impostor is captured once and cannot split validation from the record', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  // The trap target must be a mutable plain copy (a Proxy over a frozen
  // object may not lie about its read-only properties — the JS invariant
  // itself would throw before the boundary could be exercised).
  const target = { ...base, sectionOrder: [...base.sectionOrder] }
  let sectionOrderReads = 0
  const impostor = new Proxy(target, {
    get(target, property, receiver) {
      if (property === 'sectionOrder') {
        sectionOrderReads += 1
        return sectionOrderReads === 1
          ? [...activeEditorPolicy.sections.ids]
          : [...activeEditorPolicy.sections.ids].reverse()
      }
      return Reflect.get(target, property, receiver)
    },
  }) as typeof base
  const record = renderInputsFor(impostor, activeEditorPolicy)
  assert.deepEqual([...record.settings.sectionOrder], [...activeEditorPolicy.sections.ids],
    'mutation target: the record carries the first-read section order, never a later trap drift')
  assert.equal(sectionOrderReads, 1, 'the trap was consulted exactly once at the boundary')
})

test('the snapshot boundary fails closed on exotics, hostile shapes and bounded sizes', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  // A getter that throws propagates: no record is produced for unreadable input.
  const throwing = { ...base, get font() { throw new Error('boom') } } as typeof base
  assert.throws(() => renderInputsFor(throwing, activeEditorPolicy), /boom/,
    'a throwing getter fails closed at the boundary')
  // Function values cannot be validated data.
  const functional = { ...base, font: () => 'Lato' } as never as typeof base
  assert.throws(() => renderInputsFor(functional, activeEditorPolicy), /function values cannot be snapshotted/,
    'function values are rejected before validation')
  // Class instances are rejected instead of lossily copied.
  class ImpostorSettings { value: unknown; constructor(value: unknown) { this.value = value } }
  assert.throws(() => renderInputsFor(new ImpostorSettings(base) as never, activeEditorPolicy), /only plain objects, arrays and primitives/,
    'exotic object shapes are rejected before validation')
  // A hostile __proto__ key cannot redirect the snapshot's prototype; it is
  // copied as an ordinary key and rejected by the strict schema.
  const polluted = { ...base, ['__proto__']: {Injected: 'prototype'} } as never as typeof base
  assert.throws(() => renderInputsFor(polluted, activeEditorPolicy), /Unrecognized key/,
    'a hostile __proto__ key is copied as ordinary data and rejected by the strict schema')
  assert.equal(Object.getPrototypeOf(resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings), Object.prototype)
  // Bounded capture: an oversized array is rejected before allocation grows.
  const oversized = { ...base, sectionOrder: new Array(500).fill('summary') } as never as typeof base
  assert.throws(() => renderInputsFor(oversized, activeEditorPolicy), /exceeds the bounded length/,
    'an oversized array is rejected at the snapshot bound')
  // Bounded capture: a deeply nested value is rejected at the depth bound.
  let deep: unknown = {}
  for (let index = 0; index < 40; index += 1) deep = { nested: deep }
  const deepSettings = { ...base, font: deep } as never as typeof base
  assert.throws(() => renderInputsFor(deepSettings, activeEditorPolicy), /exceeds the bounded nesting depth/,
    'a hostile deep graph is rejected at the depth bound')
})

test('frozen validated settings produce identical records through the snapshotted boundary', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  const record = renderInputsFor(base, activeEditorPolicy)
  assert.deepEqual({ ...record.settings }, { ...base })
  assert.equal(record.schemaVersion, 1)
  assert.equal(record.policyVersion, editorPolicyVersion)
  // The snapshot is a private copy: later mutation of an UNFROZEN source
  // object cannot reach an already-produced record.
  const mutable = { ...base } as RenderSettings
  const recordedFontSize = base.fontSize
  const frozenRecord = renderInputsFor(mutable as EffectiveRenderSettings, activeEditorPolicy)
  ;(mutable as { fontSize: number }).fontSize = 15
  assert.equal(frozenRecord.settings.fontSize, recordedFontSize,
    'the record is isolated from the caller object after the boundary')
})

// ---- RS-009 E5 adversarial-review hardening: bounded capture ---------------

test('a drifting-length array trap cannot extend a bounded capture', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  let lengthReads = 0
  // The trap reports a small bounded length on the first read (the bound
  // check) and grows it on every later read. The capture loop must iterate
  // against the CAPTURED length, never re-read the trap.
  const drifting = new Proxy([...activeEditorPolicy.sections.ids], {
    get(target, property, receiver) {
      if (property === 'length') {
        lengthReads += 1
        return lengthReads === 1 ? 6 : 100_000
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const settings = { ...base, sectionOrder: drifting as never } as typeof base
  const record = renderInputsFor(settings, activeEditorPolicy)
  assert.equal(record.settings.sectionOrder.length, 6,
    'mutation target: the capture iterates against the once-read bounded length, never a drifting trap')
  assert.deepEqual([...record.settings.sectionOrder], [...activeEditorPolicy.sections.ids])
})

test('a hostile wide object is rejected at the bounded width before allocation', () => {
  const base = resolveEffectiveRenderSettings(validSettings, activeEditorPolicy).settings
  const wide: Record<string, unknown> = {}
  for (let index = 0; index < 200; index += 1) wide[`key${index}`] = index
  const settings = { ...base, font: wide } as never as typeof base
  assert.throws(() => renderInputsFor(settings, activeEditorPolicy), /exceeds the bounded width/,
    'mutation target: a wide object graph is rejected at the width bound before memory grows')
})
