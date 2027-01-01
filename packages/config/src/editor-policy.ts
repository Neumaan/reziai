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

const scaleLadderSchema = z.array(z.number().finite().positive().max(1)).min(1).superRefine((ladder, ctx) => {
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
})
export type EditorPolicy = z.output<typeof editorPolicySchema>

// The stored candidate choices for one resume document. The field names match
// the existing stored-draft shape (including `pageSize`) so already-saved
// drafts remain schema-compatible without migration.
export const renderSettingsSchema = z.strictObject({
  template: z.enum(editorTemplateIds),
  font: z.enum(editorFontFamilies),
  fontSize: z.number().finite(),
  margins: z.number().finite(),
  spacing: z.number().finite(),
  pageSize: z.enum(editorPaperSizeIds),
  sectionOrder: z.array(z.enum(editorSectionIds)).min(1),
})
export type RenderSettings = z.output<typeof renderSettingsSchema>

// Versioned render inputs shared by the browser preview and, where applicable,
// backend delivery (RS-009: "Use the same versioned render inputs in browser
// preview and backend delivery where applicable").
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

export const renderSettingsAdjustmentSchema = z.strictObject({
  field: z.enum(renderSettingsFields),
  reason: z.enum(renderSettingsAdjustmentReasons),
  from: z.string(),
  to: z.string(),
})
export type RenderSettingsAdjustment = z.output<typeof renderSettingsAdjustmentSchema>

export type NormalizedRenderSettings = { settings: RenderSettings; adjustments: readonly RenderSettingsAdjustment[] }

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

function normalizedOrder(value: unknown, policy: EditorPolicy): { value: EditorSectionId[]; adjustment?: RenderSettingsAdjustment } {
  const isValid = Array.isArray(value) && value.every((id) => typeof id === 'string') && isPermutation(value as string[], policy.sections.ids)
  if (isValid) return { value: [...(value as EditorSectionId[])] }
  return {
    value: [...policy.sections.defaultOrder],
    adjustment: { field: 'sectionOrder', reason: 'malformed', from: describeValue(value), to: describeValue(policy.sections.defaultOrder) },
  }
}

/**
 * Deterministically reconcile restored render settings with the effective
 * editor policy. Candidate content is never modified: an unregistered or
 * malformed value falls back to the policy's new-draft default for that field,
 * numeric values are clamped into the registered bounds, and an invalid
 * section order resets to the registered default order. Valid input is
 * returned unchanged with zero adjustments, and the result is always a fixed
 * point (normalizing twice yields the same settings).
 */
export function normalizeRenderSettings(input: unknown, policy: EditorPolicy): NormalizedRenderSettings {
  const source = (typeof input === 'object' && input !== null && !Array.isArray(input)) ? input as Record<string, unknown> : {}
  const adjustments: RenderSettingsAdjustment[] = []
  const collect = <T>(result: { value: T; adjustment?: RenderSettingsAdjustment }): T => {
    if (result.adjustment) adjustments.push(result.adjustment)
    return result.value
  }
  const settings: RenderSettings = {
    template: collect(catalogChoice(source.template, policy.catalog.templates, policy.newDraftDefaults.template, 'template')),
    font: collect(catalogChoice(source.font, policy.catalog.fonts, policy.newDraftDefaults.font, 'font')),
    pageSize: collect(catalogChoice(source.pageSize, policy.catalog.paperSizes, policy.newDraftDefaults.pageSize, 'pageSize')),
    fontSize: collect(boundedNumber(source.fontSize, policy.typography.fontSize, 'fontSize')),
    margins: collect(boundedNumber(source.margins, policy.typography.margins, 'margins')),
    spacing: collect(boundedNumber(source.spacing, policy.typography.spacing, 'spacing')),
    sectionOrder: collect(normalizedOrder(source.sectionOrder, policy)),
  }
  return { settings, adjustments }
}

/**
 * The versioned render inputs for one rendering execution. The settings are
 * normalized against the given policy so a rendered artifact always records
 * the effective, validated inputs and the policy version that produced them.
 */
export function renderInputsFor(settings: unknown, policy: EditorPolicy): RenderInputs {
  return {
    schemaVersion: editorRenderInputsSchemaVersion,
    policyVersion: policy.version,
    settings: normalizeRenderSettings(settings, policy).settings,
  }
}

/**
 * The code-registered V1.0 editor policy. These values reproduce the qualified
 * prototype behavior exactly (templates, fonts, paper sizes, control bounds,
 * defaults and one-page fit floors) and are the single authoritative source
 * consumed by the editor controls, the browser preview and future shared
 * document rendering. editorPolicySchema validates this instance in the
 * package tests; runtime publication replaces the consumed instance, not the
 * contract, in a later reviewed checkpoint.
 */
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
