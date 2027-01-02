import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  activeEditorPolicy, resolveEffectiveRenderSettings,
  type EffectiveRenderSettings,
} from '@resume-studio/config/editor-policy'
import { renderPdf, renderPdfFromInputs } from '../src/render.ts'
import { extractItems, fixtureResume, prefs, settingsFromPrefs } from './fixtures.ts'

// RS-009 E5 — the PDF generation boundary. renderPdf/renderPdfFromInputs are
// validate-and-snapshot entries (#264): content and record are captured once
// before validation, the bytes are generated from the frozen evidence values,
// and invalid input is rejected before any pdf work. The deep PDF/DOCX parity
// corpus lives in parity.test.ts; this file proves the boundary behavior.

async function open(blob: Blob) {
  const data = new Uint8Array(await blob.arrayBuffer())
  const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false }).promise
  return doc
}

test('renderPdf produces valid PDF bytes together with the exact evidence record', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  const { blob, inputs } = await renderPdf(resume, settings)
  const doc = await open(blob)
  assert.equal(doc.numPages, 1)
  const items = await extractItems(doc)
  assert.ok(items.some(({ text }) => text.includes('Alex Morgan')), 'the candidate name is rendered')
  assert.ok(items.some(({ text }) => text.toUpperCase() === 'EXPERIENCE'), 'section headings are rendered')
  assert.equal(inputs.settings.fontSize, 11)
  assert.ok(Object.isFrozen(inputs) && Object.isFrozen(inputs.settings), 'the evidence record is frozen')
  await doc.loadingTask.destroy()
})

test('opaque draft metadata never affects the PDF boundary', async () => {
  const resume = fixtureResume()
  let trapReads = 0
  resume.metadata = {
    callback: () => 'never called',
    get trap() { trapReads += 1; throw new Error('metadata must never be read') },
  }
  const settings = settingsFromPrefs(prefs({}))
  const { blob } = await renderPdf(resume, settings)
  assert.ok(blob.size > 0)
  assert.equal(trapReads, 0, 'the metadata getter was never invoked')
})

test('the PDF bytes carry the validated content snapshot, not the caller\'s document', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  let summaryReads = 0
  let roleReads = 0
  const impostor = {
    ...resume,
    get summary() {
      summaryReads += 1
      return summaryReads === 1 ? resume.summary : 'MUTATED SUMMARY'
    },
    experience: resume.experience.map((entry, index) => index === 0 ? {
      ...entry,
      get title() {
        roleReads += 1
        return roleReads === 1 ? entry.title : 'MUTATED ROLE'
      },
    } : entry),
  }
  const { blob } = await renderPdf(impostor, settings)
  const doc = await open(blob)
  const items = await extractItems(doc)
  assert.equal(items.some(({ text }) => text.includes('MUTATED')), false,
    'mutation target: the PDF text carries the validated content snapshot, never a later drift')
  assert.ok(items.some(({ text }) => text.includes('Product designer with 7 years')), 'the first-read summary is rendered')
  await doc.loadingTask.destroy()
})

test('malformed content and unsafe settings are rejected before any pdf work', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  await assert.rejects(renderPdf({ ...resume, skills: 'oops' }, settings), /Invalid render content:/,
    'mutation target: malformed content is rejected at the boundary before generation')
  const duplicated = { ...settings, sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'] } as typeof settings
  await assert.rejects(renderPdf(resume, duplicated), /permutation|Unsafe effective render settings/,
    'an impostor section order is rejected before generation')
})

test('an impostor record cannot make the PDF bytes disagree with the validated record', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({ margins: 47 }))
  let marginsReads = 0
  const impostorRecord = {
    schemaVersion: 1,
    policyVersion: activeEditorPolicy.version,
    settings: {
      ...settings,
      get margins() {
        marginsReads += 1
        return marginsReads === 1 ? 47 : 65
      },
    },
  }
  const { blob, inputs } = await renderPdfFromInputs(impostorRecord, resume, activeEditorPolicy)
  assert.equal(inputs.settings.margins, 47, 'the revalidated record carries the first-read margins')
  const doc = await open(blob)
  const items = await extractItems(doc)
  const minX = Math.min(...items.map(({ x }) => x))
  assert.ok(minX >= 46.5 && minX < 60,
    'mutation target: the rendered text starts at the revalidated 47pt margin, not at a later drift of the impostor record')
  await doc.loadingTask.destroy()
})

test('record-driven and settings-driven PDF generation agree on the rendered values', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4' }))
  const viaSettings = await renderPdf(resume, settings)
  const viaRecord = await renderPdfFromInputs(viaSettings.inputs, resume, activeEditorPolicy)
  assert.deepEqual({ ...viaRecord.inputs.settings }, { ...viaSettings.inputs.settings })
  const settingsDoc = await open(viaSettings.blob)
  const recordDoc = await open(viaRecord.blob)
  const settingsItems = await extractItems(settingsDoc)
  const recordItems = await extractItems(recordDoc)
  assert.equal(settingsItems.length, recordItems.length)
  for (let index = 0; index < settingsItems.length; index += 1) {
    assert.equal(settingsItems[index].text, recordItems[index].text)
    assert.ok(Math.abs(settingsItems[index].size - recordItems[index].size) < 0.01)
    assert.ok(Math.abs(settingsItems[index].x - recordItems[index].x) < 0.01)
  }
  await settingsDoc.loadingTask.destroy()
  await recordDoc.loadingTask.destroy()
})
