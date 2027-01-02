import {
  activeEditorPolicy,
  type EditorPolicy, type EffectiveRenderSettings,
} from '@resume-studio/config/editor-policy'
import { renderDocx as renderDocxDocument } from '@resume-studio/document-render/docx'
import type { Resume } from './document.ts'

// The Word export's generation core lives in the shared document/render
// package (RS-009 E5): the prototype downloads through the same validated
// record boundary the PDF preview and the parity fixtures use, so there is
// exactly one Word engine and one policy interpretation. This module is the
// browser-facing adapter: it preserves the prototype's Blob-returning
// download contract while delegating validation, snapshot isolation and
// generation to the shared core.
export async function renderDocx(resume: Resume, settings: EffectiveRenderSettings, policy: EditorPolicy = activeEditorPolicy): Promise<Blob> {
  const { bytes } = await renderDocxDocument(resume, settings, policy)
  return new Blob([bytes])
}
