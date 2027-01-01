import { useEffect, useRef, useState } from 'react'
import { Expand, FileText, LoaderCircle, Minus, Plus, ScanText } from 'lucide-react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { editorPaperDimensions, type EditorPaperSizeId } from '@resume-studio/config/editor-policy'
import type { Resume } from './document.ts'
import type { RenderedResume } from './pdf.tsx'
import { extractPdfText, inspectReadingOrder } from './inspection.ts'

export function usePreview(resume: Resume, fit: boolean) {
  const [state, setState] = useState<{ source: Resume; fit: boolean; rendered?: RenderedResume; error?: string } | null>(null)

  useEffect(() => {
    let current = true
    const timer = setTimeout(async () => {
      try {
        const { renderResume } = await import('./pdf')
        if (!current) return
        const rendered = await renderResume(resume, fit, () => current)
        if (!current) {
          await rendered.pdf.loadingTask.destroy()
          return
        }
        setState({ source: resume, fit, rendered })
      } catch (error) {
        if (current) setState({ source: resume, fit, error: error instanceof Error ? error.message : 'Preview could not be generated' })
      }
    }, 175)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [resume, fit])

  useEffect(() => {
    const document = state?.rendered?.pdf
    return () => { if (document) void document.loadingTask.destroy() }
  }, [state?.rendered?.pdf])

  const pending = state?.source !== resume || state?.fit !== fit
  return { rendered: state?.rendered, current: pending ? undefined : state?.rendered, error: pending ? undefined : state?.error, pending }
}

function PDFPage({ document, number, width }: { document: PDFDocumentProxy; number: number; width: number }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState(editorPaperDimensions.LETTER.height / editorPaperDimensions.LETTER.width)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    let cancel: (() => void) | undefined
    setError(false)
    void document.getPage(number).then(async (page) => {
      const target = canvas.current
      if (!active || !target) return
      const base = page.getViewport({ scale: 1 })
      setRatio(base.height / base.width)
      const backing = Math.min(window.devicePixelRatio || 1, 2)
      const viewport = page.getViewport({ scale: width / base.width * backing })
      const buffer = window.document.createElement('canvas')
      buffer.width = Math.ceil(viewport.width)
      buffer.height = Math.ceil(viewport.height)
      const task = page.render({ canvas: buffer, viewport })
      cancel = () => task.cancel()
      await task.promise
      if (!active) return
      target.width = buffer.width
      target.height = buffer.height
      target.getContext('2d')?.drawImage(buffer, 0, 0)
    }).catch(() => { if (active) setError(true) })
    return () => { active = false; cancel?.() }
  }, [document, number, width])

  return <div className="paper" style={{ width, aspectRatio: 1 / ratio }}>
    {error ? <p className="paper-error">Page preview unavailable.</p> : null}
    <canvas ref={canvas} role="img" aria-label={`Resume preview, page ${number}`} />
  </div>
}

export function Preview({ rendered, pending, error, fit, setFit, pageSize }:
  ReturnType<typeof usePreview> & { fit: boolean; setFit: (value: boolean) => void; pageSize: EditorPaperSizeId }) {
  const viewport = useRef<HTMLDivElement>(null)
  const [available, setAvailable] = useState(640)
  const [zoom, setZoom] = useState(100)
  const [inspect, setInspect] = useState(false)
  const [extraction, setExtraction] = useState<{ document: PDFDocumentProxy; text?: string }>()
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setAvailable(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (!inspect || !rendered) return
    let current = true
    void extractPdfText(rendered.pdf).then((text) => {
      if (current) setExtraction({ document: rendered.pdf, text })
    }).catch(() => {
      if (current) setExtraction({ document: rendered.pdf })
    })
    return () => { current = false }
  }, [inspect, rendered])
  const width = Math.round(Math.min(640, Math.max(200, available - 42)) * zoom / 100)
  const count = rendered?.pdf.numPages
  const fitStatus = fit && !pending && count && (count > 1 ? 'More than one page at minimum size' : rendered.fitScale < 1 ? 'Layout condensed' : 'Fits on one page')
  const extracted = extraction?.document === rendered?.pdf ? extraction : undefined
  const readingOrder = rendered && extracted?.text ? inspectReadingOrder(extracted.text, rendered.resume, rendered.settings) : undefined
  return <section className="preview-panel" aria-label="Document preview">
    <div className="preview-toolbar">
      <div className="preview-title"><FileText size={16} /> <strong>Preview</strong><span className="preview-size">{pageSize === 'LETTER' ? 'US Letter' : 'A4'}</span></div>
      <div className="preview-controls">
        <button className={`button fit-button ${inspect ? 'selected' : ''}`} title="Inspect the text extracted from the PDF" aria-label="Extracted text"
          aria-pressed={inspect} onClick={() => setInspect(!inspect)}><ScanText size={16} /><span className="inspect-label">Extracted text</span></button>
        <button className={`button fit-button ${fit ? 'selected' : ''}`} aria-pressed={fit} onClick={() => setFit(!fit)}><Expand size={15} /> <span>Fit to one page</span></button>
      </div>
    </div>
    <div className="preview-viewport" ref={viewport}>
      {inspect ? <div className="inspection">
        <h2>Text extracted from your PDF</h2>
        <p>This view uses the studio’s PDF parser. Employer systems may read the file differently.</p>
        {!extracted && <p role="status">{error || 'Extracting text…'}</p>}
        {extracted && extracted.text === undefined && <p role="status">The parser could not read this PDF.</p>}
        {readingOrder && <div className="inspection-findings">
          {readingOrder.headings.length > 0 && <p><strong>Detected sections</strong> {readingOrder.headings.join(' → ')}</p>}
          {readingOrder.missing.length > 0 && <p><strong>Missing headings</strong> {readingOrder.missing.join(', ')}</p>}
          {readingOrder.outOfOrder && <p><strong>Check section order.</strong> The PDF text differs from the editor’s order.</p>}
        </div>}
        {extracted?.text !== undefined && <pre>{extracted.text || 'No selectable text was found.'}</pre>}
      </div> : <div className="paper-stack">
        {!!rendered && Array.from({ length: rendered.pdf.numPages }, (_, i) =>
          <PDFPage document={rendered.pdf} number={i + 1} width={width} key={i} />)}
        {!rendered && <div className="paper paper-placeholder" style={{ width, aspectRatio: editorPaperDimensions[pageSize].width / editorPaperDimensions[pageSize].height }}>
          {error ? <p className="paper-error">{error}</p> : <LoaderCircle className="spinner" size={24} aria-label="Rendering preview" />}
        </div>}
      </div>}
    </div>
    <div className="preview-footer">
      <span aria-live="polite">{error ? 'Preview failed' : fitStatus || (pending ? 'Updating preview…' : `${count} ${count === 1 ? 'page' : 'pages'}`)}</span>
      {!inspect && <div className="zoom-tools">
        <button className="icon-button" aria-label="Zoom out" disabled={zoom <= 60} onClick={() => setZoom(zoom - 10)}><Minus size={16} /></button>
        <button className="zoom-number" title="Reset zoom" onClick={() => setZoom(100)}>{zoom}%</button>
        <button className="icon-button" aria-label="Zoom in" disabled={zoom >= 150} onClick={() => setZoom(zoom + 10)}><Plus size={16} /></button>
      </div>}
    </div>
  </section>
}
