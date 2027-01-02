// RS-009 E5 — the shared document/render package. One render core (PDF and
// Word), one content contract and one record authority, consumed by the
// editor prototype and available to the future server-validated delivery
// path (RS-017) behind its own gates. Nothing here activates production
// delivery, publication or entitlements.
export * from './content.ts'
export type { AdaptiveFitOutcome } from './pipeline.ts'
export { renderWithAdaptiveFit } from './pipeline.ts'
export { ResumePDF } from './pdf-document.ts'
export { renderPdf, renderPdfFromInputs, type PdfRenderResult } from './render.ts'
export { renderDocx, renderDocxFromInputs, type DocxRenderResult } from './docx.ts'
export { validateRenderInputs } from './validate.ts'
