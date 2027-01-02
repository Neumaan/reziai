import { AlignmentType, Document, ExternalHyperlink, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import {
  activeEditorPolicy, editorPaperDimensions, isSafeRendererMeasure, renderInputsFor, rendererUnitConversions,
  type EditorPolicy, type EffectiveRenderSettings, type RenderInputs,
} from '@resume-studio/config/editor-policy'
import { contactItems, hasContent, hasEntryContent, safeLink, sectionLabels, snapshotResumeContent, type ResumeContent } from './content.ts'
import { validateRenderInputs } from './validate.ts'

// RS-009 E5 — the shared Word generation core, moved from the prototype's
// exports.ts behind the versioned render-input contract. The generator
// consumes ONLY the record's validated frozen settings and a content snapshot
// captured before validation (#264), so the emitted XML can never disagree
// with the recorded evidence, and every converted measure comes from the
// shared contract's authoritative conversions — the export defines no second
// geometry or rounding source (RS-009 configuration authority).
//
// Both entries validate BEFORE any generation work: invalid content, an
// unsafe/impostor record or unsafe settings throw at the boundary with zero
// bytes generated. The result carries the exact frozen record that describes
// the emitted bytes, so callers and parity fixtures can assert byte/evidence
// agreement without trusting the generator.

export type DocxRenderResult = {
  // The bytes wrap the ArrayBuffer produced by the packer (offset 0, full
  // length), so consumers can construct platform blobs without casts.
  bytes: Uint8Array<ArrayBuffer>
  inputs: RenderInputs
}

function buildWordDocument(resume: ResumeContent, settings: EffectiveRenderSettings): Document {
  const { basics } = resume
  const size = rendererUnitConversions.fontHalfPoints(settings.fontSize)
  const nameSize = rendererUnitConversions.nameFontHalfPoints(size)
  const line = rendererUnitConversions.lineSpacingTwips(settings.spacing)
  const sectionGap = rendererUnitConversions.sectionGapTwips(settings.spacing)
  const font = settings.font
  const accent = settings.template === 'modern' ? '2556C8' : '202634'
  const alignment = settings.template === 'classic' ? AlignmentType.CENTER : AlignmentType.LEFT
  // Defensive: the derived measures are deterministic functions of validated
  // inputs; assert them so a future conversion change cannot emit non-finite
  // or non-integer values into the Open XML without failing loudly.
  for (const measure of [size, nameSize, line, sectionGap]) {
    if (!isSafeRendererMeasure(measure)) throw new RangeError(`Unsafe derived renderer measure: ${String(measure)}`)
  }
  const paragraphs: Paragraph[] = []
  if (basics.name.trim()) paragraphs.push(new Paragraph({ alignment, children: [new TextRun({ text: basics.name, size: nameSize, bold: true, color: accent })] }))
  if (basics.headline.trim()) paragraphs.push(new Paragraph({ alignment, children: [new TextRun({ text: basics.headline, bold: true })] }))
  const contact = contactItems(basics).flatMap(({ text, url }, index) => [
    ...(index > 0 ? [new TextRun('   |   ')] : []),
    url ? new ExternalHyperlink({ link: url, children: [new TextRun({ text, style: 'Hyperlink' })] }) : new TextRun(text),
  ])
  if (contact.length) paragraphs.push(new Paragraph({ alignment, spacing: { after: 130 }, children: contact }))

  for (const section of settings.sectionOrder) {
    if (!hasContent(resume, section)) continue
    paragraphs.push(new Paragraph({
      heading: HeadingLevel.HEADING_1, keepNext: true, spacing: { before: sectionGap, after: 55 },
      children: [new TextRun({ text: sectionLabels[section].toUpperCase(), size, bold: true, color: accent, font })],
    }))
    if (section === 'summary') {
      for (const paragraph of resume.summary.trim().split(/\n+/)) paragraphs.push(new Paragraph(paragraph))
    } else if (section === 'skills') {
      paragraphs.push(new Paragraph(resume.skills.filter((skill) => skill.trim()).join(', ')))
    } else {
      for (const entry of resume[section].filter(hasEntryContent)) {
        const title = entry.title.trim()
        const dates = entry.dates.trim()
        if (title || dates) paragraphs.push(new Paragraph({
          keepNext: Boolean(entry.organization.trim() || entry.url.trim() || entry.bullets.some(({ text }) => text.trim())),
          spacing: { before: 70 },
          children: [new TextRun({ text: title, bold: true }), new TextRun({ text: [title && dates ? '  |  ' : '', dates].join(''), color: '465365' })],
        }))
        if (entry.organization.trim()) paragraphs.push(new Paragraph({ children: [new TextRun({ text: entry.organization, color: '465365' })] }))
        if (entry.url.trim()) {
          const link = safeLink(entry.url)
          paragraphs.push(new Paragraph({
            children: [link ? new ExternalHyperlink({ link, children: [new TextRun({ text: entry.url, style: 'Hyperlink' })] }) : new TextRun(entry.url)],
          }))
        }
        for (const bullet of entry.bullets.filter(({ text }) => text.trim())) {
          paragraphs.push(new Paragraph({ bullet: { level: 0 }, children: [new TextRun(bullet.text.trim())] }))
        }
      }
    }
  }

  const margin = rendererUnitConversions.marginTwips(settings.margins)
  // Page geometry derives from the contract's registered paper dimensions
  // through the SAME authoritative twip conversion the geometry validation
  // uses; the export defines no second geometry or rounding source
  // (RS-009 configuration authority).
  const dimensions = {
    width: rendererUnitConversions.paperTwips(editorPaperDimensions[settings.pageSize].width),
    height: rendererUnitConversions.paperTwips(editorPaperDimensions[settings.pageSize].height),
  }
  return new Document({
    title: resume.title,
    creator: basics.name,
    styles: { default: { document: { run: { font, size, color: '202634' }, paragraph: { spacing: { line, after: 45 } } } } },
    sections: [{
      properties: { page: { size: dimensions, margin: { top: margin, bottom: margin, left: margin, right: margin } } },
      children: paragraphs,
    }],
  })
}

/**
 * Generate the resume Word document from an existing versioned render-input
 * record. The record is revalidated from a private single-read snapshot at
 * this boundary (#264), the content is snapshot-validated, and the returned
 * `inputs` are the exact frozen evidence describing the emitted bytes.
 */
export async function renderDocxFromInputs(inputs: unknown, content: unknown, policy: EditorPolicy = activeEditorPolicy): Promise<DocxRenderResult> {
  const record = validateRenderInputs(inputs, policy)
  const snapshot = snapshotResumeContent(content)
  // The record's settings are a freshly materialized, frozen snapshot produced
  // by the record boundary's own validation, so they ARE effective render
  // settings; the emitted XML and the returned evidence share one immutable
  // object and can never disagree.
  const attempt = record.settings as EffectiveRenderSettings
  const blob = await Packer.toBlob(buildWordDocument(snapshot, attempt))
  const buffer = await blob.arrayBuffer()
  return { bytes: new Uint8Array(buffer), inputs: record }
}

/**
 * Generate the resume Word document from renderer-safe effective settings.
 * The settings are captured and validated through the config contract's
 * record boundary (`renderInputsFor` snapshots before validating), and the
 * returned record is the authoritative evidence of the emitted bytes.
 */
export async function renderDocx(content: unknown, settings: EffectiveRenderSettings, policy: EditorPolicy = activeEditorPolicy): Promise<DocxRenderResult> {
  return renderDocxFromInputs(renderInputsFor(settings, policy), content, policy)
}
