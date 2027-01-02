import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  activeEditorPolicy, defaultEditorPolicy, editorPaperDimensions, editorPolicySchema,
  renderInputsFor, rendererUnitConversions, resolveEffectiveRenderSettings,
  type EditorPolicy, type EffectiveRenderSettings,
} from '@resume-studio/config/editor-policy'
import { hasContent, safeLink, sectionLabels, type ResumeContent, type Section } from '../src/content.ts'
import { renderDocx, renderDocxFromInputs } from '../src/docx.ts'
import { renderPdf } from '../src/render.ts'
import { renderWithAdaptiveFit } from '../src/pipeline.ts'
import { extractItems, fixtureResume, longFixtureResume, prefs, settingsFromPrefs, zipEntries, type Generated } from './fixtures.ts'

// RS-009 E5 — actual document parity verification. Every assertion inspects
// GENERATED ARTIFACTS (PDF bytes through pdf.js text/annotation/metadata
// reads; DOCX bytes through the Open XML container), not configuration
// objects or renderer metadata.
//
// Established parity guarantees (PDF <-> DOCX, same content + same record):
//   - candidate-approved content preservation (every non-empty field, entry
//     and bullet reaches both formats, XML-escaped where the format requires)
//   - section order and completeness (each content-bearing section exactly
//     once, in the recorded order, in BOTH formats' reading order)
//   - page dimensions and margins (PDF points and DOCX twips both derive
//     from the contract's registered paper dimensions and conversions)
//   - typography settings (DOCX half-points/line spacing exactly; PDF name
//     size at the recorded fontSize x the document's fixed factor)
//   - supported links (mailto/https preserved as real hyperlinks in both)
//   - document metadata (PDF Title/Author from candidate-approved content)
//   - evidence consistency (the frozen record's conversions are exactly what
//     both formats emit; adaptive-fit evidence carries the fitted values that
//     the selected bytes were generated from)
//   - invalid input rejection (both renderers reject before byte generation)
//
// Deliberately NOT claimed (rendering semantics differ between the PDF and
// Word engines): pixel-identical layout, identical line breaking, identical
// glyph metrics, and DOCX adaptive fitting (the Word export renders the
// caller's record as-is; one-page fitting is a PDF preview/export concern).

type Combo = {
  label: string
  content?: ResumeContent
  settingsOverrides: Record<string, unknown>
  policy?: EditorPolicy
  contentAssertions?: 'full' | 'geometry-only'
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function expectedContentStrings(content: ResumeContent): string[] {
  const strings = [content.basics.name, content.basics.headline, content.summary, ...content.skills]
  for (const section of ['experience', 'education', 'projects', 'certifications'] as const) {
    for (const entry of content[section]) {
      strings.push(entry.title, entry.organization, entry.dates)
      for (const bullet of entry.bullets) strings.push(bullet.text)
    }
  }
  return strings.map((value) => value.trim()).filter(Boolean)
}

function orderedHeadings(content: ResumeContent, order: readonly Section[]): string[] {
  return order.filter((section) => hasContent(content, section)).map((section) => sectionLabels[section].toUpperCase())
}

async function openPdf(blob: Blob): Promise<Generated['doc']> {
  const data = new Uint8Array(await blob.arrayBuffer())
  return pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false }).promise
}

async function renderBoth(content: ResumeContent, settings: EffectiveRenderSettings, policy: EditorPolicy) {
  const pdf = await renderPdf(content, settings, policy)
  const doc = await openPdf(pdf.blob)
  const docx = await renderDocx(content, settings, policy)
  return {
    pdfDoc: doc,
    pdfInputs: pdf.inputs,
    docxFiles: zipEntries(Buffer.from(docx.bytes)),
    docxInputs: docx.inputs,
  }
}

const combos: Combo[] = [
  // Paper size x template x font at default typography (the full catalog).
  ...(['LETTER', 'A4'] as const).flatMap((pageSize) =>
    (['classic', 'modern'] as const).flatMap((template) =>
      (['Lato', 'Lora'] as const).map((font) => ({
        label: `${pageSize}/${template}/${font}`,
        settingsOverrides: { pageSize, template, font },
      })))),
  // Typography control boundaries.
  { label: 'fontSize min 8.5', settingsOverrides: { fontSize: activeEditorPolicy.typography.fontSize.min } },
  { label: 'fontSize max 15', settingsOverrides: { fontSize: activeEditorPolicy.typography.fontSize.max } },
  { label: 'margins min 24', settingsOverrides: { margins: activeEditorPolicy.typography.margins.min } },
  { label: 'margins max 72', settingsOverrides: { margins: activeEditorPolicy.typography.margins.max } },
  { label: 'spacing min 0.75', settingsOverrides: { spacing: activeEditorPolicy.typography.spacing.min } },
  { label: 'spacing max 1.45', settingsOverrides: { spacing: activeEditorPolicy.typography.spacing.max } },
  // Near-boundary geometry: the largest policy-bounded LETTER margins that
  // keep a comfortably renderable usable area in BOTH representations
  // (4pt / 80 twips). The exact twip-collapse boundary (305.97 -> 2 twips)
  // is covered by the Word boundary suite.
  { label: 'near-boundary LETTER margins 304', settingsOverrides: { margins: 304, pageSize: 'LETTER' }, contentAssertions: 'geometry-only' },
  // Section-order fixtures.
  { label: 'reversed section order', settingsOverrides: { sectionOrder: [...activeEditorPolicy.sections.ids].reverse(), pageSize: 'A4', template: 'modern', font: 'Lora' } },
  { label: 'custom section order', settingsOverrides: { sectionOrder: ['skills', 'experience', 'summary', 'education', 'projects', 'certifications'], pageSize: 'A4', template: 'modern', font: 'Lora' } },
]

test('PDF/DOCX parity matrix: content, order, geometry, typography, links and evidence agree across formats', async () => {
  const content = fixtureResume()
  for (const combo of combos) {
    const settings = settingsFromPrefs(prefs(combo.settingsOverrides as never))
    const policy = combo.policy ?? activeEditorPolicy
    const { pdfDoc, pdfInputs, docxFiles, docxInputs } = await renderBoth(content, settings, policy)
    try {
      const record = pdfInputs
      assert.deepEqual({ ...docxInputs.settings }, { ...record.settings }, `${combo.label}: both formats share one record`)
      const dimensions = editorPaperDimensions[record.settings.pageSize]
      const page = await pdfDoc.getPage(1)

      // --- page dimensions: PDF points and DOCX twips from one contract ---
      assert.ok(Math.abs(page.view[2]! - dimensions.width) < 0.05, `${combo.label}: PDF page width is the registered ${record.settings.pageSize} width`)
      assert.ok(Math.abs(page.view[3]! - dimensions.height) < 0.05, `${combo.label}: PDF page height is the registered height`)
      const documentXml = docxFiles.get('word/document.xml') ?? ''
      assert.ok(documentXml.includes(`w:w="${rendererUnitConversions.paperTwips(dimensions.width)}"`), `${combo.label}: DOCX page width is the contract twip conversion`)
      assert.ok(documentXml.includes(`w:h="${rendererUnitConversions.paperTwips(dimensions.height)}"`), `${combo.label}: DOCX page height is the contract twip conversion`)
      const pdfWidthPt = page.view[2]!
      const docxWidthPt = rendererUnitConversions.paperTwips(dimensions.width) / 20
      assert.ok(Math.abs(pdfWidthPt - docxWidthPt) <= 0.05, `${combo.label}: the two formats agree on the page width to within twip rounding`)

      // --- margins: DOCX exact; PDF text starts inside the padded area ---
      const expectedMarginTwips = rendererUnitConversions.marginTwips(record.settings.margins)
      for (const side of ['top', 'left', 'bottom', 'right']) {
        assert.ok(documentXml.includes(`w:${side}="${expectedMarginTwips}"`), `${combo.label}: DOCX ${side} margin is the contract conversion`)
      }
      const pageWidthTwips = rendererUnitConversions.paperTwips(dimensions.width)
      const pageHeightTwips = rendererUnitConversions.paperTwips(dimensions.height)
      assert.ok(pageWidthTwips - 2 * expectedMarginTwips > 0 && pageHeightTwips - 2 * expectedMarginTwips > 0, `${combo.label}: usable DOCX area stays positive`)

      // --- typography: DOCX exact measures; PDF name at the recorded factor ---
      const stylesXml = docxFiles.get('word/styles.xml') ?? ''
      assert.ok(stylesXml.includes(`w:val="${rendererUnitConversions.fontHalfPoints(record.settings.fontSize)}"`), `${combo.label}: DOCX default font size is the record conversion`)
      assert.ok(stylesXml.includes(`w:line="${rendererUnitConversions.lineSpacingTwips(record.settings.spacing)}"`), `${combo.label}: DOCX line spacing is the record conversion`)

      const items = await extractItems(pdfDoc)
      assert.ok(items.length > 0, `${combo.label}: the PDF contains extractable text`)

      // --- margins reach the PDF bytes: text starts inside the padding ---
      const minX = Math.min(...items.map(({ x }) => x))
      const maxX = Math.max(...items.map(({ x }) => x))
      const maxY = Math.max(...items.map(({ y }) => y))
      const minY = Math.min(...items.map(({ y }) => y))
      assert.ok(minX >= record.settings.margins - 2, `${combo.label}: PDF text starts at or after the recorded margins (${minX})`)
      assert.ok(maxX <= dimensions.width - record.settings.margins + 2, `${combo.label}: PDF text stays inside the right margin`)
      assert.ok(maxY <= dimensions.height - record.settings.margins + 2 && minY >= record.settings.margins - 2, `${combo.label}: PDF text stays inside the vertical margins`)

      // --- document metadata from candidate-approved content ---
      const info = (await pdfDoc.getMetadata()).info
      assert.equal(info.Title, content.title, `${combo.label}: the PDF document title is the resume title`)
      assert.equal(info.Author, content.basics.name, `${combo.label}: the PDF document author is the candidate name`)

      if (combo.contentAssertions === 'geometry-only') continue

      // --- content preservation: every string reaches BOTH formats ---
      const fullPdfText = items.map(({ text }) => text).join(' ').replace(/\s+/g, ' ')
      for (const expected of expectedContentStrings(content)) {
        assert.ok(fullPdfText.includes(expected), `${combo.label}: the PDF text contains ${JSON.stringify(expected.slice(0, 40))}`)
        assert.ok(documentXml.includes(escapeXml(expected)), `${combo.label}: the DOCX body contains ${JSON.stringify(expected.slice(0, 40))}`)
      }

      // --- section order and completeness in BOTH formats' reading order ---
      const headings = orderedHeadings(content, record.settings.sectionOrder)
      assert.ok(headings.length >= 4, `${combo.label}: the fixture exercises multiple sections`)
      const pdfOrder = headings.map((heading) => items.findIndex(({ text }) => text.toUpperCase() === heading))
      assert.ok(pdfOrder.every((index) => index >= 0), `${combo.label}: every content-bearing section heading appears in the PDF`)
      assert.deepEqual([...pdfOrder], [...pdfOrder].sort((a, b) => a - b), `${combo.label}: the PDF heading order matches the record's section order`)
      for (const heading of headings) {
        assert.equal(items.filter(({ text }) => text.toUpperCase() === heading).length, 1, `${combo.label}: ${heading} appears exactly once in the PDF`)
        assert.equal(documentXml.split(`>${heading}<`).length - 1, 1, `${combo.label}: ${heading} appears exactly once in the DOCX`)
      }
      const docxOrder = headings.map((heading) => documentXml.indexOf(`>${heading}<`))
      assert.deepEqual([...docxOrder], [...docxOrder].sort((a, b) => a - b), `${combo.label}: the DOCX heading order matches the record's section order`)
      assert.deepEqual(pdfOrder.map((_, index) => index), docxOrder.map((_, index) => index), `${combo.label}: both formats agree on the heading sequence`)

      // --- typography reaches the PDF bytes: the name at the recorded size ---
      const name = items.find(({ text }) => text === content.basics.name)
      assert.ok(name, `${combo.label}: the candidate name is rendered in the PDF`)
      assert.ok(Math.abs(name.size - record.settings.fontSize * 2.35) < 0.3, `${combo.label}: the PDF name size ${name.size} reflects the recorded font size`)

      // --- supported links: real hyperlinks in BOTH formats ---
      const annotations = await page.getAnnotations()
      const annotationTargets = annotations.map(({ url, unsafeUrl }) => url ?? unsafeUrl).filter(Boolean)
      const websiteLink = safeLink(content.basics.website)
      assert.ok(annotationTargets.includes(websiteLink), `${combo.label}: the website renders as a live PDF link`)
      assert.ok(annotationTargets.includes(`mailto:${content.basics.email}`), `${combo.label}: the email renders as a live PDF mailto link`)
      const relsXml = docxFiles.get('word/_rels/document.xml.rels') ?? ''
      assert.ok(relsXml.includes(websiteLink!), `${combo.label}: the website is a DOCX hyperlink relationship`)
      assert.ok(relsXml.includes(`mailto:${content.basics.email}`), `${combo.label}: the email is a DOCX mailto relationship`)
      assert.ok(documentXml.includes('<w:hyperlink'), `${combo.label}: the DOCX body uses hyperlink elements`)
    } finally {
      await pdfDoc.loadingTask.destroy()
    }
  }
})

test('both formats reject the same invalid inputs before generating any bytes', async () => {
  const content = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  const invalidSettings = { ...settings, margins: 305.99, pageSize: 'LETTER' } as typeof settings
  await assert.rejects(renderPdf(content, invalidSettings), /usable area/,
    'the PDF boundary rejects collapsing geometry before bytes')
  await assert.rejects(renderDocx(content, invalidSettings), /usable area/,
    'the DOCX boundary rejects collapsing geometry before bytes')
  const malformedContent = { ...content, skills: 'oops' }
  await assert.rejects(renderPdf(malformedContent, settings), /Invalid render content:/,
    'the PDF boundary rejects malformed content before bytes')
  await assert.rejects(renderDocx(malformedContent, settings), /Invalid render content:/,
    'the DOCX boundary rejects malformed content before bytes')
  // Strings no format can encode faithfully are rejected by BOTH boundaries
  // with the SAME error, so the formats can never accept-then-mangle them
  // differently (adversarial-review reproduction: the preview dropped the
  // hostile character while the Word export wrote U+FFFD).
  const hostileStrings: unknown[] = [
    { ...content, basics: { ...content.basics, name: 'Alex \u0001 Morgan' } },
    { ...content, basics: { ...content.basics, headline: 'Broken \uD800 Headline' } },
  ]
  for (const hostile of hostileStrings) {
    await assert.rejects(renderPdf(hostile, settings), /no document format can encode faithfully/,
      'the PDF boundary rejects unencodable strings before bytes')
    await assert.rejects(renderDocx(hostile, settings), /no document format can encode faithfully/,
      'the DOCX boundary rejects unencodable strings before bytes')
  }
})

test('adaptive-fit evidence parity: the fitted record drives both formats\' emitted geometry', async () => {
  const content = longFixtureResume(6, 3)
  content.summary = 'Comprehensive summary. '.repeat(6)
  const base = settingsFromPrefs(prefs({}))
  const outcome = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage: true,
    generate: async (attemptSettings) => {
      const { blob } = await renderPdf(content, attemptSettings, activeEditorPolicy)
      const doc = await openPdf(blob)
      try {
        return { pages: doc.numPages, doc }
      } finally {
        if (doc.numPages > 1) await doc.loadingTask.destroy()
      }
    },
  })
  try {
    assert.equal(outcome.output.pages, 1, 'the fitted document fits on one page')
    assert.ok(outcome.fitScale < 1, 'a condensed rung was selected')
    // The selected attempt's PDF was generated from the exact fitted record.
    const items = await extractItems(outcome.output.doc)
    for (const bullet of content.experience.flatMap(({ bullets }) => bullets.map(({ text }) => text.trim()))) {
      assert.ok(items.some(({ text }) => text.includes(bullet)), 'the fitted PDF still contains every bullet')
    }
    const name = items.find(({ text }) => text === 'Taylor Longform')
    assert.ok(Math.abs(name.size - outcome.inputs.settings.fontSize * 2.35) < 0.3, 'the fitted PDF name size reflects the fitted record font size')
    // The SAME fitted record drives a Word document whose emitted geometry is
    // exactly the record's conversions — cross-format adaptive-fit evidence.
    const docx = await renderDocxFromInputs(outcome.inputs, content, activeEditorPolicy)
    const documentXml = zipEntries(Buffer.from(docx.bytes)).get('word/document.xml') ?? ''
    assert.ok(documentXml.includes(`w:left="${rendererUnitConversions.marginTwips(outcome.inputs.settings.margins)}"`),
      'mutation target: the Word geometry comes from the fitted record the selected PDF bytes were generated from')
    const stylesXml = zipEntries(Buffer.from(docx.bytes)).get('word/styles.xml') ?? ''
    assert.ok(stylesXml.includes(`w:val="${rendererUnitConversions.fontHalfPoints(outcome.inputs.settings.fontSize)}"`),
      'the Word typography comes from the fitted record')
    assert.deepEqual({ ...docx.inputs.settings }, { ...outcome.inputs.settings })
  } finally {
    await outcome.output.doc.loadingTask.destroy()
  }
})

test('an injected validated policy drives both formats (RS-003 fixture-driven consumption)', async () => {
  const content = fixtureResume()
  const permissive = editorPolicySchema.parse(structuredClone(defaultEditorPolicy) as never) as never as typeof defaultEditorPolicy
  ;(permissive.catalog as { paperSizes: string[] }).paperSizes = ['A4']
  ;(permissive.newDraftDefaults as { pageSize: string }).pageSize = 'A4'
  ;(permissive.typography.margins as { max: number }).max = 280
  const policy = editorPolicySchema.parse(permissive)
  // Resolve against the INJECTED policy: 200pt margins are within its bounds
  // (the active policy would clamp them to 72pt).
  const settings = resolveEffectiveRenderSettings({ ...(prefs({ pageSize: 'A4' }) as object), margins: 200 }, policy).settings
  const { pdfInputs, docxFiles, pdfDoc } = await renderBoth(content, settings, policy)
  try {
    assert.equal(pdfInputs.settings.margins, 200)
    assert.equal(pdfInputs.policyVersion, policy.version)
    const documentXml = docxFiles.get('word/document.xml') ?? ''
    assert.ok(documentXml.includes(`w:left="${rendererUnitConversions.marginTwips(200)}"`), 'the injected policy\'s wider margins reach the Word geometry')
    const items = await extractItems(pdfDoc)
    assert.ok(Math.min(...items.map(({ x }) => x)) >= 198, 'the injected policy\'s wider margins reach the PDF layout')
  } finally {
    await pdfDoc.loadingTask.destroy()
  }
})
