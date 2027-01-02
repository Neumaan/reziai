import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeEditorPolicy, editorPolicyVersion, renderInputsFor, resolveEffectiveRenderSettings,
  type EditorPolicy, type RenderSettings,
} from '@resume-studio/config/editor-policy'
import { validateRenderInputs } from '../src/validate.ts'
import { fixtureResume, prefs, settingsFromPrefs } from './fixtures.ts'

// RS-009 E5 — the pure fail-closed validate-and-snapshot record authority.
// This is the boundary an untrusted caller (a future RS-017 delivery path)
// hands its raw value to: it never normalizes, never trusts the caller's
// object, and returns a frozen standalone-validated record.

const validSettings: RenderSettings = {
  template: 'modern',
  font: 'Lora',
  fontSize: 12.5,
  margins: 40,
  spacing: 1.2,
  pageSize: 'A4',
  sectionOrder: ['skills', 'experience', 'summary', 'education', 'projects', 'certifications'],
}

function validRecordValue() {
  return {
    schemaVersion: 1,
    policyVersion: editorPolicyVersion,
    settings: validSettings,
  }
}

test('valid untrusted input yields a frozen, standalone-validated record', () => {
  const record = validateRenderInputs(validRecordValue(), activeEditorPolicy)
  assert.equal(record.schemaVersion, 1)
  assert.equal(record.policyVersion, editorPolicyVersion)
  assert.deepEqual({ ...record.settings }, validSettings)
  assert.equal(Object.isFrozen(record), true, 'the record is frozen')
  assert.equal(Object.isFrozen(record.settings), true, 'the record settings are frozen')
  assert.equal(Object.isFrozen(record.settings.sectionOrder), true, 'the section order is frozen')
  // Deterministic: the same input yields the same record.
  assert.deepEqual(validateRenderInputs(validRecordValue(), activeEditorPolicy), record)
})

test('invalid untrusted input never yields a record (fail closed, no normalization)', () => {
  const invalid: unknown[] = [
    null,
    'settings as a string',
    42,
    [],
    {},
    { ...validRecordValue(), schemaVersion: 2 },
    { ...validRecordValue(), policyVersion: 'unknown.version' },
    { ...validRecordValue(), extra: 'unknown keys are rejected' },
    { ...validRecordValue(), settings: { ...validSettings, fontSize: Number.MAX_VALUE } },
    { ...validRecordValue(), settings: { ...validSettings, spacing: 1e308 } },
    { ...validRecordValue(), settings: { ...validSettings, margins: 460 } },
    { ...validRecordValue(), settings: { ...validSettings, margins: 305.99, pageSize: 'LETTER' } },
    { ...validRecordValue(), settings: { ...validSettings, pageSize: 'FOLIO' } },
    { ...validRecordValue(), settings: { ...validSettings, template: 'elegant' } },
    { ...validRecordValue(), settings: { ...validSettings, fontSize: 99 } },
    { ...validRecordValue(), settings: { ...validSettings, sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'] } },
    { ...validRecordValue(), settings: { ...validSettings, sectionOrder: ['summary'] } },
    { ...validRecordValue(), settings: 'settings must be an object' },
  ]
  for (const value of invalid) {
    assert.throws(() => validateRenderInputs(value, activeEditorPolicy), undefined,
      `mutation target: ${JSON.stringify(value).slice(0, 70)} must never produce a record`)
  }
})

test('an impostor record with stateful getters is captured once and validated as captured', () => {
  let marginsReads = 0
  let orderReads = 0
  const impostor = {
    ...validRecordValue(),
    settings: {
      ...validSettings,
      get margins() {
        marginsReads += 1
        // Both values are individually valid at every read; reads drift.
        return marginsReads === 1 ? 40 : 65
      },
      get sectionOrder() {
        orderReads += 1
        return orderReads === 1
          ? validSettings.sectionOrder
          : [...validSettings.sectionOrder].reverse()
      },
    },
  }
  const record = validateRenderInputs(impostor, activeEditorPolicy)
  assert.equal(record.settings.margins, 40,
    'mutation target: the validated record carries the first-read margins, never a later drift')
  assert.deepEqual([...record.settings.sectionOrder], validSettings.sectionOrder)
  assert.equal(marginsReads, 1, 'the impostor margins getter was consulted exactly once')
  assert.equal(orderReads, 1, 'the impostor section order getter was consulted exactly once')
})

test('exotic and hostile record shapes are rejected at the snapshot boundary', () => {
  class ExoticRecord { value: unknown; constructor(value: unknown) { this.value = value } }
  assert.throws(() => validateRenderInputs(new ExoticRecord(validRecordValue()), activeEditorPolicy), /plain objects/)
  assert.throws(() => validateRenderInputs({ ...validRecordValue(), settings: { ...validSettings, font: () => 'Lora' } }, activeEditorPolicy), /function/)
  assert.throws(() => validateRenderInputs({ ...validRecordValue(), ['__proto__']: { injected: true } } as never, activeEditorPolicy), /Unrecognized key/)
  assert.throws(() => validateRenderInputs({
    ...validRecordValue(),
    settings: { ...validSettings, sectionOrder: new Array(500).fill('summary') },
  }, activeEditorPolicy), /bounded length/)
})

test('a record produced by the config boundary round-trips through validation unchanged', () => {
  const settings = settingsFromPrefs(prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4' }))
  const fromConfig = renderInputsFor(settings, activeEditorPolicy)
  const roundTripped = validateRenderInputs(fromConfig, activeEditorPolicy)
  assert.deepEqual(roundTripped, fromConfig)
  // An impostor POLICY with drifted bounds cannot validate what the real
  // policy rejects: policy-relative bounds are part of the boundary.
  const loose: EditorPolicy = structuredClone(activeEditorPolicy) as EditorPolicy
  loose.typography.margins.max = 400
  assert.throws(() => validateRenderInputs({ ...validRecordValue(), settings: { ...validSettings, margins: 305.99, pageSize: 'LETTER' } }, loose), /usable area/,
    'representation-level geometry safety holds even under a permissive impostor policy')
})

test('the fixture resolution path and the record authority agree', () => {
  const resume = fixtureResume()
  const settings = resolveEffectiveRenderSettings(resume.metadata ?? prefs({}), activeEditorPolicy).settings
  const record = validateRenderInputs({
    schemaVersion: 1,
    policyVersion: activeEditorPolicy.version,
    settings,
  }, activeEditorPolicy)
  assert.deepEqual({ ...record.settings }, { ...settings })
  assert.deepEqual([...record.settings.sectionOrder], [...activeEditorPolicy.sections.ids])
})
