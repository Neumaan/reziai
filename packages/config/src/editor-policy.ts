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
//      every consumed policy must pass, including renderer-numeric safety for
//      every bound, default and fit floor, cross-field geometry for every
//      supported paper-size and margin combination in BOTH representations
//      (PDF points and converted twips), and a bounded adaptive-fit ladder.
//      Parsed policies are deep-frozen so validated bounds cannot be mutated
//      in place.
//   3. Renderer-safe effective settings (`EffectiveRenderSettings`): complete,
//      validated inputs produced only by `resolveEffectiveRenderSettings` and
//      transformed only by `applyFitScale`. Rendering may consume nothing else,
//      every renderer revalidates its input before generation, and resolved
//      settings are deep-frozen so ordinary typed mutation throws instead of
//      silently invalidating a validated object.
//   4. Versioned rendering evidence (`renderInputsSchema`): the render-input
//      record for one rendering execution; it must equal the effective inputs
//      that produced the emitted bytes (`renderInputsFor`), never a normalized
//      approximation of them, and it enforces the same representation-level
//      geometry and numeric safety standalone.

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

// The authoritative renderer-unit conversions. The Word export converts PDF
// points to OOXML twips (1pt = 20 twips) and half-points (1pt = 2 hp), and
// converts the spacing factor through the export's fixed reference measures
// (276 twips single-line reference, 155 twips section-gap reference). The
// geometry and numeric validation below and the generators in the prototype
// MUST share these exact conversions: a value may never pass validation while
// its converted form collapses or overflows in the emitted document (RS-009
// renderer-safe geometry remediation). Rounding is part of the contract — a
// margin whose rounded twip form leaves zero usable width is unsafe even when
// the unrounded point form stays barely positive.
export const rendererUnitConversions = {
  fontHalfPoints: (points: number): number => Math.round(points * 2),
  nameFontHalfPoints: (fontHalfPoints: number): number => Math.round(fontHalfPoints * 2.35),
  marginTwips: (points: number): number => Math.round(points * 20),
  paperTwips: (points: number): number => Math.round(points * 20),
  lineSpacingTwips: (spacing: number): number => Math.round(276 * spacing),
  sectionGapTwips: (spacing: number): number => Math.round(155 * spacing),
} as const

// Technical safety envelope for every converted renderer measure. The
// supported document representations serialize measures as integers: OOXML
// ST_TwipsMeasure/ST_HpsMeasure and the docx serializer write 32-bit integers,
// and every conversion result must therefore be a finite, safely-representable
// POSITIVE integer within the signed 32-bit range after rounding. A measure
// that rounds to zero is not a renderable measure (adversarial-review
// finding: a schema-valid hostile policy could previously emit w:sz="0" and
// w:line="0" — degenerate, invisible output). This is a technical bound
// justified by the representations themselves, not product policy: the policy
// control bounds stay far above it, and values like Number.MAX_VALUE (whose
// doubled form is Infinity) or 1e308 (whose line-spacing form overflows) must
// be rejected BEFORE generation instead of throwing inside the generator or
// emitting "Infinity" into the document XML.
export const maxRendererMeasure = 2 ** 31 - 1

export function isSafeRendererMeasure(value: number): boolean {
  if (!Number.isFinite(value)) return false
  const rounded = Math.round(value)
  // Renderer measures are magnitudes in this domain: they must survive
  // rounding as a positive, safely-representable 32-bit integer.
  return Number.isSafeInteger(rounded) && rounded >= 1 && rounded <= maxRendererMeasure
}

// Absolute renderer-safety violations for one settings value: numeric
// conversions that must stay safe integers, and paper geometry that must keep
// a strictly positive usable area in BOTH supported representations — PDF
// points as consumed by the browser renderer, and OOXML twips after the exact
// rounding the Word export performs. This predicate is representation-level
// (policy-independent) so the versioned render-input schema enforces the same
// guarantees for standalone evidence that runtime asserts enforce for live
// rendering.
export function rendererSafetyViolations(settings: RenderSettings): string[] {
  const violations: string[] = []
  const fontHalfPoints = rendererUnitConversions.fontHalfPoints(settings.fontSize)
  if (!isSafeRendererMeasure(fontHalfPoints)
    || !isSafeRendererMeasure(rendererUnitConversions.nameFontHalfPoints(fontHalfPoints))) {
    violations.push(`fontSize ${String(settings.fontSize)}pt does not convert to a safe renderer measure`)
  }
  if (!isSafeRendererMeasure(rendererUnitConversions.lineSpacingTwips(settings.spacing))
    || !isSafeRendererMeasure(rendererUnitConversions.sectionGapTwips(settings.spacing))) {
    violations.push(`spacing ${String(settings.spacing)} does not convert to a safe renderer measure`)
  }
  if (!isSafeRendererMeasure(rendererUnitConversions.marginTwips(settings.margins))) {
    violations.push(`margins ${String(settings.margins)}pt do not convert to a safe renderer measure`)
  }
  const dimensions = editorPaperDimensions[settings.pageSize]
  if (dimensions) {
    const usableWidthPt = dimensions.width - 2 * settings.margins
    const usableHeightPt = dimensions.height - 2 * settings.margins
    if (usableWidthPt <= 0 || usableHeightPt <= 0) {
      violations.push(`margins ${String(settings.margins)}pt leave a non-positive usable area (${usableWidthPt}pt x ${usableHeightPt}pt) on ${settings.pageSize}`)
    } else {
      const usableWidthTwips = rendererUnitConversions.paperTwips(dimensions.width) - 2 * rendererUnitConversions.marginTwips(settings.margins)
      const usableHeightTwips = rendererUnitConversions.paperTwips(dimensions.height) - 2 * rendererUnitConversions.marginTwips(settings.margins)
      if (usableWidthTwips <= 0 || usableHeightTwips <= 0) {
        violations.push(`margins ${String(settings.margins)}pt leave a non-positive usable area after twip conversion (${usableWidthTwips} x ${usableHeightTwips} twips) on ${settings.pageSize}`)
      }
    }
  }
  return violations
}

// Runtime immutability for validated contract objects. TypeScript nominal
// branding alone does not establish runtime immutability: a resolved section
// order or a parsed fit ladder must not be invalidatable through ordinary
// typed mutation. Validated policies, effective settings and versioned render
// inputs are deep-frozen at their production boundaries; every renderer
// additionally revalidates its input before generation, so an unfrozen
// impostor object is rejected at the boundary instead of silently corrupting
// the output (mutation in strict-mode modules throws on frozen objects).
export function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  for (const nested of Object.values(value as Record<string, unknown>)) {
    if (nested && typeof nested === 'object' && !Object.isFrozen(nested)) deepFreeze(nested)
  }
  Object.freeze(value)
  return value
}

// Snapshot-before-validation for boundaries that accept objects from outside
// the validated contract (RS-009 E5, independent-review follow-up #264:
// "snapshot-before-validation hardening for renderDocx and renderInputsFor").
// Nominal typing, branding and even an immediately preceding validation do not
// close the time-of-check-to-time-of-use gap on the CALLER's object: a
// stateful getter, a Proxy trap or a concurrent mutator can serve one value to
// the validator and a different value to the recorder or generator. This
// primitive closes the gap mechanically: it reads every own enumerable string
// property of the input EXACTLY ONCE into fresh plain objects and arrays, and
// the caller validates, records and generates from that private snapshot, so
// all consumers provably share the values that were actually validated.
//
// The snapshot is bounded and fail-closed (allocation-bounded execution):
//   - functions and symbols as values are rejected (they cannot be validated
//     data and would smuggle executable behavior through the boundary);
//   - only plain objects (Object.prototype or null prototype), arrays and
//     primitives are accepted — class instances, dates, maps and other exotic
//     shapes are rejected instead of lossily copied;
//   - node count, nesting depth and array length are bounded; a hostile
//     deep or wide input is rejected before it can exhaust memory;
//   - properties are defined with defineProperty semantics, so a hostile
//     `__proto__` key cannot redirect the copy's prototype (it is copied as
//     an ordinary own property, where strict schemas reject it);
//   - a getter that throws propagates the throw — the boundary fails closed.
export type ValidationSnapshotBounds = {
  maxNodes: number
  maxDepth: number
  maxArrayLength: number
}

// Technical safety bounds for snapshotting one render-settings-shaped value
// (seven scalar fields plus one bounded section-order array). These are not
// product policy: they bound the capture cost of one validation boundary.
export const renderSettingsSnapshotBounds: ValidationSnapshotBounds = {
  maxNodes: 128,
  maxDepth: 8,
  maxArrayLength: 128,
}

export function snapshotForValidation<T>(value: T, bounds: ValidationSnapshotBounds = renderSettingsSnapshotBounds): T {
  let nodes = 0
  const capture = (input: unknown, depth: number): unknown => {
    if (input === null) return input
    if (typeof input === 'function' || typeof input === 'symbol') {
      throw new TypeError(`Unsafe validation input: ${typeof input} values cannot be snapshotted or validated`)
    }
    if (typeof input !== 'object') return input
    nodes += 1
    if (nodes > bounds.maxNodes) {
      throw new RangeError(`Unsafe validation input: the object graph exceeds the bounded node count (${bounds.maxNodes})`)
    }
    if (depth >= bounds.maxDepth) {
      throw new RangeError(`Unsafe validation input: the object graph exceeds the bounded nesting depth (${bounds.maxDepth})`)
    }
    if (Array.isArray(input)) {
      // The length is read EXACTLY ONCE and the capture loop iterates against
      // that captured value: a Proxy or subclass whose length trap drifts
      // after the bound check cannot extend the capture (adversarial-review
      // finding: re-reading `length` per iteration let a drifting trap bypass
      // the bound and allocate unboundedly).
      const length = input.length
      if (length > bounds.maxArrayLength) {
        throw new RangeError(`Unsafe validation input: an array of ${length} entries exceeds the bounded length (${bounds.maxArrayLength})`)
      }
      const items: unknown[] = []
      for (let index = 0; index < length; index += 1) {
        items.push(capture(input[index], depth + 1))
      }
      return items
    }
    const prototype = Object.getPrototypeOf(input)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Unsafe validation input: only plain objects, arrays and primitives can be snapshotted')
    }
    // The key list is captured ONCE and its width is bounded by the same
    // technical limit as array length: a hostile wide object (an ownKeys trap
    // reporting hundreds of thousands of keys) is rejected before the copy
    // allocates, instead of exhausting memory one property at a time.
    const keys = Object.keys(input)
    if (keys.length > bounds.maxArrayLength) {
      throw new RangeError(`Unsafe validation input: an object with ${keys.length} keys exceeds the bounded width (${bounds.maxArrayLength})`)
    }
    // defineProperty semantics for every key: a hostile `__proto__` key is
    // copied as an ordinary own data property instead of redirecting the
    // prototype, and getters are read exactly once through the property get.
    const copy: Record<string, unknown> = Object.create(Object.prototype)
    for (const key of keys) {
      Object.defineProperty(copy, key, {
        value: capture((input as Record<string, unknown>)[key], depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return copy
  }
  return capture(value, 0) as T
}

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
  // Renderer-numeric safety: every bound, default and fit floor must itself
  // survive the renderer-unit conversions, so a policy cannot demand values
  // that collapse or overflow in the emitted representations.
  for (const [key, value] of [
    ['typography.fontSize.min', policy.typography.fontSize.min],
    ['typography.fontSize.max', policy.typography.fontSize.max],
    ['typography.fontSize.default', policy.typography.fontSize.default],
    ['onePageFit.minimumFontSize', policy.onePageFit.minimumFontSize],
    ['newDraftDefaults.fontSize', policy.newDraftDefaults.fontSize],
  ] as const) {
    const halfPoints = rendererUnitConversions.fontHalfPoints(value)
    if (!isSafeRendererMeasure(halfPoints) || !isSafeRendererMeasure(rendererUnitConversions.nameFontHalfPoints(halfPoints))) {
      ctx.addIssue({ code: 'custom', path: key.split('.') as [string, ...string[]], message: `${key} ${String(value)}pt does not convert to a safe renderer measure` })
    }
  }
  for (const [key, value] of [
    ['typography.margins.min', policy.typography.margins.min],
    ['typography.margins.max', policy.typography.margins.max],
    ['typography.margins.default', policy.typography.margins.default],
    ['onePageFit.minimumMargins', policy.onePageFit.minimumMargins],
    ['newDraftDefaults.margins', policy.newDraftDefaults.margins],
  ] as const) {
    if (!isSafeRendererMeasure(rendererUnitConversions.marginTwips(value))) {
      ctx.addIssue({ code: 'custom', path: key.split('.') as [string, ...string[]], message: `${key} ${String(value)}pt does not convert to a safe renderer measure` })
    }
  }
  for (const [key, value] of [
    ['typography.spacing.min', policy.typography.spacing.min],
    ['typography.spacing.max', policy.typography.spacing.max],
    ['typography.spacing.default', policy.typography.spacing.default],
    ['onePageFit.minimumSpacing', policy.onePageFit.minimumSpacing],
    ['newDraftDefaults.spacing', policy.newDraftDefaults.spacing],
  ] as const) {
    if (!isSafeRendererMeasure(rendererUnitConversions.lineSpacingTwips(value))
      || !isSafeRendererMeasure(rendererUnitConversions.sectionGapTwips(value))) {
      ctx.addIssue({ code: 'custom', path: key.split('.') as [string, ...string[]], message: `${key} ${String(value)} does not convert to a safe renderer measure` })
    }
  }
  // Cross-field geometry: every supported paper-size and margin combination
  // must keep a positive usable rendering area in BOTH supported
  // representations — PDF points and the twips the Word converter emits after
  // rounding. The worst case is the margin control's maximum, because
  // restored and explicit values are clamped into [min, max] before
  // rendering; a policy whose maximum margins collapse the usable area of a
  // registered sheet (for example 305.99pt on US Letter or 297.639pt on A4,
  // whose rounded twip forms leave exactly zero usable width) must be
  // rejected here, before any renderer consumes it.
  for (const paperSize of policy.catalog.paperSizes) {
    const dimensions = editorPaperDimensions[paperSize]
    const usableWidth = dimensions.width - 2 * policy.typography.margins.max
    const usableHeight = dimensions.height - 2 * policy.typography.margins.max
    const usableWidthTwips = rendererUnitConversions.paperTwips(dimensions.width) - 2 * rendererUnitConversions.marginTwips(policy.typography.margins.max)
    const usableHeightTwips = rendererUnitConversions.paperTwips(dimensions.height) - 2 * rendererUnitConversions.marginTwips(policy.typography.margins.max)
    if (usableWidth <= 0 || usableHeight <= 0 || usableWidthTwips <= 0 || usableHeightTwips <= 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['typography', 'margins', 'max'],
        message: `Margin maximum ${policy.typography.margins.max}pt leaves a non-positive usable area on ${paperSize} (${usableWidth}pt x ${usableHeight}pt; ${usableWidthTwips} x ${usableHeightTwips} twips after conversion); every registered paper size must keep positive usable dimensions in points and twips`,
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
// positive, the section order must be a complete, unique permutation of
// the V1.0 registry so no candidate content can be silently dropped by a
// duplicated or incomplete order, and every numeric value must survive the
// actual renderer-unit conversions — a positive usable area in points AND
// twips and safe integer measures — so standalone render-input evidence
// enforces the same representation-level guarantees as live rendering.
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
}).superRefine((settings, ctx) => {
  for (const violation of rendererSafetyViolations(settings)) {
    ctx.addIssue({ code: 'custom', path: [], message: `Unsafe renderer measures: ${violation}` })
  }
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
  }
  // Invariant: effective render inputs are renderer-safe by construction.
  // The parse is the static safety layer; the assertive check below adds the
  // policy-relative bounds, catalog membership, section completeness and
  // geometry that a static schema cannot know. The parse output — a fresh
  // validated clone — is deep-frozen, so ordinary typed mutation of the
  // resolved settings (or their nested section order) throws instead of
  // silently invalidating a validated object.
  const validated = renderSettingsSchema.parse(settings) as EffectiveRenderSettings
  assertRendererSafeSettings(validated, policy)
  return { settings: deepFreeze(validated), adjustments }
}

/**
 * Assert that effective settings are safe to render under the given validated
 * policy: identifiers registered in the policy catalog, typography within the
 * policy's control bounds, a complete unique section order over the policy's
 * registry, renderer-safe numeric conversions, and a positive usable area for
 * the settings' paper size and margins in BOTH supported representations
 * (PDF points and the twips the Word converter emits). Throws `RangeError`
 * on violation; a validated policy plus `resolveEffectiveRenderSettings` can
 * never produce a violation, so a throw indicates a programming error or a
 * mutated/impostor settings object rather than a recoverable draft.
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
  violations.push(...rendererSafetyViolations(settings))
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
  return deepFreeze(fitted)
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
  // #264 (RS-009 E5): snapshot BEFORE validation. The caller's object is read
  // exactly once per property here; the assert below and the schema parse
  // both consume this private snapshot. A stateful getter, a Proxy trap or a
  // concurrently mutating impostor therefore cannot serve one value to the
  // validator and a different value to the recorded evidence — every value
  // the record carries is a value that was validated. The record boundary
  // still validates rather than normalizes: unsafe settings throw instead of
  // being silently corrected, because a record that disagrees with the
  // generated bytes is a correctness defect. The record is deep-frozen:
  // versioned evidence cannot be mutated after the fact.
  const snapshot = snapshotForValidation(settings)
  assertRendererSafeSettings(snapshot, policy)
  return deepFreeze(renderInputsSchema.parse({
    schemaVersion: editorRenderInputsSchemaVersion,
    policyVersion: policy.version,
    settings: snapshot,
  }))
}

/**
 * Validate a policy at the trusted boundary where rendering consumes it. A
 * policy that reaches the renderer must pass the full schema, including
 * cross-field geometry for every registered paper size and the bounded fit
 * ladder; consumption of an unvalidated policy object is a programming error.
 * The validated result is deep-frozen: a parsed fit ladder or catalog cannot
 * be mutated in place to exceed the validated bounds, and the render pipeline
 * additionally caps attempts at `maxFitScaleRungs` at the execution boundary.
 */
export function parseEditorPolicy(policy: unknown): EditorPolicy {
  return deepFreeze(editorPolicySchema.parse(policy))
}

// The code-registered V1.0 editor policy. These values reproduce the qualified
// prototype behavior exactly (templates, fonts, paper sizes, control bounds,
// defaults and one-page fit floors) and are the single authoritative source
// consumed by the editor controls, the browser preview and future shared
// document rendering. The registered instance is deep-frozen so it cannot be
// mutated after registration, and the schema validates it at the trusted
// consumption boundary below; runtime publication replaces the consumed
// instance, not the contract, in a later reviewed checkpoint.
export const defaultEditorPolicy: EditorPolicy = deepFreeze({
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
})

/**
 * The validated policy instance the prototype consumes: the code-registered
 * policy after `parseEditorPolicy`. Every prototype consumer (editor controls,
 * restore recovery, preview and export rendering) reads this instance so a
 * schema-invalid policy fails loudly at the consumption boundary instead of
 * rendering with unsafe values.
 */
export const activeEditorPolicy: EditorPolicy = parseEditorPolicy(defaultEditorPolicy)
