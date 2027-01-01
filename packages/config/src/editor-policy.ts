import { z } from 'zod'
import { componentVersion } from './versions.ts'

// RS-009 owns the editor policy semantics: template and font catalog, paper
// sizes, layout defaults, typography, spacing, margins and one-page fit bounds
// (docs/v1.0/CONFIGURATION-COVERAGE.md#rs-009). RS-003 owns schema
// integration; the runtime publication wiring (settings section, operator
// governance and reader projection) is a later, separately reviewed checkpoint
// that must not proceed while the commercial track owns shared publication
// files. Until that wiring exists, the code-registered policy below is the
// single authoritative source consumed through this contract, per
// RS-003 ("Keep technical defaults in the typed schema or validated V1.0
// seed"; "Test fixtures can supply validated policies to exercise consumers
// before production publication").
//
// Validation boundaries owned by this contract (RS-009 E1 remediation):
//   1. Stored candidate preferences (`SavedRenderSettings`): the candidate's
//      own saved layout choices, preserved verbatim in draft storage. They are
//      never schema-validated here; malformed, missing, null, unsupported or
//      out-of-bounds values are recovered field-by-field by
//      `resolveEffectiveRenderSettings` and never silently rewritten.
//   2. Validated editor policy (`editorPolicySchema`): the trusted boundary
//      every consumed policy must pass, including cross-field geometry for
//      every supported paper-size and margin combination and a bounded
//      adaptive-fit ladder.
//   3. Renderer-safe effective settings (`EffectiveRenderSettings`): complete,
//      validated inputs produced only by `resolveEffectiveRenderSettings` and
//      transformed only by `applyFitScale`. Rendering may consume nothing else.
//   4. Versioned rendering evidence (`renderInputsSchema`): the render-input
//      record for one rendering execution; it must equal the effective inputs
//      that produced the emitted bytes (`renderInputsFor`), never a normalized
//      approximation of them.

// Code-registered V1.0 editor capabilities. The schema references only these
// identifiers; deferred or unknown editor capabilities are rejected.
export const editorTemplateIds = ['classic', 'modern'] as const
export type EditorTemplateId = (typeof editorTemplateIds)[number]
export const editorFontFamilies = ['Lato', 'Lora'] as const
export type EditorFontFamily = (typeof editorFontFamilies)[number]
export const editorPaperSizeIds = ['A4', 'LETTER'] as const
export type EditorPaperSizeId = (typeof editorPaperSizeIds)[number]
export const editorSectionIds = ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] as const
export type EditorSectionId = (typeof editorSectionIds)[number]

export const editorPolicyVersion = 'editor-policy.1'
export const editorRenderInputsSchemaVersion = 1

// Physical paper dimensions in PDF points. These are the renderer-geometry
// facts behind cross-field policy validation: the registered margins must
// leave a positive usable area on every supported paper size. A4 is the ISO
// 210 mm x 297 mm sheet (595.28 x 841.89 pt); US Letter is 8.5 in x 11 in
// (612 x 792 pt).
export const editorPaperDimensions = {
  A4: { width: 595.28, height: 841.89 },
  LETTER: { width: 612, height: 792 },
} as const satisfies Record<EditorPaperSizeId, { width: number; height: number }>

// Technical safety limit for adaptive one-page fitting: the maximum number of
// scale rungs a validated policy may ask the renderer to attempt for a single
// preview or export. This is not commercial policy — it bounds renderer work
// per rendering attempt. The qualified ladder uses 6 rungs; the limit leaves
// room for finer-grained ladders while capping one adaptive-fit attempt at 32
// PDF generations.
export const maxFitScaleRungs = 32

function unique<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length
}

function isPermutation(candidate: readonly string[], reference: readonly string[]): boolean {
  return candidate.length === reference.length && unique(candidate) && reference.every((id) => candidate.includes(id))
}

const positiveNumber = z.number().finite().positive()

// A bounded numeric control: the editor renders it as a stepped input and every
// restored value is clamped into [min, max]. `step` is a control affordance,
// not a validity constraint, so restored values are never re-snapped.
const boundedControlSchema = z.strictObject({
  min: positiveNumber,
  max: positiveNumber,
  step: positiveNumber,
  default: positiveNumber,
}).superRefine((control, ctx) => {
  if (control.min >= control.max) {
    ctx.addIssue({ code: 'custom', path: ['max'], message: 'Control maximum must exceed its minimum' })
  }
  if (control.default < control.min || control.default > control.max) {
    ctx.addIssue({ code: 'custom', path: ['default'], message: 'Control default lies outside its bounds' })
  }
  if (control.max - control.min < control.step) {
    ctx.addIssue({ code: 'custom', path: ['step'], message: 'Control step exceeds its range' })
  }
})
export type BoundedControl = z.output<typeof boundedControlSchema>

const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).max(maxFitScaleRungs).superRefine((ladder, ctx) => {
  if (ladder[0] !== 1) {
    ctx.addIssue({ code: 'custom', path: [0], message: 'Fit scale ladder must start at the unmodified 1.0 scale' })
  }
  for (let index = 1; index < ladder.length; index += 1) {
    if (ladder[index] >= ladder[index - 1]) {
      ctx.addIssue({ code: 'custom', path: [index], message: 'Fit scale ladder must strictly decrease' })
    }
  }
})

export const editorPolicySchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: componentVersion,
  catalog: z.strictObject({
    templates: z.array(z.enum(editorTemplateIds)).min(1).refine(unique, 'Template catalog contains duplicates'),
    fonts: z.array(z.enum(editorFontFamilies)).min(1).refine(unique, 'Font catalog contains duplicates'),
    paperSizes: z.array(z.enum(editorPaperSizeIds)).min(1).refine(unique, 'Paper size catalog contains duplicates'),
  }),
  typography: z.strictObject({
    fontSize: boundedControlSchema,
    margins: boundedControlSchema,
    spacing: boundedControlSchema,
  }),
  onePageFit: z.strictObject({
    scaleLadder: scaleLadderSchema,
    minimumFontSize: positiveNumber,
    minimumMargins: positiveNumber,
    minimumSpacing: positiveNumber,
  }),
  sections: z.strictObject({
    ids: z.array(z.enum(editorSectionIds)).refine((ids) => isPermutation(ids, editorSectionIds),
      'Section registry must be a permutation of the registered V1.0 sections'),
    defaultOrder: z.array(z.enum(editorSectionIds)).refine((order) => isPermutation(order, editorSectionIds),
      'Default section order must be a permutation of the registered V1.0 sections'),
  }),
  newDraftDefaults: z.strictObject({
    template: z.enum(editorTemplateIds),
    font: z.enum(editorFontFamilies),
    pageSize: z.enum(editorPaperSizeIds),
    fontSize: positiveNumber,
    margins: positiveNumber,
    spacing: positiveNumber,
    sectionOrder: z.array(z.enum(editorSectionIds)).refine((order) => isPermutation(order, editorSectionIds),
      'New-draft section order must be a permutation of the registered V1.0 sections'),
  }),
}).superRefine((policy, ctx) => {
  const fitFloorKeys: Array<['minimumFontSize' | 'minimumMargins' | 'minimumSpacing', 'fontSize' | 'margins' | 'spacing', string]> = [
    ['minimumFontSize', 'fontSize', 'onePageFit.minimumFontSize'],
    ['minimumMargins', 'margins', 'onePageFit.minimumMargins'],
    ['minimumSpacing', 'spacing', 'onePageFit.minimumSpacing'],
  ]
  for (const [fitKey, controlKey, path] of fitFloorKeys) {
    const control = policy.typography[controlKey]
    const floor = policy.onePageFit[fitKey]
    if (floor < control.min || floor > control.max) {
      ctx.addIssue({
        code: 'custom',
        path: [path],
        message: `One-page fit floor must stay within the ${controlKey} control bounds [${control.min}, ${control.max}]`,
      })
    }
  }
  if (!isPermutation(policy.sections.defaultOrder, policy.sections.ids)) {
    ctx.addIssue({
      code: 'custom',
      path: ['sections', 'defaultOrder'],
      message: 'Default section order must be a permutation of the section registry',
    })
  }
  const defaults = policy.newDraftDefaults
  if (!policy.catalog.templates.includes(defaults.template)) {
    ctx.addIssue({ code: 'custom', path: ['newDraftDefaults', 'template'], message: 'New-draft template is not in the catalog' })
  }
  if (!policy.catalog.fonts.includes(defaults.font)) {
    ctx.addIssue({ code: 'custom', path: ['newDraftDefaults', 'font'], message: 'New-draft font is not in the catalog' })
  }
  if (!policy.catalog.paperSizes.includes(defaults.pageSize)) {
    ctx.addIssue({ code: 'custom', path: ['newDraftDefaults', 'pageSize'], message: 'New-draft paper size is not in the catalog' })
  }
  for (const [key, control] of [['fontSize', policy.typography.fontSize], ['margins', policy.typography.margins], ['spacing', policy.typography.spacing]] as const) {
    if (defaults[key] < control.min || defaults[key] > control.max) {
      ctx.addIssue({ code: 'custom', path: ['newDraftDefaults', key], message: `New-draft ${key} lies outside its control bounds` })
    }
  }
  if (!isPermutation(defaults.sectionOrder, policy.sections.ids)) {
    ctx.addIssue({ code: 'custom', path: ['newDraftDefaults', 'sectionOrder'], message: 'New-draft section order must cover the section registry' })
  }
  // Cross-field geometry: every supported paper-size and margin combination
  // must keep a positive usable rendering area. The worst case is the margin
  // control's maximum, because restored and explicit values are clamped into
  // [min, max] before rendering; a policy whose maximum margins do not fit a
  // registered sheet would let effective settings collapse the page to a
  // zero-or-negative content area.
  for (const paperSize of policy.catalog.paperSizes) {
    const dimensions = editorPaperDimensions[paperSize]
    const usableWidth = dimensions.width - 2 * policy.typography.margins.max
    const usableHeight = dimensions.height - 2 * policy.typography.margins.max
    if (usableWidth <= 0 || usableHeight <= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['typography', 'margins', 'max'],
        message: `Margin maximum ${policy.typography.margins.max}pt leaves a non-positive usable area on ${paperSize} (${usableWidth}pt x ${usableHeight}pt); every registered paper size must keep positive usable dimensions`,
      })
    }
  }
})
export type EditorPolicy = z.output<typeof editorPolicySchema>

// The stored candidate choices for one resume document, exactly as saved:
// a plain object with the render-settings field names whose values may be
// missing, malformed, unregistered, out-of-bounds or from an older policy, or
// `null` when nothing was saved. The field names match the existing
// stored-draft shape (including `pageSize`) so already-saved drafts remain
// compatible without migration. These values are recoverable input, never
// renderer input: only `resolveEffectiveRenderSettings` decides what reaches
// the renderer, and nothing in this contract rewrites them in storage.
export type SavedRenderSettings = Partial<Record<RenderSettingsField, unknown>> | null

// Renderer-safe effective render settings. Nominal-typed so only
// `resolveEffectiveRenderSettings` (recovery against a validated policy) and
// `applyFitScale` (policy-floored scaling of already-effective settings) can
// produce them; unvalidated stored preferences are not assignable.
declare const effectiveRenderSettingsBrand: unique symbol
export type EffectiveRenderSettings = RenderSettings & { readonly [effectiveRenderSettingsBrand]: true }

// Complete, validated settings values. The schema is the renderer-safety
// layer: identifiers must be registered, typography must be finite and
// positive, and the section order must be a complete, unique permutation of
// the V1.0 registry so no candidate content can be silently dropped by a
// duplicated or incomplete order.
const positiveFiniteNumber = z.number().finite().positive()
export const renderSettingsSchema = z.strictObject({
  template: z.enum(editorTemplateIds),
  font: z.enum(editorFontFamilies),
  fontSize: positiveFiniteNumber,
  margins: positiveFiniteNumber,
  spacing: positiveFiniteNumber,
  pageSize: z.enum(editorPaperSizeIds),
  sectionOrder: z.array(z.enum(editorSectionIds)).refine((order) => isPermutation(order, editorSectionIds),
    'Effective section order must be a complete, unique permutation of the registered V1.0 sections'),
})
export type RenderSettings = z.output<typeof renderSettingsSchema>

// Versioned render inputs shared by the browser preview and, where applicable,
// backend delivery (RS-009: "Use the same versioned render inputs in browser
// preview and backend delivery where applicable"). The record must be the
// authoritative input of the emitted artifact, not a normalized approximation.
export const renderInputsSchema = z.strictObject({
  schemaVersion: z.literal(editorRenderInputsSchemaVersion),
  policyVersion: componentVersion,
  settings: renderSettingsSchema,
})
export type RenderInputs = z.output<typeof renderInputsSchema>

export const renderSettingsFields = ['template', 'font', 'pageSize', 'fontSize', 'margins', 'spacing', 'sectionOrder'] as const
export type RenderSettingsField = (typeof renderSettingsFields)[number]
export const renderSettingsAdjustmentReasons = ['unregistered', 'out-of-bounds', 'malformed'] as const
export type RenderSettingsAdjustmentReason = (typeof renderSettingsAdjustmentReasons)[number]

// Recoverable metadata validation findings: what was adjusted while producing
// effective settings from the candidate's saved preferences, and why. The
// findings never modify the saved preferences or historical snapshots; they
// exist so recovery is observable and testable (surfacing them in the editor
// UI is future RS-008/RS-009 work).
export const renderSettingsAdjustmentSchema = z.strictObject({
  field: z.enum(renderSettingsFields),
  reason: z.enum(renderSettingsAdjustmentReasons),
  from: z.string(),
  to: z.string(),
})
export type RenderSettingsAdjustment = z.output<typeof renderSettingsAdjustmentSchema>

export type EffectiveRenderSettingsResolution = {
  settings: EffectiveRenderSettings
  adjustments: readonly RenderSettingsAdjustment[]
}

function describeValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined) return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function catalogChoice<Candidate extends string>(
  value: unknown, catalog: readonly Candidate[], fallback: Candidate, field: RenderSettingsField,
): { value: Candidate; adjustment?: RenderSettingsAdjustment } {
  if (typeof value === 'string' && (catalog as readonly string[]).includes(value)) return { value: value as Candidate }
  const reason: RenderSettingsAdjustmentReason = typeof value === 'string' ? 'unregistered' : 'malformed'
  const fallbackAdjustment: RenderSettingsAdjustment = { field, reason, from: describeValue(value), to: fallback }
  return { value: fallback, adjustment: fallbackAdjustment }
}

function boundedNumber(value: unknown, control: BoundedControl, field: RenderSettingsField): { value: number; adjustment?: RenderSettingsAdjustment } {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { value: control.default, adjustment: { field, reason: 'malformed', from: describeValue(value), to: String(control.default) } }
  }
  if (value < control.min) return { value: control.min, adjustment: { field, reason: 'out-of-bounds', from: describeValue(value), to: String(control.min) } }
  if (value > control.max) return { value: control.max, adjustment: { field, reason: 'out-of-bounds', from: describeValue(value), to: String(control.max) } }
  return { value }
}

function recoveredOrder(value: unknown, policy: EditorPolicy): { value: EditorSectionId[]; adjustment?: RenderSettingsAdjustment } {
  const isValid = Array.isArray(value) && value.every((id) => typeof id === 'string') && isPermutation(value as string[], policy.sections.ids)
  if (isValid) return { value: [...(value as EditorSectionId[])] }
  return {
    value: [...policy.sections.defaultOrder],
    adjustment: { field: 'sectionOrder', reason: 'malformed', from: describeValue(value), to: describeValue(policy.sections.defaultOrder) },
  }
}

/**
 * Resolve the renderer-safe effective render settings for one rendering
 * attempt from the candidate's saved layout preferences. Content is never
 * modified and the saved preferences are never rewritten: an unregistered or
 * malformed value falls back to the policy's new-draft default for that field,
 * numeric values are clamped into the registered bounds, and an invalid
 * section order resets to the registered default order — a complete, unique
 * permutation, so no candidate content can be silently dropped. Each applied
 * fallback is reported as a recoverable adjustment. Valid input is returned
 * unchanged with zero adjustments, and the result is always a fixed point
 * (resolving twice yields the same settings).
 */
export function resolveEffectiveRenderSettings(input: SavedRenderSettings | unknown, policy: EditorPolicy): EffectiveRenderSettingsResolution {
  const source = (typeof input === 'object' && input !== null && !Array.isArray(input)) ? input as Record<string, unknown> : {}
  const adjustments: RenderSettingsAdjustment[] = []
  const collect = <T>(result: { value: T; adjustment?: RenderSettingsAdjustment }): T => {
    if (result.adjustment) adjustments.push(result.adjustment)
    return result.value
  }
  const settings = {
    template: collect(catalogChoice(source.template, policy.catalog.templates, policy.newDraftDefaults.template, 'template')),
    font: collect(catalogChoice(source.font, policy.catalog.fonts, policy.newDraftDefaults.font, 'font')),
    pageSize: collect(catalogChoice(source.pageSize, policy.catalog.paperSizes, policy.newDraftDefaults.pageSize, 'pageSize')),
    fontSize: collect(boundedNumber(source.fontSize, policy.typography.fontSize, 'fontSize')),
    margins: collect(boundedNumber(source.margins, policy.typography.margins, 'margins')),
    spacing: collect(boundedNumber(source.spacing, policy.typography.spacing, 'spacing')),
    sectionOrder: collect(recoveredOrder(source.sectionOrder, policy)),
  } as EffectiveRenderSettings
  // Invariant: effective render inputs are renderer-safe by construction.
  // The parse is the static safety layer; the assertive check below adds the
  // policy-relative bounds, catalog membership, section completeness and
  // geometry that a static schema cannot know.
  renderSettingsSchema.parse(settings)
  assertRendererSafeSettings(settings, policy)
  return { settings, adjustments }
}

/**
 * Assert that effective settings are safe to render under the given validated
 * policy: identifiers registered in the policy catalog, typography within the
 * policy's control bounds, a complete unique section order over the policy's
 * registry, and a positive usable area for the settings' paper size and
 * margins. Throws `RangeError` on violation; a validated policy plus
 * `resolveEffectiveRenderSettings` can never produce a violation, so a throw
 * indicates a programming error rather than a recoverable draft.
 */
export function assertRendererSafeSettings(settings: EffectiveRenderSettings, policy: EditorPolicy): void {
  const violations: string[] = []
  if (!policy.catalog.templates.includes(settings.template)) violations.push(`template ${settings.template} is not in the policy catalog`)
  if (!policy.catalog.fonts.includes(settings.font)) violations.push(`font ${settings.font} is not in the policy catalog`)
  if (!policy.catalog.paperSizes.includes(settings.pageSize)) violations.push(`pageSize ${settings.pageSize} is not in the policy catalog`)
  for (const [key, control] of [['fontSize', policy.typography.fontSize], ['margins', policy.typography.margins], ['spacing', policy.typography.spacing]] as const) {
    const value = settings[key]
    if (!(typeof value === 'number' && Number.isFinite(value) && value >= control.min && value <= control.max)) {
      violations.push(`${key} ${String(value)} lies outside the control bounds [${control.min}, ${control.max}]`)
    }
  }
  if (!isPermutation(settings.sectionOrder, policy.sections.ids)) {
    violations.push('sectionOrder is not a complete, unique permutation of the policy section registry')
  }
  const dimensions = editorPaperDimensions[settings.pageSize]
  if (dimensions) {
    const usableWidth = dimensions.width - 2 * settings.margins
    const usableHeight = dimensions.height - 2 * settings.margins
    if (usableWidth <= 0 || usableHeight <= 0) {
      violations.push(`margins ${settings.margins}pt leave a non-positive usable area (${usableWidth}pt x ${usableHeight}pt) on ${settings.pageSize}`)
    }
  }
  if (violations.length > 0) {
    throw new RangeError(`Unsafe effective render settings: ${violations.join('; ')}`)
  }
}

/**
 * One-page fitting floors and scaling are policy values; this is the
 * deterministic arithmetic applied to already-effective settings. The result
 * stays within the policy's validated control bounds because the fit floors
 * are schema-bound to those bounds, so the fitted settings remain
 * renderer-safe without re-resolution.
 */
export function applyFitScale(settings: EffectiveRenderSettings, scale: number, policy: EditorPolicy): EffectiveRenderSettings {
  if (scale === 1) return settings
  if (!(typeof scale === 'number' && Number.isFinite(scale) && scale > 0 && scale <= 1)) {
    throw new RangeError(`Fit scale must be a finite value in (0, 1], received ${String(scale)}`)
  }
  const fitted = {
    ...settings,
    fontSize: Math.min(settings.fontSize,
      Math.max(policy.onePageFit.minimumFontSize, Math.round(settings.fontSize * scale * 10) / 10)),
    margins: Math.min(settings.margins,
      Math.max(policy.onePageFit.minimumMargins, Math.round(settings.margins * scale))),
    spacing: Math.min(settings.spacing,
      Math.max(policy.onePageFit.minimumSpacing, settings.spacing * scale)),
  } as EffectiveRenderSettings
  assertRendererSafeSettings(fitted, policy)
  return fitted
}

/**
 * The versioned render-input record for one rendering execution. The settings
 * must be the authoritative effective inputs of the emitted artifact — the
 * exact settings passed to the selected generation attempt. The record is
 * validated, not normalized: unsafe settings throw instead of being silently
 * corrected, because a record that disagrees with the generated bytes is a
 * correctness defect (recorded render-input evidence, RS-009; authoritative
 * backend export validation remains RS-017).
 */
export function renderInputsFor(settings: EffectiveRenderSettings, policy: EditorPolicy): RenderInputs {
  // The record boundary validates rather than normalizes: settings outside
  // the policy bounds, a duplicated or incomplete section order, or unsafe
  // geometry throw instead of being silently corrected, because a record that
  // disagrees with the generated bytes is a correctness defect.
  assertRendererSafeSettings(settings, policy)
  return renderInputsSchema.parse({
    schemaVersion: editorRenderInputsSchemaVersion,
    policyVersion: policy.version,
    settings,
  })
}

/**
 * Validate a policy at the trusted boundary where rendering consumes it. A
 * policy that reaches the renderer must pass the full schema, including
 * cross-field geometry for every registered paper size and the bounded fit
 * ladder; consumption of an unvalidated policy object is a programming error.
 */
export function parseEditorPolicy(policy: unknown): EditorPolicy {
  return editorPolicySchema.parse(policy)
}

// The code-registered V1.0 editor policy. These values reproduce the qualified
// prototype behavior exactly (templates, fonts, paper sizes, control bounds,
// defaults and one-page fit floors) and are the single authoritative source
// consumed by the editor controls, the browser preview and future shared
// document rendering. The schema validates this instance at the trusted
// consumption boundary below; runtime publication replaces the consumed
// instance, not the contract, in a later reviewed checkpoint.
export const defaultEditorPolicy: EditorPolicy = {
  schemaVersion: 1,
  version: editorPolicyVersion,
  catalog: {
    templates: [...editorTemplateIds],
    fonts: [...editorFontFamilies],
    // Presentation order follows the qualified prototype controls (US Letter first).
    paperSizes: ['LETTER', 'A4'],
  },
  typography: {
    fontSize: { min: 8.5, max: 15, step: 0.5, default: 11 },
    margins: { min: 24, max: 72, step: 1, default: 47 },
    spacing: { min: 0.75, max: 1.45, step: 0.05, default: 1 },
  },
  onePageFit: {
    scaleLadder: [1, 0.94, 0.88, 0.82, 0.75, 0.68],
    minimumFontSize: 8.5,
    minimumMargins: 24,
    minimumSpacing: 0.78,
  },
  sections: {
    ids: [...editorSectionIds],
    defaultOrder: [...editorSectionIds],
  },
  newDraftDefaults: {
    template: 'classic',
    font: 'Lato',
    pageSize: 'LETTER',
    fontSize: 11,
    margins: 47,
    spacing: 1,
    sectionOrder: [...editorSectionIds],
  },
}

/**
 * The validated policy instance the prototype consumes: the code-registered
 * policy after `parseEditorPolicy`. Every prototype consumer (editor controls,
 * restore recovery, preview and export rendering) reads this instance so a
 * schema-invalid policy fails loudly at the consumption boundary instead of
 * rendering with unsafe values.
 */
export const activeEditorPolicy: EditorPolicy = parseEditorPolicy(defaultEditorPolicy)
