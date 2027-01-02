import { useEffect, useRef, useState } from 'react'
import type { SavedRenderSettings } from '@resume-studio/config/editor-policy'
import { createId, emptyResume, sampleResume, withSavedPreference, type Resume, type ResumeContent, type Entry, type Bullet } from './document.ts'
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
  persistence?: Persistence
}
// Automatic persistence is only allowed for an initialized, unblocked
// workspace. A storage read that failed or could not be understood, and data
// whose safe-recovery slot could not be written, block every automatic write
// until the storage becomes readable again or the candidate makes an explicit
// recovery decision (RS-009 second-remediation storage lifecycle).
export type Persistence =
  | { mode: 'active' }
  | { mode: 'blocked'; reason: 'unreadable' }
  | { mode: 'blocked'; reason: 'unrecoverable' }
const key = 'resume-studio.workspace.v1'
// Safe-recovery slot: the exact original bytes of a lossy or unrecoverable
// main record are preserved here BEFORE any automatic persistence may rewrite
// the main key, and they stay there until an explicit, authorized replacement
// or deletion clears them.
export const recoveryKey = 'resume-studio.workspace.v1.recovery'
// Deletion fence (RS-009 second-remediation deletion protocol). Browser
// localStorage provides atomic single-key writes but NO multi-key
// transactions or cross-tab critical sections, so deletion authority is
// enforced with generation fencing instead of an atomic compare-and-swap:
// a deletion first records the deleted workspace lineage in this separate
// key — which automatic persistence never overwrites — and both the
// automatic-save path (before every write) and the read path (before any
// restoration) refuse to write or restore content whose workspace generation
// is a deleted lineage. A stale pre-deletion autosave may still land its
// bytes in the main key under a lost interleaving, but those bytes carry a
// dead lineage and can never be restored or reasserted. When the Web Locks
// API is available, the save and delete critical sections additionally
// serialize across participating tabs, which closes even that byte-level
// window; the fence alone already guarantees the invariant for suspended or
// non-participating writers.
export const tombstonesKey = 'resume-studio.workspace.v1.tombstones'
const coordinationLock = 'resume-studio.workspace.v1.coordinator'
const maxUndo = 50
const maxVersions = 30
// Bounded local memory: only the most recent deletion generations are kept.
const maxDeletionRecords = 25

/**
 * Whether a stored draft is FULLY valid content (metadata-agnostic: a null,
 * missing, malformed or unsupported `metadata` value never makes otherwise
 * valid content count as damaged). Used to distinguish a lossless recovery
 * from a field-by-field one; recovery itself always proceeds per field.
 */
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

function clearedHistory(generation?: string): History {
  return { resume: emptyResume(), undo: [], redo: [], versions: [], generation, cleared: true, persistence: { mode: 'active' } }
}

// ---------------------------------------------------------------------------
// Content recovery (field-by-field, never fabricating candidate content).
// ---------------------------------------------------------------------------

const basicsFields = ['name', 'headline', 'email', 'phone', 'location', 'website'] as const

function recoveredString(value: unknown, field: string, losses: string[]): string {
  if (typeof value === 'string') return value
  losses.push(`${field} was malformed and reset to empty`)
  return ''
}

function recoveredBasics(value: unknown, losses: string[]): ResumeContent['basics'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    losses.push('personal details were malformed and reset to empty')
    return { name: '', email: '', headline: '', phone: '', location: '', website: '' }
  }
  const source = value as Record<string, unknown>
  const basics = {} as ResumeContent['basics']
  for (const field of basicsFields) basics[field] = recoveredString(source[field], `personal detail "${field}"`, losses)
  return basics
}

function recoveredBullets(value: unknown, field: string, losses: string[]): Bullet[] {
  if (!Array.isArray(value)) {
    losses.push(`${field} were malformed and reset to empty`)
    return []
  }
  const bullets: Bullet[] = []
  const itemLabel = singularOf(field)
  for (const item of value) {
    if (!item || typeof item !== 'object' || typeof (item as Record<string, unknown>).text !== 'string') {
      losses.push(`a malformed ${itemLabel} entry was removed`)
      continue
    }
    const candidate = item as Record<string, unknown>
    if (typeof candidate.id !== 'string') {
      losses.push(`a ${itemLabel} identifier was regenerated`)
      bullets.push({ id: createId(), text: candidate.text as string })
      continue
    }
    bullets.push({ id: candidate.id, text: candidate.text as string })
  }
  return bullets
}

function singularOf(field: string): string {
  return field.endsWith('s') ? field.slice(0, -1) : field
}

function recoveredEntry(value: unknown, section: string, index: number, losses: string[]): Entry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    losses.push(`a malformed ${section} entry was removed`)
    return null
  }
  const source = value as Record<string, unknown>
  const entry: Entry = {
    id: typeof source.id === 'string' ? source.id : createId(),
    title: recoveredString(source.title, `${section} entry ${index + 1} title`, losses),
    organization: recoveredString(source.organization, `${section} entry ${index + 1} organization`, losses),
    dates: recoveredString(source.dates, `${section} entry ${index + 1} dates`, losses),
    url: recoveredString(source.url, `${section} entry ${index + 1} link`, losses),
    bullets: recoveredBullets(source.bullets, `${section} entry ${index + 1} highlights`, losses),
  }
  if (typeof source.id !== 'string') losses.push(`a ${section} entry identifier was regenerated`)
  if (source.evidence === undefined) return entry
  if (!Array.isArray(source.evidence)) {
    losses.push(`${section} entry ${index + 1} confirmed evidence was malformed and reset`)
    return entry
  }
  entry.evidence = recoveredBullets(source.evidence, `${section} entry ${index + 1} confirmed evidence`, losses)
  return entry
}

const entrySections = ['experience', 'education', 'projects', 'certifications'] as const

/**
 * Recover a stored draft's content field by field. A malformed field is
 * reset to empty (or dropped when it cannot be represented) and reported as
 * a loss; every unrelated valid section survives, and no sample or invented
 * content is ever produced. Returns `null` only when the stored value is not
 * an object at all.
 */
export function recoverResumeContent(value: unknown): { content: ResumeContent | null; losses: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { content: null, losses: [] }
  const source = value as Record<string, unknown>
  const losses: string[] = []
  const content: ResumeContent = {
    id: typeof source.id === 'string' ? source.id : createId(),
    title: recoveredString(source.title, 'resume name', losses),
    basics: recoveredBasics(source.basics, losses),
    summary: recoveredString(source.summary, 'professional summary', losses),
    skills: Array.isArray(source.skills)
      ? source.skills.filter((skill): skill is string => {
        if (typeof skill === 'string') return true
        losses.push('a malformed skill was removed')
        return false
      })
      : (losses.push('skills were malformed and reset to empty'), []),
    experience: [],
    education: [],
    projects: [],
    certifications: [],
  }
  if (typeof source.id !== 'string') losses.push('the resume identifier was regenerated')
  for (const section of entrySections) {
    if (!Array.isArray(source[section])) {
      losses.push(`${section} was malformed and reset to empty`)
      continue
    }
    content[section] = source[section]
      .map((entry, index) => recoveredEntry(entry, section, index, losses))
      .filter((entry): entry is Entry => entry !== null)
  }
  return { content, losses }
}

function recoveredVersion(value: unknown): { version: Version | null; losses: string[] } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { version: null, losses: ['a malformed named version was removed'] }
  const source = value as Record<string, unknown>
  if (typeof source.id !== 'string') return { version: null, losses: ['a named version without a valid identifier was removed'] }
  const losses: string[] = []
  const recovered = recoverResumeContent(source.resume)
  const resume: Resume = recovered.content
    ? { ...recovered.content, metadata: (source.resume as { metadata?: unknown } | undefined)?.metadata }
    : { ...emptyResume(), metadata: undefined }
  if (!recovered.content) losses.push('a named version\'s content was unreadable and reset to empty')
  return {
    version: {
      id: source.id,
      name: typeof source.name === 'string' ? source.name : (losses.push('a named version\'s name was malformed and reset'), 'Saved version'),
      date: typeof source.date === 'string' ? source.date : (losses.push('a named version\'s date was malformed and reset'), ''),
      resume,
    },
    losses,
  }
}

export type RestoredWorkspace = {
  resume: Resume
  versions: Version[]
  generation?: string
  /** Human-readable recovery losses; empty when everything was recovered. */
  losses: string[]
  /** Named versions that could not be recovered (malformed or over the cap). */
  droppedVersions: number
}

/**
 * Deterministically restore a workspace from a parsed stored record. The
 * candidate content is recovered field by field (a malformed field never
 * discards unrelated valid sections, and sample content is never fabricated);
 * named versions are recovered independently of the current draft; the saved
 * layout preferences of the draft and of every version are preserved
 * VERBATIM — missing, null, scalar and array values all survive restoration
 * and autosave exactly as stored. The result is a fixed point: restoring the
 * autosave payload of a fully-recovered workspace yields the same state.
 */
export function restoreWorkspace(stored: unknown): RestoredWorkspace {
  const record = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : {}
  const losses: string[] = []
  const versions: Version[] = []
  let droppedVersions = 0
  if (Array.isArray(record.versions)) {
    const recovered = record.versions.map(recoveredVersion)
    for (const { version, losses: versionLosses } of recovered) {
      if (version) versions.push(version)
      else droppedVersions += 1
      losses.push(...versionLosses)
    }
  }
  for (let index = maxVersions; index < versions.length; index += 1) {
    droppedVersions += 1
    losses.push(`named version ${versions[index].name} exceeded the ${maxVersions}-version local cap`)
  }
  const cappedVersions = versions.slice(0, maxVersions)
  const source = record.resume
  const metadata = source && typeof source === 'object' && !Array.isArray(source)
    ? (source as { metadata?: unknown }).metadata
    : undefined
  const recovered = recoverResumeContent(source)
  const resume: Resume = recovered.content
    ? { ...recovered.content, metadata }
    : { ...emptyResume(), metadata }
  if (source !== undefined && !recovered.content) {
    losses.push('the stored draft was unreadable and reset to empty; the original data is preserved for recovery')
  }
  losses.push(...recovered.losses)
  return {
    resume,
    versions: cappedVersions,
    generation: typeof record.generation === 'string' ? record.generation : undefined,
    losses,
    droppedVersions,
  }
}

// ---------------------------------------------------------------------------
// Storage reads: five explicitly distinguished outcomes.
// ---------------------------------------------------------------------------

export type StoredRead =
  | { status: 'absent' }                                    // confirmed: nothing is stored
  | { status: 'cleared'; generation?: string }              // a deletion marker
  | { status: 'restored'; workspace: RestoredWorkspace; raw: string }
  | { status: 'unrecoverable'; raw: string; generation?: string }
  | { status: 'unreadable' }                                // the storage access itself failed

/**
 * Classify the raw main-key value. Pure: no storage access, no writes. A
 * failed parse, a non-object payload or an unrecognized shape is
 * `unrecoverable` (the raw bytes are preserved for the safe-recovery slot),
 * never "absent": presence of unknown data must never be interpreted as
 * confirmed absence. Lossy restores also keep the exact original raw bytes
 * so every malformed field value stays recoverable, not just the fields the
 * recovery could represent.
 */
export function classifyStoredWorkspace(raw: string | null): StoredRead {
  if (raw === null) return { status: 'absent' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { status: 'unrecoverable', raw }
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>
    if (record.cleared === true) return { status: 'cleared', generation: typeof record.generation === 'string' ? record.generation : undefined }
    if ('resume' in record || 'versions' in record || 'generation' in record) {
      return { status: 'restored', workspace: restoreWorkspace(record), raw }
    }
    return { status: 'unrecoverable', raw }
  }
  return { status: 'unrecoverable', raw }
}

// ---------------------------------------------------------------------------
// Deletion fence (tombstones).
// ---------------------------------------------------------------------------

export type DeletionRecord = { generation: string; at: number; lineage?: string; contentId?: string }
export type Tombstones = { schema: 1; deletions: DeletionRecord[] }

export function emptyTombstones(): Tombstones {
  return { schema: 1, deletions: [] }
}

/**
 * Parse the tombstone fence. A missing or damaged fence degrades to an empty
 * fence (never throws): the deletion marker in the main key still blocks the
 * simple reopen path. The fence only strengthens the stale-writer interleavings.
 */
export function parseTombstones(raw: string | null): Tombstones {
  if (raw === null) return emptyTombstones()
  try {
    const parsed = JSON.parse(raw) as Tombstones
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.deletions)) return emptyTombstones()
    return {
      schema: 1,
      deletions: parsed.deletions.filter((deletion): deletion is DeletionRecord =>
        Boolean(deletion) && typeof deletion === 'object' && typeof deletion.generation === 'string' && typeof deletion.at === 'number'),
    }
  } catch {
    return emptyTombstones()
  }
}

/**
 * Whether a stored workspace is deleted content. A workspace with a concrete
 * generation is dead when a deletion recorded that generation as its lineage.
 * A LEGACY generationless workspace is dead only when the deletion ALSO
 * recorded the same document content identifier (`resume.id`): every
 * workspace initialized after this remediation carries a fresh generation, so
 * the generationless match exists purely to fence stale writers of legacy
 * drafts — and matching the content identifier keeps a restored or re-seeded
 * legacy document with different content from being fenced as deleted.
 */
export function isDeadWorkspace(generation: string | undefined, contentId: string | undefined, tombstones: Tombstones): boolean {
  return tombstones.deletions.some((deletion) => {
    if (deletion.lineage !== generation) return false
    if (generation !== undefined) return true
    return typeof deletion.contentId === 'string' && deletion.contentId === contentId
  })
}

export function newestDeletion(tombstones: Tombstones): DeletionRecord | undefined {
  return tombstones.deletions.at(-1)
}

/** The pure deletion plan: the fence is written FIRST, then the marker. */
export function deletionPlan(existing: Tombstones, lineage: string | undefined, contentId: string | undefined, now: number): { tombstones: Tombstones; generation: string } {
  const generation = createId()
  const tombstones: Tombstones = {
    schema: 1,
    deletions: [...existing.deletions, { generation, at: now, lineage, contentId }].slice(-maxDeletionRecords),
  }
  return { tombstones, generation }
}

export type StorageLike = {
  getItem(key: string): string | null
}

export type WorkspaceStateRead = {
  read: StoredRead
  tombstones: Tombstones
  /** True when the main key still holds dead-lineage bytes that were fenced. */
  fenced: boolean
}

/**
 * Read the full workspace state from a storage area: the main record and the
 * deletion fence, with the fence applied to the read. A failed main-key or
 * fence-key access fails CLOSED as `unreadable` — uncertain data is never
 * treated as confirmed absence and never restored destructively.
 */
export function readWorkspaceState(storage: StorageLike): WorkspaceStateRead {
  let raw: string | null
  try {
    // A missing key (null) is the ONLY confirmed absence; a key holding any
    // bytes — including the literal text "null" — is present data and is
    // classified (unusable shapes become unrecoverable, never absent).
    raw = storage.getItem(key)
  } catch {
    return { read: { status: 'unreadable' }, tombstones: emptyTombstones(), fenced: false }
  }
  let tombstones: Tombstones
  try {
    tombstones = parseTombstones(storage.getItem(tombstonesKey))
  } catch {
    // The coordination state is unavailable: fail closed rather than restore
    // content whose deletion authority cannot be verified.
    return { read: { status: 'unreadable' }, tombstones: emptyTombstones(), fenced: false }
  }
  const read = classifyStoredWorkspace(raw)
  if (read.status === 'restored' && isDeadWorkspace(read.workspace.generation, read.workspace.resume.id, tombstones)) {
    const deletion = newestDeletion(tombstones)
    return { read: { status: 'cleared', generation: deletion?.generation }, tombstones, fenced: true }
  }
  if (read.status === 'unrecoverable' && read.generation !== undefined && isDeadWorkspace(read.generation, undefined, tombstones)) {
    const deletion = newestDeletion(tombstones)
    return { read: { status: 'cleared', generation: deletion?.generation }, tombstones, fenced: true }
  }
  return { read, tombstones, fenced: false }
}

/**
 * Best-effort cleanup after a fenced read: the deletion that recorded the
 * fence already authorized removing the stale bytes, so the cleared marker
 * may replace them. Failures are harmless — the fence itself already
 * guarantees the bytes can never be restored.
 */
export function cleanupFencedBytes(storage: { setItem(key: string, value: string): void }, deletionGeneration: string | undefined): void {
  try {
    storage.setItem(key, JSON.stringify({ generation: deletionGeneration, cleared: true }))
  } catch {
    // Best effort only.
  }
}

/** Does this read require the original raw bytes to be quarantined? */
export function readNeedsQuarantine(read: StoredRead): boolean {
  if (read.status === 'unrecoverable') return true
  if (read.status === 'restored') return read.workspace.losses.length > 0 || read.workspace.droppedVersions > 0
  return false
}

/**
 * The deterministic workspace state for a storage read: confirmed absence
 * initializes the first-run sample with a FRESH generation; a cleared marker
 * adopts the deletion generation; a restored record recovers content and
 * named versions; unrecoverable or unreadable data initializes an EMPTY,
 * NON-WRITABLE workspace (the sample is never fabricated over existing
 * data) until an explicit recovery decision.
 */
export function historyForRead(read: StoredRead): History {
  if (read.status === 'absent') {
    // Confirmed absence only: the first-run sample workspace, with a FRESH
    // generation so it can never be confused with a deleted lineage.
    return { resume: sampleResume(), undo: [], redo: [], versions: [], generation: createId(), persistence: { mode: 'active' } }
  }
  if (read.status === 'cleared') return clearedHistory(read.generation)
  if (read.status === 'restored') {
    return {
      resume: read.workspace.resume,
      undo: [],
      redo: [],
      versions: read.workspace.versions,
      generation: read.workspace.generation,
      persistence: { mode: 'active' },
    }
  }
  if (read.status === 'unrecoverable') {
    // Present but unusable data: an EMPTY, NON-WRITABLE workspace. The sample
    // must never be initialized over existing data, and nothing is written
    // until an explicit recovery decision.
    return { resume: emptyResume(), undo: [], redo: [], versions: [], persistence: { mode: 'blocked', reason: 'unrecoverable' } }
  }
  return { resume: emptyResume(), undo: [], redo: [], versions: [], persistence: { mode: 'blocked', reason: 'unreadable' } }
}

/** The exact payload the autosave effect persists for a workspace state. */
export function workspaceForStorage(history: { resume: Resume; versions: Version[]; generation?: string }): { resume: Resume; versions: Version[]; generation?: string } {
  return { resume: history.resume, versions: history.versions, generation: history.generation }
}

// ---------------------------------------------------------------------------
// Pure state transitions (deep-copied at every snapshot boundary).
// ---------------------------------------------------------------------------

function cloneResume(resume: Resume): Resume {
  return structuredClone(resume)
}

/**
 * Apply an explicit edit. The pre-edit draft is deep-copied BEFORE the
 * change callback runs — a permitted in-place callback that mutates nested
 * data of the live draft can never corrupt the snapshot — and the returned
 * draft is deep-copied before it becomes the live state, so the new current
 * draft never shares nested references with any stored undo entry, redo
 * entry, named version or snapshot. A change that returns the same object
 * is a no-op and changes nothing (no undo entry, no autosave).
 */
export function applyEdit(state: History, change: Change, field: string | undefined, timestamp: number): History {
  const before = cloneResume(state.resume)
  const changed = change(state.resume)
  if (changed === state.resume) return state
  const resume = cloneResume(changed)
  const isSameEdit = field && state.edit?.field === field && timestamp - state.edit.timestamp < 850
  return {
    ...state,
    resume,
    cleared: false,
    undo: isSameEdit ? state.undo : [...state.undo, before].slice(-maxUndo),
    redo: [],
    edit: field ? { field, timestamp } : undefined,
  }
}

export function applyUndo(state: History): History {
  const resume = state.undo.at(-1)
  return resume ? { ...state, resume, undo: state.undo.slice(0, -1), redo: [cloneResume(state.resume), ...state.redo], edit: undefined } : state
}

export function applyRedo(state: History): History {
  const [resume, ...redo] = state.redo
  return resume ? { ...state, resume, redo, undo: [...state.undo, cloneResume(state.resume)].slice(-maxUndo), edit: undefined } : state
}

export function applySaveVersion(state: History, id: string, date: string, name: string): History {
  return {
    ...state,
    // The snapshot is an independent deep copy: later in-place mutation of
    // the current draft can never corrupt a stored named version.
    versions: [{ id, date, name: name.trim() || 'Saved version', resume: cloneResume(state.resume) }, ...state.versions].slice(0, maxVersions),
    edit: undefined,
    cleared: false,
  }
}

// ---------------------------------------------------------------------------
// The hook.
// ---------------------------------------------------------------------------

type LocksLike = { request(name: string, callback: () => Promise<void>): Promise<void> }

function coordinationLocks(): LocksLike | undefined {
  const locks = (globalThis as { navigator?: { locks?: LocksLike } }).navigator?.locks
  return typeof locks?.request === 'function' ? locks : undefined
}

export function useResumeHistory() {
  // One read at mount classifies the stored state; initialization performs
  // no writes. The quarantine (safe-recovery slot) is written by the mount
  // effect below BEFORE automatic persistence is enabled.
  const [boot] = useState(() => readWorkspaceState(globalThis.localStorage as StorageLike))
  const [history, setHistory] = useState<History>(() => historyForRead(boot.read))
  const [saveFailed, setSaveFailed] = useState(false)
  const [ready, setReady] = useState(false)
  const historyRef = useRef(history)
  historyRef.current = history
  const saveSequence = useRef(0)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())

  useEffect(() => {
    // Fenced reads: the stale dead-lineage bytes are replaced by the cleared
    // marker (the deletion already authorized their removal).
    if (boot.fenced && boot.read.status === 'cleared') {
      cleanupFencedBytes(globalThis.localStorage as { setItem(key: string, value: string): void }, boot.read.generation)
    }
    // Initialization: preserve lossy or unrecoverable raw data through the
    // safe-recovery slot before any automatic persistence can rewrite the
    // main key. When the slot cannot be written, persistence stays blocked —
    // automatic persistence must never destructively commit when the safe
    // recovery mechanism is unavailable.
    if (readNeedsQuarantine(boot.read)) {
      const read = boot.read
      const raw = read.status === 'unrecoverable' || read.status === 'restored' ? read.raw : ''
      const generation = read.status === 'unrecoverable' ? read.generation : read.status === 'restored' ? read.workspace.generation : undefined
      try {
        localStorage.setItem(recoveryKey, JSON.stringify({ quarantinedAt: new Date().toISOString(), generation, raw }))
      } catch {
        setHistory((state) => state.persistence?.mode === 'blocked' ? state : { ...state, persistence: { mode: 'blocked', reason: 'unreadable' } })
      }
    }
    setReady(true)
    // boot is a per-mount snapshot: this effect runs exactly once.
  }, [boot])

  useEffect(() => {
    if (!ready || history.cleared || history.persistence?.mode === 'blocked') return
    const sequence = saveSequence.current += 1
    saveQueue.current = saveQueue.current.then(() => performSave(sequence)).catch(() => undefined)
    async function performSave(sequence: number) {
      const state = historyRef.current
      if (!ready || state.cleared || state.persistence?.mode === 'blocked') return
      // Only the newest queued save does work; superseded intermediate
      // states are skipped so rapid edits cannot write stale payloads.
      if (sequence !== saveSequence.current) return
      const locks = coordinationLocks()
      const critical = async () => {
        // Write-time deletion fence: a workspace whose generation is a
        // deleted lineage can never reassert deleted content.
        let tombstones: Tombstones
        let storedGeneration: string | undefined
        let storedIsMarker = false
        try {
          tombstones = parseTombstones(localStorage.getItem(tombstonesKey))
          const stored = localStorage.getItem(key)
          if (stored !== null) {
            try {
              const parsed = JSON.parse(stored) as { generation?: unknown; cleared?: unknown }
              storedIsMarker = parsed?.cleared === true
              if (typeof parsed?.generation === 'string') storedGeneration = parsed.generation
            } catch {
              // A damaged stored draft can be replaced by this save only
              // when its bytes were quarantined at initialization.
            }
          }
        } catch {
          // Storage unavailable: fail closed, never interpret as absence.
          setSaveFailed(true)
          return
        }
        if (isDeadWorkspace(state.generation, state.resume.id, tombstones)) {
          const deletion = newestDeletion(tombstones)
          setHistory((current) => current === state || current.generation === state.generation
            ? clearedHistory(deletion?.generation)
            : current)
          return
        }
        if (storedIsMarker && storedGeneration !== undefined && storedGeneration !== state.generation) {
          // A deletion marker from another tab: deletion is authoritative.
          setHistory((current) => current.generation === storedGeneration ? current : clearedHistory(storedGeneration))
          return
        }
        if (storedGeneration !== undefined && storedGeneration !== state.generation) {
          // A foreign workspace generation owns the slot; defer to it.
          setHistory((current) => current.generation === storedGeneration ? current : clearedHistory(storedGeneration))
          return
        }
        try {
          localStorage.setItem(key, JSON.stringify(workspaceForStorage(state)))
          setSaveFailed(false)
        } catch {
          setSaveFailed(true)
        }
      }
      if (locks) {
        try {
          await locks.request(coordinationLock, critical)
        } catch {
          setSaveFailed(true)
        }
      } else {
        await critical()
      }
    }
  }, [ready, history.resume, history.versions, history.generation, history.cleared, history.persistence])

  useEffect(() => {
    function handleStorage(event: StorageEvent) {
      if (event.storageArea !== localStorage || (event.key !== key && event.key !== null)) return
      try {
        const saved = JSON.parse(event.newValue ?? 'null') as { cleared?: unknown; generation?: unknown } | null
        if (saved && typeof saved === 'object' && saved.cleared === true && typeof saved.generation === 'string') {
          // A deletion from another tab is authoritative; storage events are
          // best-effort, so the write-time fence above also enforces this
          // when events are delayed or missing.
          const markerGeneration = saved.generation
          setHistory(() => clearedHistory(markerGeneration))
          return
        }
        if (saved && typeof saved === 'object' && typeof saved.generation === 'string') {
          const foreignGeneration = saved.generation
          setHistory((current) => current.generation === foreignGeneration ? current : clearedHistory(foreignGeneration))
        }
        // Draft updates without a generation are last-writer-wins at the
        // storage level; this tab keeps editing and reasserts on its next save.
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
    // A deep copy of the snapshot becomes the current draft: the stored
    // snapshot object (and every nested entry) stays isolated from later
    // in-place mutation of the live draft.
    update(() => cloneResume(version.resume))
  }

  /**
   * Authoritative local deletion. Fails closed (returns false, nothing
   * changed) when the fence cannot be written: a deletion whose authority
   * cannot be guaranteed is never claimed. The fence is written BEFORE the
   * content-free marker; a marker-write failure after a successful fence
   * still leaves the deletion authoritative through read/write fencing.
   */
  function deleteLocalData(): boolean {
    let lineage: string | undefined
    let contentId: string | undefined
    let deletionGeneration: string
    try {
      const stored = localStorage.getItem(key)
      if (stored !== null) {
        try {
          const parsed = JSON.parse(stored) as { generation?: unknown; resume?: { id?: unknown } }
          if (typeof parsed?.generation === 'string') lineage = parsed.generation
          if (typeof parsed?.resume?.id === 'string') contentId = parsed.resume.id
        } catch {
          // Deleting damaged bytes: no lineage to fence.
        }
      }
      const existing = parseTombstones(localStorage.getItem(tombstonesKey))
      const plan = deletionPlan(existing, lineage, contentId, Date.now())
      // The fence is written FIRST: once it is committed, the deletion is
      // authoritative for every reader and writer, whatever happens next.
      localStorage.setItem(tombstonesKey, JSON.stringify(plan.tombstones))
      deletionGeneration = plan.generation
      try {
        localStorage.setItem(key, JSON.stringify({ generation: plan.generation, cleared: true }))
      } catch {
        // The marker write failed after the fence committed: the deleted
        // lineage is still fenced at every read and write, so the deletion
        // remains authoritative; a later save or deletion rewrites the key.
      }
    } catch {
      // The fence itself could not be written: fail closed, nothing changed.
      return false
    }
    try {
      // Deletion is the explicit, authorized removal of the safe-recovery
      // slot as well.
      localStorage.removeItem(recoveryKey)
    } catch {
      // The fence and marker are written; the recovery slot may follow later.
    }
    setSaveFailed(false)
    setHistory(clearedHistory(deletionGeneration))
    return true
  }

  function retryStorageRead() {
    const next = readWorkspaceState(globalThis.localStorage as StorageLike)
    if (next.fenced && next.read.status === 'cleared') {
      cleanupFencedBytes(globalThis.localStorage as { setItem(key: string, value: string): void }, next.read.generation)
    }
    if (readNeedsQuarantine(next.read)) {
      const read = next.read
      const raw = read.status === 'unrecoverable' || read.status === 'restored' ? read.raw : ''
      const generation = read.status === 'unrecoverable' ? read.generation : read.status === 'restored' ? read.workspace.generation : undefined
      try {
        localStorage.setItem(recoveryKey, JSON.stringify({ quarantinedAt: new Date().toISOString(), generation, raw }))
      } catch {
        // The safe-recovery slot is still unwritable: automatic persistence
        // must NEVER destructively commit over lossy data without it — mirror
        // the mount path and stay blocked (adversarial-review finding: the
        // retry path previously unblocked a restored-lossy workspace and let
        // autosave destroy the only copy of the malformed-field content).
        setHistory({ ...historyForRead(read), persistence: { mode: 'blocked', reason: 'unreadable' } })
        return
      }
    }
    setHistory(historyForRead(next.read))
  }

  /**
   * The explicit, authorized replacement of unrecoverable data: the original
   * bytes stay in the safe-recovery slot, and a fresh sample workspace with a
   * fresh generation becomes writable. This is the ONLY path besides
   * confirmed absence that ever initializes sample content.
   */
  function replaceUnrecoverableData() {
    setHistory(() => ({ resume: sampleResume(), undo: [], redo: [], versions: [], generation: createId(), persistence: { mode: 'active' } }))
  }

  return {
    ...history, saveFailed, ready, update, undoEdit: undo, redoEdit: redo, saveVersion, restoreVersion,
    deleteLocalData, retryStorageRead, replaceUnrecoverableData,
  }
}
