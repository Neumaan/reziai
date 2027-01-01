import { Document, Font, Link, Page, Text, View, pdf } from '@react-pdf/renderer'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import latoRegular from '@fontsource/lato/files/lato-latin-400-normal.woff?url'
import latoBold from '@fontsource/lato/files/lato-latin-700-normal.woff?url'
import loraRegular from '@fontsource/lora/files/lora-latin-400-normal.woff?url'
import loraBold from '@fontsource/lora/files/lora-latin-700-normal.woff?url'
import { defaultEditorPolicy, renderInputsFor, type RenderInputs } from '@resume-studio/config/editor-policy'
import { contactItems, fittedResume, hasContent, hasEntryContent, safeLink, sectionLabels, type Resume } from './document'

Font.register({ family: 'Lato', fonts: [{ src: latoRegular }, { src: latoBold, fontWeight: 700 }] })
Font.register({ family: 'Lora', fonts: [{ src: loraRegular }, { src: loraBold, fontWeight: 700 }] })
Font.registerHyphenationCallback((word) => [word])
GlobalWorkerOptions.workerSrc = workerUrl

export type RenderedResume = { resume: Resume; blob: Blob; pdf: PDFDocumentProxy; fitScale: number; inputs: RenderInputs }
const ink = '#202634'
const muted = '#465365'

function ResumePDF({ resume }: { resume: Resume }) {
  const { basics, metadata } = resume
  const { font, fontSize, margins, pageSize, spacing, template } = metadata
  const modern = template === 'modern'
  const accent = modern ? '#2556c8' : ink
  const contacts = contactItems(basics)
  const regular = { fontSize, lineHeight: 1.16 * spacing + 0.1 }
  return (
    <Document title={resume.title} author={basics.name} language="en">
      <Page size={pageSize} style={{ padding: margins, fontFamily: font, color: ink, ...regular }}>
        <View style={{ marginBottom: 17 * spacing, textAlign: modern ? 'left' : 'center' }} wrap={false}>
          {basics.name.trim() ? <Text style={{ fontSize: fontSize * 2.35, lineHeight: 1.18, fontWeight: 700, color: accent }}>{basics.name}</Text> : null}
          {basics.headline.trim() ? <Text style={{ marginTop: 4 * spacing, fontSize: fontSize * 1.13, lineHeight: 1.23, fontWeight: 700 }}>{basics.headline}</Text> : null}
          {contacts.length > 0 ? <Text style={{ marginTop: 6 * spacing, fontSize: fontSize * 0.88, color: muted }}>
            {contacts.map(({ text, url }, index) =>
              <Text key={index}>{index > 0 ? '   |   ' : ''}{url ? <Link src={url} style={{ color: muted, textDecoration: 'none' }}>{text}</Link> : text}</Text>)}
          </Text> : null}
        </View>
        {metadata.sectionOrder.filter((section) => hasContent(resume, section)).map((section) =>
          <View key={section} style={{ marginBottom: 13 * spacing }}>
            <Text minPresenceAhead={fontSize * 1.9} style={{
              fontSize: fontSize * 0.92, fontWeight: 700, color: accent,
              marginBottom: 5 * spacing, paddingBottom: 3 * spacing, borderBottomWidth: 0.6,
              borderBottomColor: modern ? '#b9c9f2' : '#afb6c0',
            }}>{sectionLabels[section].toUpperCase()}</Text>
            {section === 'summary' ? <Text orphans={2} widows={2}>{resume.summary.trim()}</Text>
              : section === 'skills' ? <Text>{resume.skills.filter((skill) => skill.trim()).join(', ')}</Text>
              : resume[section].filter(hasEntryContent).map((entry) =>
                <View key={entry.id} style={{ marginBottom: 8 * spacing }}>
                  <View minPresenceAhead={entry.bullets.some(({ text }) => text.trim()) ? fontSize * 1.35 : 0} wrap={false}>
                    {entry.title.trim() || entry.dates.trim() ? <Text style={{ fontWeight: 700 }}>
                      {entry.title.trim()}
                      {entry.dates.trim() ? <Text style={{ fontWeight: 400, color: muted }}>
                        {entry.title.trim() ? '  |  ' : ''}{entry.dates.trim()}
                      </Text> : null}
                    </Text> : null}
                    {entry.organization.trim() ? <Text style={{ color: muted, fontSize: fontSize * 0.91, marginTop: 1 }}>{entry.organization}</Text> : null}
                    {entry.url.trim() ? <Text style={{ marginTop: 2, fontSize: fontSize * 0.86 }}>
                      {safeLink(entry.url) ? <Link src={safeLink(entry.url)!} style={{ color: accent }}>{entry.url}</Link> : entry.url}
                    </Text> : null}
                  </View>
                  {entry.bullets.filter(({ text }) => text.trim()).map(({ id, text }) =>
                    <Text key={id} orphans={2} widows={2} style={{ marginLeft: 9, marginTop: 2 * spacing }}>{'•  '}{text.trim()}</Text>)}
                </View>)}
          </View>)}
      </Page>
    </Document>
  )
}

// One-page fitting is owned by the shared editor policy contract; the pure
// transformation lives with the document model (fittedResume in document.ts)
// and this renderer only applies the policy's scale ladder.
let renderQueue: Promise<unknown> = Promise.resolve()

export function renderResume(resume: Resume, onePage: boolean, isCurrent = () => true): Promise<RenderedResume> {
  const result = renderQueue.then(() => buildPreview(resume, onePage, isCurrent))
  renderQueue = result.catch(() => undefined)
  return result
}

async function buildPreview(resume: Resume, onePage: boolean, isCurrent: () => boolean): Promise<RenderedResume> {
  const scales = onePage ? defaultEditorPolicy.onePageFit.scaleLadder : [1]
  for (const [index, scale] of scales.entries()) {
    if (!isCurrent()) throw new Error('Preview superseded')
    const effective = fittedResume(resume, scale, defaultEditorPolicy)
    // Retain the source bytes for download while PDF.js transfers its own buffer.
    const blob = await pdf(<ResumePDF resume={effective} />).toBlob()
    const document = await getDocument({ data: await blob.arrayBuffer() }).promise
    if (!isCurrent()) {
      await document.loadingTask.destroy()
      throw new Error('Preview superseded')
    }
    if (document.numPages === 1 || index === scales.length - 1) {
      return { resume: effective, blob, pdf: document, fitScale: scale, inputs: renderInputsFor(effective.metadata, defaultEditorPolicy) }
    }
    await document.loadingTask.destroy()
  }
  throw new Error('No page was generated')
}
