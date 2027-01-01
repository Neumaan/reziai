import type { EffectiveRenderSettings } from '@resume-studio/config/editor-policy'
import { hasContent, sectionLabels, type Resume } from './document.ts'
import type { PDFDocumentProxy } from 'pdfjs-dist'

export function inspectReadingOrder(text: string, resume: Resume, settings: EffectiveRenderSettings) {
  const expected = settings.sectionOrder.filter((section) => hasContent(resume, section))
  const lines = text.split('\n').map((line) => line.trim().toUpperCase())
  const detected = expected.map((section) => ({ name: sectionLabels[section], position: lines.indexOf(sectionLabels[section].toUpperCase()) }))
  const missing = detected.filter(({ position }) => position === -1).map(({ name }) => name)
  const found = detected.filter(({ position }) => position !== -1)
  const outOfOrder = found.some(({ position }, index) => index > 0 && position < found[index - 1].position)
  return { headings: found.sort((left, right) => left.position - right.position).map(({ name }) => name), missing, outOfOrder }
}

export async function extractPdfText(pdf: PDFDocumentProxy): Promise<string> {
  const pages: string[] = []
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number)
    const content = await page.getTextContent()
    let text = ''
    let baseline: number | undefined
    for (const item of content.items) {
      if (!('str' in item)) continue
      const y = item.transform[5]
      if (baseline !== undefined && Math.abs(y - baseline) > 4 && !text.endsWith('\n')) text += '\n'
      text += item.str
      if (item.hasEOL && !text.endsWith('\n')) text += '\n'
      baseline = y
    }
    pages.push(text.trim())
  }
  return pages.join('\n\n')
}
