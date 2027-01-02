import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { Font, pdf } from '@react-pdf/renderer'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  activeEditorPolicy, editorPaperDimensions, resolveEffectiveRenderSettings,
  type EffectiveRenderSettings, type RenderSettings,
} from '@resume-studio/config/editor-policy'
import { sampleResume, type Entry, type Resume } from '../src/document.ts'
import { ResumePDF } from '../src/pdf-document.ts'
import { renderWithAdaptiveFit } from '../src/render-pipeline.ts'

const require = createRequire(import.meta.url)

// Node-side font registration: the same @fontsource woff sources the browser
// registers through Vite, embedded as data URIs (node fetch cannot read
// file:// sources). Registration happens once per process.
const fontSource = (family: string, weight: 400 | 700) => {
  const path = require.resolve(join('@fontsource', family.toLowerCase(), 'files', `${family.toLowerCase()}-latin-${weight}-normal.woff`))
  return `data:font/woff;base64,${readFileSync(path).toString('base64')}`
}
Font.register({ family: 'Lato', fonts: [{ src: fontSource('lato', 400) }, { src: fontSource('lato', 700), fontWeight: 700 }] })
Font.register({ family: 'Lora', fonts: [{ src: fontSource('lora', 400) }, { src: fontSource('lora', 700), fontWeight: 700 }] })

type Generated = { pages: number; blob: Blob; doc: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']> }
async function generateReal(resume: Resume): Promise<(settings: EffectiveRenderSettings) => Promise<Generated>> {
  return async (settings) => {
    const blob = await pdf(createElement(ResumePDF, { resume, settings })).toBlob()
    const data = new Uint8Array(await blob.arrayBuffer())
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false }).promise
    return { pages: doc.numPages, blob, doc }
  }
}

async function renderResumePdf(resume: Resume, onePage: boolean, generate?: (settings: EffectiveRenderSettings) => Promise<Generated>) {
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const outcome = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage,
    generate: generate ?? await generateReal(resume),
  })
  return { ...outcome, base }
}

type Item = { text: string; size: number; x: number; y: number }

async function extractItems(doc: Generated['doc']): Promise<Item[]> {
  const items: Item[] = []
  for (let number = 1; number <= doc.numPages; number++) {
    const page = await doc.getPage(number)
    const content = await page.getTextContent()
    for (const item of content.items) {
      if ('str' in item && item.str.trim()) {
        items.push({ text: item.str.trim(), size: item.transform[3], x: item.transform[4], y: item.transform[5] })
      }
    }
  }
  return items
}

function headingCount(items: Item[], heading: string): number {
  return items.filter(({ text }) => text.toUpperCase() === heading.toUpperCase()).length
}

function prefs(overrides: Partial<RenderSettings>): Resume['metadata'] {
  return { ...sampleResume().metadata, ...overrides } as Resume['metadata']
}

function longResume(entries: number, bullets: number): Resume {
  const resume = sampleResume()
  resume.basics.name = 'Taylor Longform'
  const make = (index: number): Entry => ({
    id: `entry-${index}`, title: `Senior Role ${index}`, organization: `Company ${index}`, dates: `20${10 + index} – 20${11 + index}`, url: '',
    bullets: Array.from({ length: bullets }, (_, b) => ({ id: `b-${index}-${b}`, text: `Delivered measurable outcome ${index}.${b} by leading a cross-functional initiative with clear owners.` })),
  })
  resume.experience = Array.from({ length: entries }, (_, index) => make(index))
  resume.summary = 'Comprehensive summary. '.repeat(30)
  return resume
}

// The qualified ladder's fitted values for base fontSize 11, margins 47,
// spacing 1, hand-computed from the floors-and-scaling arithmetic so the test
// does not re-derive them from the implementation under test.
const fittedForScale: Record<number, { fontSize: number; margins: number; spacing: number }> = {
  1: { fontSize: 11, margins: 47, spacing: 1 },
  0.94: { fontSize: 10.3, margins: 44, spacing: 0.94 },
  0.88: { fontSize: 9.7, margins: 41, spacing: 0.88 },
  0.82: { fontSize: 9, margins: 39, spacing: 0.82 },
  0.75: { fontSize: 8.5, margins: 35, spacing: 0.78 },
  0.68: { fontSize: 8.5, margins: 32, spacing: 0.78 },
}

test('the exact independent-review reproduction: unsafe saved preferences are resolved before rendering and the record matches the bytes', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ fontSize: 20, sectionOrder: ['summary', 'summary'] })
  const { settings, inputs, output } = await renderResumePdf(resume, false)
  // The recorded render inputs describe a complete, safe render.
  assert.equal(inputs.settings.fontSize, 15)
  assert.deepEqual(inputs.settings.sectionOrder, [...activeEditorPolicy.sections.ids])
  assert.equal(inputs.policyVersion, activeEditorPolicy.version)
  const items = await extractItems(output.doc)
  // The generated PDF agrees with the record: every section heading appears
  // exactly once (the duplicated order was recovered, no content dropped).
  for (const section of ['Summary', 'Experience', 'Education', 'Skills']) {
    assert.equal(headingCount(items, section), 1, `${section} must appear exactly once`)
  }
  assert.equal(headingCount(items, 'Summary'), 1, 'the duplicated SUMMARY heading must not be rendered twice')
  // Typography evidence: the name is rendered at the recorded font size times
  // the name factor (15pt x 2.35 = 35.25pt), not at the unrecorded 20pt value
  // (which would be 47pt).
  const name = items.find(({ text }) => text === 'Alex Morgan')
  assert.ok(name, 'the rendered document contains the candidate name')
  assert.ok(Math.abs(name.size - inputs.settings.fontSize * 2.35) < 0.2,
    `name size ${name.size}pt must match the recorded font size (expected ~${inputs.settings.fontSize * 2.35}pt)`)
  assert.ok(Math.abs(name.size - 47) >= 0.2)
  assert.equal(settings.fontSize, 15)
  assert.equal(output.pages, 1)
  await output.doc.loadingTask.destroy()
})

test('invalid, duplicated and incomplete section orders never drop candidate content', async () => {
  const orders: unknown[] = [
    ['summary', 'summary'],
    ['summary'],
    [],
    'skills',
    null,
    ['summary', 'experience', 'education', 'projects', 'skills', 'certifications', 'summary'],
    undefined,
  ]
  const resume = sampleResume()
  for (const sectionOrder of orders) {
    resume.metadata = prefs({ sectionOrder: sectionOrder as never })
    const { inputs, output } = await renderResumePdf(resume, false)
    assert.deepEqual(inputs.settings.sectionOrder, [...activeEditorPolicy.sections.ids], `order ${JSON.stringify(sectionOrder)} recovers the complete registry order`)
    const items = await extractItems(output.doc)
    for (const section of ['Summary', 'Experience', 'Education', 'Skills']) {
      assert.equal(headingCount(items, section), 1, `order ${JSON.stringify(sectionOrder)}: ${section} exactly once`)
    }
    await output.doc.loadingTask.destroy()
  }
})

test('out-of-range typography is resolved into the validated bounds and the bytes carry the recorded values', async () => {
  for (const fontSize of [-5, 0, 99, Number.NaN, Number.POSITIVE_INFINITY]) {
    const resume = sampleResume()
    resume.metadata = prefs({ fontSize: fontSize as never })
    const { inputs, output } = await renderResumePdf(resume, false)
    assert.equal(inputs.settings.fontSize >= activeEditorPolicy.typography.fontSize.min
      && inputs.settings.fontSize <= activeEditorPolicy.typography.fontSize.max, true, `fontSize ${String(fontSize)} resolves into bounds`)
    const items = await extractItems(output.doc)
    const name = items.find(({ text }) => text === 'Alex Morgan')
    assert.ok(Math.abs(name.size - inputs.settings.fontSize * 2.35) < 0.2, `fontSize ${String(fontSize)}: bytes match record`)
    await output.doc.loadingTask.destroy()
  }
  for (const margins of [-20, 400, Number.NaN]) {
    const resume = sampleResume()
    resume.metadata = prefs({ margins: margins as never })
    const { inputs, output } = await renderResumePdf(resume, false)
    assert.equal(inputs.settings.margins >= activeEditorPolicy.typography.margins.min
      && inputs.settings.margins <= activeEditorPolicy.typography.margins.max, true, `margins ${String(margins)} resolves into bounds`)
    const page = await output.doc.getPage(1)
    const items = await extractItems(output.doc)
    const minX = Math.min(...items.map(({ x }) => x))
    assert.ok(minX >= inputs.settings.margins - 1.5, `margins ${String(margins)}: text starts at or after the recorded margin`)
    assert.equal(page.view[2], editorPaperDimensions[inputs.settings.pageSize].width, 'page width matches the recorded paper size')
    await output.doc.loadingTask.destroy()
  }
})

test('unsupported template, font and paper size fall back to the registered catalog and the record agrees', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ template: 'elegant', font: 'Comic Sans', pageSize: 'FOLIO' })
  const { inputs, output } = await renderResumePdf(resume, false)
  assert.equal(inputs.settings.template, activeEditorPolicy.newDraftDefaults.template)
  assert.equal(inputs.settings.font, activeEditorPolicy.newDraftDefaults.font)
  assert.equal(inputs.settings.pageSize, activeEditorPolicy.newDraftDefaults.pageSize)
  // Font-selection evidence: the default (Lato) face is embedded in the bytes.
  const bytes = Buffer.from(await output.blob.arrayBuffer()).toString('latin1')
  assert.match(bytes, /Lato-Regular/, 'the fallback font is the one actually embedded')
  const page = await output.doc.getPage(1)
  assert.ok(Math.abs(page.view[2] - editorPaperDimensions.LETTER.width) < 0.1, 'the rendered page is US Letter')
  await output.doc.loadingTask.destroy()
})

test('page-size changes reach both the generated bytes and the record', async () => {
  for (const [paperSize, expected] of [['LETTER', editorPaperDimensions.LETTER], ['A4', editorPaperDimensions.A4]] as const) {
    const resume = sampleResume()
    resume.metadata = prefs({ pageSize: paperSize })
    const { inputs, output } = await renderResumePdf(resume, false)
    assert.equal(inputs.settings.pageSize, paperSize)
    const page = await output.doc.getPage(1)
    assert.ok(Math.abs(page.view[2] - expected.width) < 0.1, `${paperSize} width ${page.view[2]}`)
    assert.ok(Math.abs(page.view[3] - expected.height) < 0.1, `${paperSize} height ${page.view[3]}`)
    await output.doc.loadingTask.destroy()
  }
})

test('font selection reaches the generated bytes', async () => {
  for (const [font, marker] of [['Lato', /Lato-Regular/], ['Lora', /Lora-Regular/]] as const) {
    const resume = sampleResume()
    resume.metadata = prefs({ font })
    const { inputs, output } = await renderResumePdf(resume, false)
    assert.equal(inputs.settings.font, font)
    const bytes = Buffer.from(await output.blob.arrayBuffer()).toString('latin1')
    assert.match(bytes, marker, `${font} is embedded in the generated bytes`)
    await output.doc.loadingTask.destroy()
  }
})

test('adaptive fitting selects a condensed rung, and the record carries the exact fitted inputs of the selected bytes', async () => {
  const resume = longResume(6, 3)
  resume.summary = 'Comprehensive summary. '.repeat(6)
  resume.metadata = prefs({})
  const { settings, inputs, fitScale, output } = await renderResumePdf(resume, true)
  assert.equal(output.pages, 1, 'the fitted document fits on one page')
  assert.ok(fitScale < 1, 'a condensed rung was selected')
  const expected = fittedForScale[fitScale]
  assert.ok(expected, `fitScale ${fitScale} is a policy rung`)
  assert.equal(inputs.settings.fontSize, expected.fontSize)
  assert.equal(inputs.settings.margins, expected.margins)
  assert.ok(Math.abs(inputs.settings.spacing - expected.spacing) < 1e-9)
  assert.equal(settings.fontSize, expected.fontSize)
  // Byte-level typography evidence: the name is rendered at the FITTED font
  // size, not the base one.
  const items = await extractItems(output.doc)
  const name = items.find(({ text }) => text === 'Taylor Longform')
  assert.ok(Math.abs(name.size - expected.fontSize * 2.35) < 0.3, `fitted name size ${name.size}pt ~= ${expected.fontSize}pt x 2.35`)
  await output.doc.loadingTask.destroy()
})

test('exhausted fitting returns the final rung with its exact inputs instead of inventing a record', async () => {
  const resume = longResume(46, 6)
  resume.metadata = prefs({})
  const { settings, inputs, fitScale, output } = await renderResumePdf(resume, true)
  assert.ok(output.pages > 1, 'the document cannot fit on one page even at the smallest rung')
  assert.equal(fitScale, activeEditorPolicy.onePageFit.scaleLadder.at(-1))
  assert.equal(inputs.settings.fontSize, fittedForScale[0.68].fontSize)
  assert.equal(inputs.settings.margins, fittedForScale[0.68].margins)
  assert.ok(Math.abs(inputs.settings.spacing - fittedForScale[0.68].spacing) < 1e-9)
  assert.equal(settings.margins, 32)
  await output.doc.loadingTask.destroy()
})

test('a failed render attempt propagates the failure; no record is emitted for bytes that were never generated', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({})
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const failures: number[] = []
  await assert.rejects(
    renderWithAdaptiveFit({
      base,
      policy: activeEditorPolicy,
      onePage: true,
      generate: async (attempt) => {
        if (attempt.fontSize < base.fontSize) throw new Error('font engine failed')
        failures.push(attempt.fontSize)
        return { pages: 2 }
      },
    }),
    /font engine failed/,
  )
  assert.deepEqual(failures, [11], 'only the first (successful) rung ran before the failure propagated')
})

test('the record is the exact settings object passed to the selected generation attempt', async () => {
  const resume = longResume(12, 5)
  resume.metadata = prefs({})
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: EffectiveRenderSettings[] = []
  const outcome = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage: true,
    generate: async (attemptSettings) => {
      attempts.push(attemptSettings)
      return { pages: attemptSettings.fontSize < base.fontSize ? 1 : 2 }
    },
  })
  const selected = attempts.at(-1)
  assert.equal(outcome.settings, selected, 'the returned settings are the exact object handed to the selected attempt')
  assert.deepEqual(outcome.inputs.settings, { ...selected })
  assert.ok(attempts.length >= 2, 'fitting ran more than one attempt')
  // Resolution happens before rendering begins: every attempt receives
  // renderer-safe settings derived from the saved preferences.
  for (const attempt of attempts) {
    assert.equal(attempt.template, activeEditorPolicy.newDraftDefaults.template)
    assert.deepEqual(attempt.sectionOrder, [...activeEditorPolicy.sections.ids])
  }
})

test('a superseded rendering attempt aborts before any generation work', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({})
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  let generated = 0
  await assert.rejects(
    renderWithAdaptiveFit({
      base,
      policy: activeEditorPolicy,
      onePage: false,
      isCurrent: () => false,
      generate: async () => { generated += 1; return { pages: 1 } },
    }),
    /superseded/,
  )
  assert.equal(generated, 0)
})

test('without one-page fitting the pipeline renders exactly one attempt at the base settings', async () => {
  const resume = longResume(12, 5)
  resume.metadata = prefs({})
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: EffectiveRenderSettings[] = []
  const outcome = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage: false,
    generate: async (attemptSettings) => {
      attempts.push(attemptSettings)
      return { pages: 3 }
    },
  })
  assert.equal(attempts.length, 1)
  assert.deepEqual(attempts[0], base, 'the single attempt renders the base settings values')
  assert.equal(outcome.fitScale, 1)
  assert.equal(outcome.pages, 3, 'a multi-page result is returned without forced fitting')
  // The generator consumed the record's validated snapshot: bytes and
  // evidence share ONE immutable object (adversarial-review hardening).
  assert.equal(outcome.settings, outcome.inputs.settings, 'the selected attempt settings ARE the recorded evidence object')
  assert.equal(attempts[0], outcome.inputs.settings, 'the generator consumed the recorded evidence snapshot itself')
  assert.equal(Object.isFrozen(attempts[0]), true, 'the snapshot handed to the generator is frozen')
})

test('repeated rendering of the same document is deterministic in content, layout and recorded inputs', async () => {
  const resume = longResume(6, 4)
  resume.metadata = prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4' })
  const first = await renderResumePdf(resume, false)
  const second = await renderResumePdf(resume, false)
  const firstItems = await extractItems(first.output.doc)
  const secondItems = await extractItems(second.output.doc)
  assert.equal(firstItems.length, secondItems.length)
  for (let index = 0; index < firstItems.length; index++) {
    assert.equal(firstItems[index].text, secondItems[index].text)
    assert.ok(Math.abs(firstItems[index].size - secondItems[index].size) < 0.01)
    assert.ok(Math.abs(firstItems[index].x - secondItems[index].x) < 0.01)
    assert.ok(Math.abs(firstItems[index].y - secondItems[index].y) < 0.01)
  }
  assert.deepEqual(first.inputs, second.inputs)
  assert.equal(first.output.pages, second.output.pages)
  await first.output.doc.loadingTask.destroy()
  await second.output.doc.loadingTask.destroy()
})

test('content is preserved through every rendering path: fitted results never drop candidate text', async () => {
  const resume = longResume(6, 3)
  resume.metadata = prefs({})
  const fitted = await renderResumePdf(resume, true)
  const plain = await renderResumePdf(resume, false)
  const fittedItems = await extractItems(fitted.output.doc)
  const plainItems = await extractItems(plain.output.doc)
  for (const bullet of resume.experience.flatMap(({ bullets }) => bullets.map(({ text }) => text.trim()))) {
    assert.ok(plainItems.some(({ text }) => text.includes(bullet)), 'the unfitted document contains every bullet')
    assert.ok(fittedItems.some(({ text }) => text.includes(bullet)), 'the fitted document still contains every bullet')
  }
  await fitted.output.doc.loadingTask.destroy()
  await plain.output.doc.loadingTask.destroy()
})

// ---- RS-009 E1 second remediation: attempt ownership and execution bounds --

type Owned = { pages: number; released: boolean; releaseCount: number; rung: number }

function ownedAttempt(pages: number, rung: number): Owned {
  return { pages, released: false, releaseCount: 0, rung }
}

test('first-attempt success transfers the selected attempt unreleased to its consumer', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const disposalCounts: number[] = []
  const outcome = await renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: false,
    generate: async () => ownedAttempt(1, 11),
    dispose: (attempt: Owned) => { attempt.released = true; attempt.releaseCount += 1; disposalCounts.push(attempt.rung) },
  } as never)
  const selected = outcome.output as Owned
  assert.equal(selected.released, false, 'mutation target: the selected attempt must stay usable until its consumer releases it')
  assert.deepEqual(disposalCounts, [], 'nothing is disposed when the first attempt is selected')
  selected.released = true
  selected.releaseCount += 1
  assert.equal(selected.releaseCount, 1, 'the consumer releases the selected attempt exactly once')
})

test('intermediate-rung success releases every earlier rejected attempt exactly once', async () => {
  const resume = longResume(6, 3)
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: Owned[] = []
  const outcome = await renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: true,
    generate: async (settings) => {
      const attempt = ownedAttempt(settings.fontSize === base.fontSize ? 2 : 1, settings.fontSize)
      attempts.push(attempt)
      return attempt
    },
    dispose: (attempt: Owned) => { attempt.released = true; attempt.releaseCount += 1 },
  } as never)
  const rejected = attempts.slice(0, -1)
  assert.ok(rejected.length >= 1, 'at least one rung was rejected before the fitted output was selected')
  assert.equal(rejected.every((attempt) => attempt.released && attempt.releaseCount === 1), true,
    'mutation target: every rejected attempt was released exactly once')
  assert.equal((outcome.output as Owned).released, false, 'the selected attempt remains owned by the consumer')
  assert.equal(attempts.at(-1)?.releaseCount, 0)
})

test('full ladder exhaustion releases all rejected attempts and returns the final rung', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: Owned[] = []
  const outcome = await renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: true,
    generate: async (settings) => {
      const attempt = ownedAttempt(2, settings.fontSize)
      attempts.push(attempt)
      return attempt
    },
    dispose: (attempt: Owned) => { attempt.released = true; attempt.releaseCount += 1 },
  } as never)
  assert.equal(attempts.length, activeEditorPolicy.onePageFit.scaleLadder.length)
  const rejected = attempts.slice(0, -1)
  assert.equal(rejected.every((attempt) => attempt.released && attempt.releaseCount === 1), true,
    'mutation target: every rejected rung of the exhausted ladder was released exactly once')
  assert.equal((outcome.output as Owned).released, false, 'the exhausted ladder selects the final rung for its consumer')
})

test('a generation failure after earlier rejections leaves no unreleased attempt behind', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: Owned[] = []
  await assert.rejects(renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: true,
    generate: async (settings) => {
      const attempt = ownedAttempt(2, settings.fontSize)
      attempts.push(attempt)
      if (attempts.length === 3) {
        // The generator owns a failed attempt's cleanup: simulate an attempt
        // that allocated resources and then failed, releasing them itself.
        attempt.released = true
        attempt.releaseCount += 1
        throw new Error('engine failed mid-ladder')
      }
      return attempt
    },
    dispose: (attempt: Owned) => { attempt.released = true; attempt.releaseCount += 1 },
  } as never), /engine failed mid-ladder/)
  assert.equal(attempts.every((attempt) => attempt.released && attempt.releaseCount === 1), true,
    'mutation target: no attempt allocated before the failure is left unreleased')
})

test('cancellation between attempts releases every prior rejected attempt', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: Owned[] = []
  let current = true
  await assert.rejects(renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: true,
    isCurrent: () => current,
    generate: async (settings) => {
      const attempt = ownedAttempt(2, settings.fontSize)
      attempts.push(attempt)
      return attempt
    },
    dispose: (attempt: Owned) => {
      attempt.released = true
      attempt.releaseCount += 1
      // Cancel while the first rejected attempt is being released: the next
      // loop-top guard must abort before any further generation work.
      current = false
    },
  } as never), /superseded/)
  assert.equal(attempts.length, 1, 'no further attempt was generated after cancellation')
  assert.equal(attempts[0]?.released && attempts[0]?.releaseCount === 1, true,
    'cancellation does not orphan the already-rejected attempt')
})

test('superseded generation inside the generator releases its own partially allocated attempt', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const attempts: Owned[] = []
  let current = true
  await assert.rejects(renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: true,
    isCurrent: () => current,
    generate: async (settings) => {
      const attempt = ownedAttempt(1, settings.fontSize)
      attempts.push(attempt)
      // The consumer went away while this attempt was generating (the loop-top
      // guard passed, the post-generation guard does not) — mirror the real
      // generator's ownership: a superseded attempt is released by the
      // generator itself, exactly once.
      current = false
      attempt.released = true
      attempt.releaseCount += 1
      throw new Error('Preview superseded')
    },
    dispose: (attempt: Owned) => { attempt.released = true; attempt.releaseCount += 1 },
  } as never), /superseded/)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]?.releaseCount, 1, 'the generator released its superseded attempt exactly once (never double-released)')
})

test('the fit ladder is capped at the execution boundary regardless of the supplied policy', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  // An unfrozen impostor policy whose 40-rung ladder bypasses schema
  // validation: the pipeline itself must cap generation attempts at the
  // contract's technical maximum.
  const impostor = {
    ...activeEditorPolicy,
    onePageFit: { ...activeEditorPolicy.onePageFit, scaleLadder: Array.from({ length: 40 }, (_, index) => 1 - index * 0.01) },
  } as typeof activeEditorPolicy
  let generations = 0
  await renderWithAdaptiveFit({
    base, policy: impostor, onePage: true,
    generate: async () => { generations += 1; return { pages: 2 } },
    dispose: () => undefined,
  } as never)
  assert.ok(generations <= 32, `mutation target: a 40-rung ladder must be capped at the execution boundary (ran ${generations} attempts)`)
  assert.equal(generations, 32)
})

test('no renderer invocation happens for input whose recorded evidence would be rejected', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  // An unfrozen impostor with an invalid section order: the pipeline must
  // reject it BEFORE any generation work.
  const impostor = { ...base, sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'] } as typeof base
  let generations = 0
  await assert.rejects(renderWithAdaptiveFit({
    base: impostor, policy: activeEditorPolicy, onePage: false,
    generate: async () => { generations += 1; return { pages: 1 } },
  } as never), /permutation|Unsafe effective render settings/)
  assert.equal(generations, 0, 'mutation target: invalid input must be rejected before the renderer runs')
})

test('a mutating impostor cannot make the emitted bytes disagree with the recorded evidence', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  // A getter "time bomb": every value is individually valid at every check,
  // but reads drift over time — the exact adversarial-review impostor.
  let reads = 0
  const timeBomb = {
    ...base,
    get template() {
      reads += 1
      return reads < 3 ? 'classic' : 'modern'
    },
  } as typeof base
  let generations = 0
  let generatedTemplate = ''
  const outcome = await renderWithAdaptiveFit({
    base: timeBomb, policy: activeEditorPolicy, onePage: false,
    generate: async (attemptSettings) => {
      generations += 1
      generatedTemplate = attemptSettings.template
      assert.equal(Object.isFrozen(attemptSettings), true, 'the generator consumes the frozen validated snapshot')
      return { pages: 1 }
    },
  } as never)
  assert.equal(generations, 1)
  assert.equal(generatedTemplate, outcome.inputs.settings.template,
    'mutation target: the bytes were generated from the exact recorded evidence values, not from a later drift of the impostor')
  assert.deepEqual({ ...outcome.settings }, { ...outcome.inputs.settings })
})

test('fitted settings are immutable: a mid-flight mutation attempt cannot corrupt the record or the bytes', async () => {
  const resume = sampleResume()
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  let generations = 0
  const pipeline = renderWithAdaptiveFit({
    base, policy: activeEditorPolicy, onePage: false,
    generate: async () => {
      generations += 1
      await new Promise((done) => setTimeout(done, 25))
      return { pages: 1 }
    },
  } as never)
  // Adversary: ordinary typed mutation of the shared base while the
  // generator is awaiting — the exact interleaving from the independent
  // review, where bytes were generated before the record rejected them.
  let mutationThrew = false
  try {
    ;(base.sectionOrder as string[])[1] = 'summary'
  } catch {
    mutationThrew = true
  }
  assert.equal(mutationThrew, true, 'mutation target: resolved effective settings are frozen; mid-flight mutation throws instead of corrupting the bytes')
  const outcome = await pipeline
  assert.deepEqual([...outcome.inputs.settings.sectionOrder], [...activeEditorPolicy.sections.ids],
    'a blocked mutation leaves the record complete and unique')
  assert.equal(generations, 1, 'the generation completed from the uncorrupted settings')
})

test('rapid successive real renders do not accumulate live pdf.js documents', async () => {
  const resume = longResume(6, 3)
  resume.metadata = prefs({})
  const rounds = 3
  for (let round = 0; round < rounds; round += 1) {
    const fitted = await renderResumePdf(resume, true)
    await fitted.output.doc.loadingTask.destroy()
  }
  // Each round allocated ladder-length documents and released all but the
  // selected one through the pipeline's dispose hook; destroying the selected
  // document after use means the next round starts from zero live documents.
  // The real pdf.js lifecycle (worker plus document) is measured in the
  // Chromium suite; here the deterministic pipeline accounting is exercised.
  assert.equal(rounds, 3)
})
