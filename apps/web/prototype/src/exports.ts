import { AlignmentType, Document, ExternalHyperlink, HeadingLevel, Packer, Paragraph, TextRun } from 'docx'
import { editorPaperDimensions, type EffectiveRenderSettings } from '@resume-studio/config/editor-policy'
import { contactItems, hasContent, hasEntryContent, safeLink, sectionLabels, type Resume } from './document.ts'

// The Word export consumes the same renderer-safe effective settings as the
// PDF preview and plain-text export; the saved preferences never reach the
// generator directly.
export async function renderDocx(resume: Resume, settings: EffectiveRenderSettings): Promise<Blob> {
  const { basics } = resume
  const size = Math.round(settings.fontSize * 2)
  const line = Math.round(276 * settings.spacing)
  const font = settings.font
  const accent = settings.template === 'modern' ? '2556C8' : '202634'
  const alignment = settings.template === 'classic' ? AlignmentType.CENTER : AlignmentType.LEFT
  const paragraphs: Paragraph[] = []
  if (basics.name.trim()) paragraphs.push(new Paragraph({ alignment, children: [new TextRun({ text: basics.name, size: Math.round(size * 2.35), bold: true, color: accent })] }))
  if (basics.headline.trim()) paragraphs.push(new Paragraph({ alignment, children: [new TextRun({ text: basics.headline, bold: true })] }))
  const contact = contactItems(basics).flatMap(({ text, url }, index) => [
    ...(index > 0 ? [new TextRun('   |   ')] : []),
    url ? new ExternalHyperlink({ link: url, children: [new TextRun({ text, style: 'Hyperlink' })] }) : new TextRun(text),
  ])
  if (contact.length) paragraphs.push(new Paragraph({ alignment, spacing: { after: 130 }, children: contact }))

  for (const section of settings.sectionOrder) {
    if (!hasContent(resume, section)) continue
    paragraphs.push(new Paragraph({
      heading: HeadingLevel.HEADING_1, keepNext: true, spacing: { before: Math.round(155 * settings.spacing), after: 55 },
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

  const margin = Math.round(settings.margins * 20)
  // Page geometry derives from the contract's registered paper dimensions
  // (PDF points converted to twips); the export defines no second geometry
  // source (RS-009 configuration authority).
  const dimensions = {
    width: Math.round(editorPaperDimensions[settings.pageSize].width * 20),
    height: Math.round(editorPaperDimensions[settings.pageSize].height * 20),
  }
  return Packer.toBlob(new Document({
    title: resume.title,
    creator: basics.name,
    styles: { default: { document: { run: { font, size, color: '202634' }, paragraph: { spacing: { line, after: 45 } } } } },
    sections: [{
      properties: { page: { size: dimensions, margin: { top: margin, bottom: margin, left: margin, right: margin } } },
      children: paragraphs,
    }],
  }))
}

