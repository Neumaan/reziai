import { useEffect, useState } from 'react'
import type { SavedRenderSettings } from '@resume-studio/config/editor-policy'
import { createId, emptyResume, sampleResume, type Resume, type ResumeContent } from './document.ts'
type Change = (resume: Resume) => Resume
export type Version = { id: string; name: string; date: string; resume: Resume }
type History = {
  resume: Resume
  undo: Resume[]
  redo: Resume[]
  versions: Version[]
  edit?: { field: string; timestamp: number }
  generation?: string
  cleared?: boolean
}
const key = 'resume-studio.workspace.v1'
const maxUndo = 50
const maxVersions = 30

function clearedHistory(generation?: string): History {
  return { resume: emptyResume(), undo: [], redo: [], versions: [], generation, cleared: true }
}

// Document-content validation is independent of the saved layout metadata: a
// null, missing, malformed or unsupported `metadata` value must never cause
// otherwise valid resume content — or a named version built from it — to be
// discarded (RS-009 destructive-restoration remediation).
export function isResumeContent(value: unknown): value is ResumeContent {
  if (!value || typeof value !== 'object') return false
  const resume = value as ResumeContent
  if (!resume.basics || typeof resume.title !== 'string' || typeof resume.id !== 'string') return false
  return ['name', 'headline', 'email', 'phone', 'location', 'website'].every((field) => typeof resume.basics[field as keyof ResumeContent['basics']] === 'string')
    && typeof resume.summary === 'string'
    && Array.isArray(resume.skills) && resume.skills.every((skill) => typeof skill === 'string')
    && [resume.experience, resume.education, resume.projects, resume.certifications].every((entries) =>
      Array.isArray(entries) && entries.every((entry) => entry && ['id', 'title', 'organization', 'dates', 'url']
        .every((field) => typeof entry[field as 'id'] === 'string')
        && Array.isArray(entry.bullets) && entry.bullets.every((bullet) => typeof bullet?.id === 'string' && typeof bullet?.text === 'string')
        && (entry.evidence === undefined || Array.isArray(entry.evidence)
          && entry.evidence.every((fact) => typeof fact?.id === 'string' && typeof fact?.text === 'string'))))
}

// The saved layout preferences, exactly as stored: a plain object whose field
// values may be missing, malformed, unregistered or out-of-bounds, or null
// when nothing was saved. They are preserved verbatim — recovery to effective
// render settings happens per rendering attempt through
// `resolveEffectiveRenderSettings` (editor-policy.ts) and never rewrites the
// saved choices or historical snapshots.
export function savedRenderSettings(value: unknown): SavedRenderSettings {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as SavedRenderSettings
    : null
}

function isStoredVersion(value: unknown): value is Version {
  return Boolean(value) && typeof value === 'object'
    && typeof (value as Version).id === 'string'
    && typeof (value as Version).date === 'string'
    && typeof (value as Version).name === 'string'
    && isResumeContent((value as Version).resume)
}

export type RestoredWorkspace = {
  resume: Resume
  versions: Version[]
  generation?: string
  sampleFallback: boolean
}

/**
 * Deterministically restore the workspace state from a parsed stored draft.
 * The stored candidate content and each named snapshot's saved layout
 * preferences are preserved verbatim; only the in-memory wrapper is rebuilt.
 * Unrecoverable content falls back to the sample draft, but valid named
 * versions survive independently of the current draft's state. The result is
 * a fixed point: restoring the autosave payload of a restored workspace
 * yields the same state without destructive mutation.
 */
export function restoreWorkspace(stored: unknown): RestoredWorkspace {
  const record = stored && typeof stored === 'object' ? stored as Record<string, unknown> : {}
  const versions: Version[] = Array.isArray(record.versions)
    ? record.versions.filter(isStoredVersion).slice(0, maxVersions)
      .map((version) => ({ ...version, resume: { ...version.resume, metadata: savedRenderSettings(version.resume.metadata) } }))
    : []
  const content = isResumeContent(record.resume) ? record.resume : undefined
  const resume: Resume = content
    ? { ...content, metadata: savedRenderSettings((record.resume as Resume).metadata) }
    : sampleResume()
  return {
    resume,
    versions,
    generation: typeof record.generation === 'string' ? record.generation : undefined,
    sampleFallback: !content,
  }
}

function readHistory(): History {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (stored?.cleared === true) return clearedHistory(stored.generation)
    if (stored && typeof stored === 'object') {
      const restored = restoreWorkspace(stored)
      // Restoration completes synchronously before the autosave effect runs,
      // and the autosave persists the restored values verbatim, so
      // initialization can never overwrite recoverable data.
      return {
        resume: restored.resume,
        undo: [],
        redo: [],
        versions: restored.versions,
        generation: restored.generation,
      }
    }
  } catch {
    // A missing, damaged, or unavailable local store can still open the editor.
  }
  return { resume: sampleResume(), undo: [], redo: [], versions: [] }
}

/** The exact payload the autosave effect persists for a workspace state. */
export function workspaceForStorage(history: History): { resume: Resume; versions: Version[]; generation?: string } {
  return { resume: history.resume, versions: history.versions, generation: history.generation }
}

// Pure state transitions shared with the deterministic test suite; the hook
// delegates to them so undo/redo and version behavior are exercised through
// the same code the application runs.
export function applyEdit(state: History, change: Change, field: string | undefined, timestamp: number): History {
  const resume = change(state.resume)
  if (resume === state.resume) return state
  const isSameEdit = field && state.edit?.field === field && timestamp - state.edit.timestamp < 850
  return {
    ...state,
    resume,
    cleared: false,
    undo: isSameEdit ? state.undo : [...state.undo, state.resume].slice(-maxUndo),
    redo: [],
    edit: field ? { field, timestamp } : undefined,
  }
}

export function applyUndo(state: History): History {
  const resume = state.undo.at(-1)
  return resume ? { ...state, resume, undo: state.undo.slice(0, -1), redo: [state.resume, ...state.redo], edit: undefined } : state
}

export function applyRedo(state: History): History {
  const [resume, ...redo] = state.redo
  return resume ? { ...state, resume, redo, undo: [...state.undo, state.resume].slice(-maxUndo), edit: undefined } : state
}

export function applySaveVersion(state: History, id: string, date: string, name: string): History {
  return {
    ...state,
    versions: [{ id, date, name: name.trim() || 'Saved version', resume: state.resume }, ...state.versions].slice(0, maxVersions),
    edit: undefined,
    cleared: false,
  }
}

export function useResumeHistory() {
  const [history, setHistory] = useState<History>(readHistory)
  const [saveFailed, setSaveFailed] = useState(false)

  useEffect(() => {
    if (history.cleared) return
    try {
      const currentStorage = localStorage.getItem(key)
      let savedGeneration: string | undefined
      try {
        savedGeneration = JSON.parse(currentStorage ?? 'null')?.generation
      } catch {
        // A damaged draft can be replaced by the active editor's next save.
      }
      if (savedGeneration && savedGeneration !== history.generation) {
        setHistory((current) => current.generation === history.generation ? clearedHistory(savedGeneration) : current)
        return
      }
      // The autosave persists the candidate's content, saved preferences and
      // named snapshots verbatim; effective render settings are never written
      // back over the saved choices.
      localStorage.setItem(key, JSON.stringify(workspaceForStorage(history)))
      setSaveFailed(false)
    } catch {
      setSaveFailed(true)
    }
  }, [history.resume, history.versions, history.generation, history.cleared])

  useEffect(() => {
    function handleStorage(event: StorageEvent) {
      if (event.storageArea !== localStorage || (event.key !== key && event.key !== null)) return
      try {
        const saved = JSON.parse(event.newValue ?? 'null')
        if (!saved || saved.generation) {
          const next = readHistory()
          setHistory((current) => current.generation === next.generation && saved ? current : clearedHistory(next.generation))
        }
      } catch {
        // Ignore unrelated or damaged storage updates.
      }
    }
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  function update(change: Change, field?: string) {
    setHistory((state) => applyEdit(state, change, field, Date.now()))
  }

  function undo() {
    setHistory(applyUndo)
  }

  function redo() {
    setHistory(applyRedo)
  }

  function saveVersion(name: string) {
    const id = createId()
    const date = new Date().toISOString()
    setHistory((state) => applySaveVersion(state, id, date, name))
  }

  function restoreVersion(version: Version) {
    // Copy the snapshot so the restored current draft is never the stored
    // snapshot object by reference; the stored snapshot stays immutable.
    update(() => ({ ...version.resume }))
  }

  function deleteLocalData(): boolean {
    const generation = createId()
    try {
      // Replace the saved document and keep a content-free marker so stale tabs can detect the deletion.
      localStorage.setItem(key, JSON.stringify({ generation, cleared: true }))
    } catch {
      return false
    }
    setSaveFailed(false)
    setHistory(clearedHistory(generation))
    return true
  }

  return { ...history, saveFailed, update, undoEdit: undo, redoEdit: redo, saveVersion, restoreVersion, deleteLocalData }
}
