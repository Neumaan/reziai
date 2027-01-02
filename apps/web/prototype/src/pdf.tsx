import { Font } from '@react-pdf/renderer'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import latoRegular from '@fontsource/lato/files/lato-latin-400-normal.woff?url'
import latoBold from '@fontsource/lato/files/lato-latin-700-normal.woff?url'
import loraRegular from '@fontsource/lora/files/lora-latin-400-normal.woff?url'
import loraBold from '@fontsource/lora/files/lora-latin-700-normal.woff?url'
import {
  activeEditorPolicy, resolveEffectiveRenderSettings,
  type EffectiveRenderSettings, type RenderInputs,
} from '@resume-studio/config/editor-policy'
import { renderPdf } from '@resume-studio/document-render/pdf'
import { renderWithAdaptiveFit } from '@resume-studio/document-render/pipeline'
import type { Resume } from './document.ts'

Font.register({ family: 'Lato', fonts: [{ src: latoRegular }, { src: latoBold, fontWeight: 700 }] })
Font.register({ family: 'Lora', fonts: [{ src: loraRegular }, { src: loraBold, fontWeight: 700 }] })
GlobalWorkerOptions.workerSrc = workerUrl

export type RenderedResume = {
  resume: Resume
  settings: EffectiveRenderSettings
  blob: Blob
  pdf: PDFDocumentProxy
  fitScale: number
  inputs: RenderInputs
}

// One-page fitting is owned by the shared editor policy contract; the pure
// ladder and record live in render-pipeline.ts and this renderer only wires
// the real PDF generation and page counting into it.
let renderQueue: Promise<unknown> = Promise.resolve()

export function renderResume(resume: Resume, onePage: boolean, isCurrent = () => true): Promise<RenderedResume> {
  const result = renderQueue.then(() => buildPreview(resume, onePage, isCurrent))
  renderQueue = result.catch(() => undefined)
  return result
}

async function buildPreview(resume: Resume, onePage: boolean, isCurrent: () => boolean): Promise<RenderedResume> {
  // Resolve and validate the effective render settings BEFORE rendering
  // begins: the candidate's saved preferences are recovered against the
  // validated policy once, and every attempt — section selection and
  // ordering, template and font selection, typography, margins and spacing,
  // adaptive fitting and the recorded render-input evidence — consumes the
  // same authoritative effective settings.
  const { settings: base } = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy)
  const { output, settings, fitScale, inputs } = await renderWithAdaptiveFit({
    base,
    policy: activeEditorPolicy,
    onePage,
    isCurrent,
    // The generator owns the resources of a failed attempt: a partially
    // created loading task is destroyed here, before the error propagates,
    // because the pipeline never sees an output it could dispose. Byte
    // generation itself is delegated to the shared package entry, which
    // validates the attempt settings through the snapshotted record boundary
    // (#264) and generates from the frozen evidence values.
    generate: async (attemptSettings) => {
      // Retain the source bytes for download while PDF.js transfers its own buffer.
      const { blob } = await renderPdf(resume, attemptSettings, activeEditorPolicy)
      const loadingTask = getDocument({ data: await blob.arrayBuffer() })
      try {
        const document = await loadingTask.promise
        if (!isCurrent()) {
          // Superseded: the catch below destroys the loading task exactly once.
          throw new Error('Preview superseded')
        }
        return { pages: document.numPages, blob, pdf: document }
      } catch (error) {
        // The generator owns a failed or superseded attempt's resources and
        // releases them exactly once before the error propagates.
        await loadingTask.destroy()
        throw error
      }
    },
    // A rejected fit attempt owns a PDF.js document (and its worker); the
    // pipeline releases it exactly once before the next rung runs.
    dispose: (attempt) => attempt.pdf.loadingTask.destroy(),
  })
  return { resume, settings, blob: output.blob, pdf: output.pdf, fitScale, inputs }
}
