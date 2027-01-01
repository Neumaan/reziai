import { useEffect, useState } from 'react'
import { defaultEditorPolicy, normalizeRenderSettings } from '@resume-studio/config/editor-policy'
import { createId, emptyResume, sampleResume, type Resume } from './document'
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

function isResume(value: unknown): value is Resume {
  if (!value || typeof value !== 'object') return false
  const resume = value as Resume
  if (!resume.basics || !resume.metadata || typeof resume.title !== 'string' || typeof resume.id !== 'string') return false
  if (Array.isArray(resume.metadata)) return false
  return ['name', 'headline', 'email', 'phone', 'location', 'website'].every((key) => typeof resume.basics[key as keyof Resume['basics']] === 'string')
    && typeof resume.summary === 'string'
    && Array.isArray(resume.skills) && resume.skills.every((skill) => typeof skill === 'string')
    && [resume.experience, resume.education, resume.projects, resume.certifications].every((entries) =>
      Array.isArray(entries) && entries.every((entry) => entry && ['id', 'title', 'organization', 'dates', 'url']
        .every((field) => typeof entry[field as 'id'] === 'string')
        && Array.isArray(entry.bullets) && entry.bullets.every((bullet) => typeof bullet?.id === 'string' && typeof bullet?.text === 'string')
        && (entry.evidence === undefined || Array.isArray(entry.evidence)
          && entry.evidence.every((fact) => typeof fact?.id === 'string' && typeof fact?.text === 'string'))))
}

// Render settings are validated against the shared typed editor policy: an
// unregistered identifier or a value outside the registered bounds is
// deterministically reconciled with the effective policy while the candidate's
// content is preserved (RS-009 configuration coverage; RS-008 schema-version
// compatibility for restored drafts).
function restoredResume(resume: Resume): Resume {
  return { ...resume, metadata: normalizeRenderSettings(resume.metadata, defaultEditorPolicy).settings }
}

function readHistory(): History {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (stored?.cleared === true) return clearedHistory(stored.generation)
    if (isResume(stored?.resume)) {
      return {
        resume: restoredResume(stored.resume),
        undo: [],
        redo: [],
        generation: typeof stored.generation === 'string' ? stored.generation : undefined,
        versions: Array.isArray(stored.versions)
          ? stored.versions.filter((version: Version) => typeof version?.id === 'string'
            && typeof version?.date === 'string' && typeof version?.name === 'string' && isResume(version.resume)).slice(0, maxVersions)
            .map((version: Version) => ({ ...version, resume: restoredResume(version.resume) }))
          : [],
      }
    }
  } catch {
    // A missing, damaged, or unavailable local store can still open the editor.
  }
  return { resume: sampleResume(), undo: [], redo: [], versions: [] }
}

export function useResumeHistory() {
  const [history, setHistory] = useState(readHistory)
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
      localStorage.setItem(key, JSON.stringify({ resume: history.resume, versions: history.versions, generation: history.generation }))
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
    const timestamp = Date.now()
    setHistory((state) => {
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
    })
  }

  function undo() {
    setHistory((state) => {
      const resume = state.undo.at(-1)
      return resume ? { ...state, resume, undo: state.undo.slice(0, -1), redo: [state.resume, ...state.redo], edit: undefined } : state
    })
  }

  function redo() {
    setHistory((state) => {
      const [resume, ...redo] = state.redo
      return resume ? { ...state, resume, redo, undo: [...state.undo, state.resume].slice(-maxUndo), edit: undefined } : state
    })
  }

  function saveVersion(name: string) {
    const id = createId()
    const date = new Date().toISOString()
    setHistory((state) => ({
      ...state,
      versions: [{ id, date, name: name.trim() || 'Saved version', resume: state.resume }, ...state.versions].slice(0, maxVersions),
      edit: undefined,
      cleared: false,
    }))
  }

  function restoreVersion(version: Version) {
    update(() => version.resume)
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
