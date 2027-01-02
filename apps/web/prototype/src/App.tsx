import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownToLine, Check, ChevronDown, CircleHelp, CloudOff, FileJson, FileText, History, LoaderCircle, Plus, Redo2, ScanText, Sparkles, Undo2, X } from 'lucide-react'
import { activeEditorPolicy, resolveEffectiveRenderSettings } from '@resume-studio/config/editor-policy'
import { applyProposal, canUseAI, createBulletReviewer, prepareReview, writingSuggestions, type Proposal } from './assistant.ts'
import { createBullet, emptyResume, resumeText, type Resume } from './document.ts'
import { Editor } from './Editor'
import { useResumeHistory } from './history.ts'
import { Preview, usePreview } from './Preview'
import { matchPosting } from './matching.ts'

type HistoryState = ReturnType<typeof useResumeHistory>
type Format = 'pdf' | 'docx' | 'txt' | 'json'

function saveFile(blob: Blob, title: string, extension: Format) {
  const safeName = title.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').slice(0, 100) || 'Resume'
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${safeName}.${extension}`
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

function Assistant({ resume, update, notify, fit, setFit }: {
  resume: Resume; update: HistoryState['update']; notify: (message: string) => void; fit: boolean; setFit: (value: boolean) => void
}) {
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set())
  const [generated, setGenerated] = useState<Proposal[]>([])
  const [available, setAvailable] = useState(false)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [posting, setPosting] = useState('')
  const [question, setQuestion] = useState<string>()
  const [entryId, setEntryId] = useState('')
  const [answer, setAnswer] = useState('')
  const [reviewEntryId, setReviewEntryId] = useState('')
  const [reviewPage, setReviewPage] = useState(0)
  const [reviewBullets] = useState(createBulletReviewer)
  const request = useRef<AbortController>(null)
  useEffect(() => {
    let active = true
    void canUseAI().then((enabled) => { if (active) setAvailable(enabled) })
    return () => { active = false; request.current?.abort() }
  }, [])

  const local = useMemo(() => writingSuggestions(resume), [resume])
  const matches = useMemo(() => matchPosting(posting, resume), [posting, resume])
  const entries = [...resume.experience, ...resume.projects]
  const answeredEntry = entries.find(({ id }) => id === entryId) ?? entries[0]
  const reviewEntries = entries.filter(({ bullets }) => bullets.some(({ text }) => text.trim()))
  const reviewEntry = reviewEntries.find(({ id }) => id === reviewEntryId) ?? reviewEntries[0]
  const supported = matches.filter(({ evidence }) => evidence)
  const batch = available && reviewEntry
    ? prepareReview(reviewEntry, reviewPage, supported.flatMap(({ bulletId }) => bulletId ? [bulletId] : []), supported.map(({ skill }) => skill))
    : undefined
  const identity = (proposal: Proposal) => `${proposal.bulletId}\n${proposal.original}\n${proposal.replacement}`
  const proposals = [...generated.filter((proposal) => applyProposal(resume, proposal) !== resume), ...local]
    .filter((proposal) => !dismissed.has(identity(proposal)))
    .filter((proposal, index, source) => source.findIndex(({ bulletId }) => bulletId === proposal.bulletId) === index)
  const dismiss = (proposal: Proposal) => setDismissed((current) => new Set([...current, identity(proposal)]))

  async function review() {
    if (request.current || !reviewEntry || !batch?.body.bullets.length) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setStatus('')
    const timeout = setTimeout(() => controller.abort(), 35_000)
    try {
      const section = resume.experience.some(({ id }) => id === reviewEntry.id) ? 'experience' : 'projects'
      const { suggestions, cached } = await reviewBullets(section, reviewEntry.id, batch.body, resume.basics, controller.signal)
      setGenerated(suggestions)
      const result = suggestions.length ? 'Review each edit for accuracy before applying.' : 'No additional changes suggested.'
      setStatus(cached ? `Reused the previous review. ${result}` : result)
    } catch (error) {
      if (controller.signal.aborted) setStatus('AI review timed out. Try again.')
      else setStatus(error instanceof Error ? error.message : 'AI review could not be completed.')
    } finally {
      clearTimeout(timeout)
      if (request.current === controller) request.current = null
      setBusy(false)
    }
  }

  return <aside className="assistant-panel" aria-label="Writing assistant">
    <div className="assistant-header">
      <span className="assistant-icon"><Sparkles size={17} /></span>
      <div><h2>Writing assistant</h2><p>{available ? 'AI review and writing checks' : 'Local writing checks'}</p></div>
    </div>
    <div className="assistant-scroll">
      <p className="assistant-intro">Review suggested changes before they appear in your resume.</p>
      <details className="job-context">
        <summary>Target a job</summary>
        <label className="field"><span>Job description</span>
          <textarea rows={5} value={posting} maxLength={16000} placeholder="Paste the job requirements" onChange={(event) => setPosting(event.target.value)} />
        </label>
        <label className="target-fit"><input type="checkbox" checked={fit} onChange={(event) => setFit(event.target.checked)} /> Fit to one page</label>
        {posting.trim() && (matches.length ? <ul className="job-matches">{matches.map(({ skill, requested, evidence, status }) =>
          <li key={skill}><strong>{skill}</strong>
            <span>{status === 'shown' ? 'Mention found' : status === 'alias' ? `Related wording for ${requested}` : status === 'fact' ? 'Confirmed evidence outside the resume' : status === 'check' ? 'Check this mention' : 'Missing from this resume'}</span>
            {evidence && <p>{evidence}</p>}
            {status === 'gap' && <button className="text-button" onClick={() => { setQuestion(skill); setAnswer('') }}>Add evidence for {skill}</button>}
          </li>)}</ul> : <p className="assistant-status">No skill terms from the current dictionary were found.</p>)}
        {question && (answeredEntry ? <form className="evidence-form" onSubmit={(event) => {
          event.preventDefault()
          if (!answer.trim()) return
          const fact = createBullet(answer.trim())
          const section = resume.experience.some(({ id }) => id === answeredEntry.id) ? 'experience' : 'projects'
          update((current) => ({
            ...current,
            [section]: current[section].map((entry) => entry.id === answeredEntry.id
              ? { ...entry, evidence: [...entry.evidence ?? [], fact] } : entry),
          }))
          setQuestion(undefined)
          setAnswer('')
          notify('Evidence saved to the selected entry.')
        }}>
          <label className="field"><span>Role or project</span>
            <select value={answeredEntry.id} onChange={(event) => setEntryId(event.target.value)}>
              {entries.map(({ id, title }) => <option key={id} value={id}>{title || 'Untitled entry'}</option>)}
            </select>
          </label>
          <label className="field"><span>What did you use {question} for, and what did you personally contribute?</span>
            <textarea rows={3} maxLength={500} value={answer} onChange={(event) => setAnswer(event.target.value)} />
          </label>
          <div className="suggestion-actions">
            <button type="submit" className="button accept-button" disabled={!answer.trim()}>Confirm fact</button>
            <button type="button" className="button reject-button" onClick={() => setQuestion(undefined)}>Cancel</button>
          </div>
        </form> : <p className="assistant-status">Add an experience or project in the editor to attach this evidence.</p>)}
      </details>
      {batch && <div className="review-controls">
        <label className="field"><span>Role or project to review</span>
          <select disabled={busy} value={reviewEntry.id} onChange={(event) => {
            setReviewEntryId(event.target.value)
            setReviewPage(0)
            setGenerated([])
            setStatus('')
          }}>
            {reviewEntries.map(({ id, title }) => <option key={id} value={id}>{title || 'Untitled entry'}</option>)}
          </select>
        </label>
        {batch.batches > 1 && <label className="field"><span>Highlight batch</span>
          <select disabled={busy} value={batch.current} onChange={(event) => {
            setReviewPage(Number(event.target.value))
            setGenerated([])
            setStatus('')
          }}>
            {Array.from({ length: batch.batches }, (_, index) => <option key={index} value={index}>{index + 1} of {batch.batches}</option>)}
          </select>
        </label>}
        {batch.excluded > 0 && <p className="assistant-status">Shorten highlights over 1,200 characters before sending them for review.</p>}
        <p className="assistant-intro">Use confirmed work details. Leave out confidential information and other people’s personal details.</p>
        <button className="button ai-button" disabled={busy || !batch.body.bullets.length} onClick={() => void review()}>
          {busy ? <LoaderCircle className="spinner" size={16} /> : <Sparkles size={16} />} {busy ? 'Reviewing…' : 'Review with AI'}
        </button>
      </div>}
      {status && <p className="assistant-status" role="status">{status}</p>}
      <div className="suggestion-heading"><h3>Suggestions</h3><span>{proposals.length}</span></div>
      {proposals.length ? proposals.map((proposal) => <article className="suggestion" key={identity(proposal)}>
        <div className="suggestion-label"><span />{generated.includes(proposal) ? 'AI rewrite' : 'Bullet wording'}</div>
        <p>{proposal.reason}</p>
        <div className="suggestion-text"><span>Original</span><p>{proposal.original}</p></div>
        {proposal.facts?.map(({ id, text }) => <div className="suggestion-text" key={id}><span>Confirmed evidence</span><p>{text}</p></div>)}
        <div className="suggestion-text replacement"><span>Suggested</span><p>{proposal.replacement}</p></div>
        <div className="suggestion-actions">
          <button className="button accept-button" onClick={() => {
            update((current) => applyProposal(current, proposal))
            notify('Suggestion applied. Undo is available.')
          }}><Check size={15} /> Accept</button>
          <button className="button reject-button" onClick={() => dismiss(proposal)}><X size={15} /> Reject</button>
        </div>
      </article>) : <div className="assistant-empty"><Check size={18} /><p>No open suggestions.</p></div>}
    </div>
  </aside>
}

function HistoryDialog({ store, onClose, notify }: { store: HistoryState; onClose: () => void; notify: (message: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState('')
  const [confirmDeletion, setConfirmDeletion] = useState(false)
  const [deletionFailed, setDeletionFailed] = useState(false)
  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  return <dialog ref={dialog} className="history-dialog" aria-labelledby="history-title" onCancel={onClose} onClick={(event) => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <div className="dialog-content">
      <div className="dialog-heading"><div><h2 id="history-title">Version history</h2>
        <p>Save a named snapshot before tailoring or changing your layout.</p></div>
        <button className="icon-button" aria-label="Close history" onClick={onClose}><X size={20} /></button>
      </div>
      <form className="version-form" onSubmit={(event) => {
        event.preventDefault()
        store.saveVersion(name)
        setName('')
        notify('Version saved.')
      }}>
        <input aria-label="Version name" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} placeholder="Version name" />
        <button className="button primary-button" type="submit"><Plus size={16} /> Save version</button>
      </form>
      <div className="versions">
        {store.versions.map((version) => <div className="version" key={version.id}>
          <div><strong>{version.name}</strong><small>{new Date(version.date).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</small></div>
          <button className="button" onClick={() => { store.restoreVersion(version); onClose(); notify('Version restored. Undo is available.') }}>Restore</button>
        </div>)}
        {store.versions.length === 0 && <p className="history-empty">Saved versions will appear here.</p>}
      </div>
      <div className="local-data">
        {confirmDeletion ? <>
          <p>Delete the current draft and all saved versions from this browser? Downloaded files stay on your device.</p>
          {deletionFailed && <p role="alert">The browser blocked access to its storage. Try clearing site data in your browser settings.</p>}
          <div className="suggestion-actions">
            <button className="button danger-button" onClick={() => {
              if (store.deleteLocalData()) {
                onClose()
                notify('Local resume data deleted.')
              } else setDeletionFailed(true)
            }}>Delete draft and versions</button>
            <button className="button" onClick={() => { setConfirmDeletion(false); setDeletionFailed(false) }}>Cancel</button>
          </div>
        </> : <button className="text-button danger-text" onClick={() => setConfirmDeletion(true)}>Delete local resume data</button>}
      </div>
    </div>
  </dialog>
}

const exportFormats = [
  { id: 'pdf', label: 'PDF document', icon: FileText },
  { id: 'docx', label: 'Word document', icon: FileText },
  { id: 'txt', label: 'Plain text', icon: ScanText },
  { id: 'json', label: 'Resume JSON', icon: FileJson },
] satisfies { id: Format; label: string; icon: typeof FileText }[]

export function App() {
  const store = useResumeHistory()
  const { resume, update, undoEdit, redoEdit } = store
  const [mobile, setMobile] = useState<'edit' | 'preview' | 'assistant'>('edit')
  const [fit, setFit] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [exportOpen, setExportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [message, notify] = useState('')
  const exportMenu = useRef<HTMLDivElement>(null)
  const preview = usePreview(resume, fit)
  // The effective render settings are resolved once per saved-preferences state
  // and consumed by the design controls, the preview and every export path;
  // the saved preferences themselves are only ever changed by explicit edits.
  const effective = useMemo(() => resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy), [resume.metadata])
  const blocked = store.persistence?.mode === 'blocked' ? store.persistence : undefined

  useEffect(() => {
    if (!message) return
    const timeout = setTimeout(() => notify(''), 4500)
    return () => clearTimeout(timeout)
  }, [message])

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      if (exportMenu.current && !exportMenu.current.contains(event.target as Node)) setExportOpen(false)
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setExportOpen(false)
      if (!(event.ctrlKey || event.metaKey) || event.altKey || historyOpen) return
      const tag = (event.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (event.target as HTMLElement).isContentEditable) return
      if (event.key.toLowerCase() === 'z' || event.key.toLowerCase() === 'y') {
        event.preventDefault()
        if (event.shiftKey || event.key.toLowerCase() === 'y') redoEdit()
        else undoEdit()
      }
    }
    window.addEventListener('pointerdown', closeOutside)
    window.addEventListener('keydown', handleKey)
    return () => {
      window.removeEventListener('pointerdown', closeOutside)
      window.removeEventListener('keydown', handleKey)
    }
  }, [undoEdit, redoEdit, historyOpen])

  async function download(format: Format) {
    setExportOpen(false)
    setExporting(true)
    try {
      if (format === 'docx' && !fit) {
        const { renderDocx } = await import('./exports.ts')
        saveFile(await renderDocx(resume, effective.settings), resume.title, format)
      } else if (format === 'pdf' || format === 'docx') {
        let result = preview.current
        let ownsDocument = false
        if (!result) {
          const { renderResume } = await import('./pdf.tsx')
          result = await renderResume(resume, fit)
          ownsDocument = true
        }
        try {
          if (format === 'pdf') saveFile(result.blob, resume.title, format)
          else {
            const { renderDocx } = await import('./exports.ts')
            saveFile(await renderDocx(result.resume, result.settings), resume.title, format)
          }
        } finally {
          if (ownsDocument) await result.pdf.loadingTask.destroy()
        }
      } else {
        const text = format === 'json' ? JSON.stringify(resume, null, 2) : resumeText(resume, effective.settings)
        saveFile(new Blob([text], { type: format === 'json' ? 'application/json' : 'text/plain;charset=utf-8' }), resume.title, format)
      }
      notify(`${format.toUpperCase()} downloaded.`)
    } catch (error) {
      notify(error instanceof Error ? `Export failed. ${error.message}` : 'Export failed. Try again.')
    } finally {
      setExporting(false)
    }
  }

  return <main className="app">
    <header className="app-header">
      <div className="brand"><span className="brand-icon" aria-hidden="true"><FileText size={19} strokeWidth={2.1} /></span><strong>Resume<span>Studio</span></strong></div>
      <div className="document-name">
        <input aria-label="Resume name" title="Rename resume" value={resume.title} placeholder="Untitled resume" maxLength={100}
          onChange={(event) => {
            const title = event.target.value
            update((current) => ({ ...current, title }), 'title')
          }} />
        <small className={store.saveFailed ? 'save-error' : ''} role="status">
          {store.cleared ? 'No local draft stored' : blocked ? 'Local storage needs attention' : store.saveFailed ? <><CloudOff size={12} /> Local save unavailable</> : <><Check size={12} /> Saved on this device</>}
        </small>
      </div>
      <div className="header-actions">
        <div className="undo-tools">
          <button className="icon-button" aria-label="Undo" title="Undo" disabled={!store.undo.length} onClick={undoEdit}><Undo2 size={18} /></button>
          <button className="icon-button" aria-label="Redo" title="Redo" disabled={!store.redo.length} onClick={redoEdit}><Redo2 size={18} /></button>
        </div>
        <button className="button history-button" aria-label="History" title="Version history" onClick={() => setHistoryOpen(true)}><History size={17} /> <span>History</span></button>
        <div className="export-menu" ref={exportMenu}>
          <button className="button primary-button export-button" aria-expanded={exportOpen} disabled={exporting} onClick={() => setExportOpen(!exportOpen)}>
            {exporting ? <LoaderCircle className="spinner" size={17} /> : <ArrowDownToLine size={17} />} <span>Export</span><ChevronDown size={14} />
          </button>
          {exportOpen && <div className="export-options">
            {exportFormats.map(({ id, label, icon: Icon }) => <button key={id} onClick={() => void download(id)}><Icon size={16} />{label}<span>.{id}</span></button>)}
            <button className="new-resume" onClick={() => {
              store.saveVersion(resume.title || 'Previous resume')
              const next = emptyResume()
              update(() => next)
              setExportOpen(false)
              setMobile('edit')
              notify('New resume created. The previous resume is in History.')
            }}><Plus size={16} /> New blank resume</button>
          </div>}
        </div>
      </div>
    </header>
    {blocked && <div className="storage-banner" role="alert">
      <CloudOff size={16} />
      <div className="storage-banner-text">
        {blocked.reason === 'unrecoverable'
          ? <>The saved draft in this browser could not be read. The original data is preserved for recovery, and nothing has been changed.</>
          : <>This browser blocked access to its local storage. Your saved draft is untouched, and nothing has been changed.</>}
      </div>
      <div className="storage-banner-actions">
        <button className="button" onClick={() => store.retryStorageRead()}>Try again</button>
        {blocked.reason === 'unrecoverable' && <button className="button" onClick={() => {
          store.replaceUnrecoverableData()
          notify('Started a new resume. The previous data stays preserved for recovery.')
        }}>Start a new resume</button>}
        <button className="button danger-button" onClick={() => {
          if (store.deleteLocalData()) notify('Local resume data deleted.')
        }}>Delete local data</button>
      </div>
    </div>}
    <nav className="mobile-tabs" aria-label="Workspace panels">
      {([
        ['edit', 'Edit', FileText], ['preview', 'Preview', ScanText], ['assistant', 'Assistant', Sparkles],
      ] as const).map(([key, label, Icon]) =>
        <button key={key} className={mobile === key ? 'active' : ''} aria-pressed={mobile === key} onClick={() => setMobile(key)}><Icon size={16} />{label}</button>)}
    </nav>
    <div className={`workspace show-${mobile}`}>
      <Editor resume={resume} update={update} settings={effective.settings} />
      <Preview {...preview} fit={fit} setFit={setFit} pageSize={effective.settings.pageSize} />
      <Assistant key={resume.id} resume={resume} update={update} notify={notify} fit={fit} setFit={setFit} />
    </div>
    {historyOpen && <HistoryDialog store={store} onClose={() => setHistoryOpen(false)} notify={notify} />}
    {message && <div className="toast" role="status"><CircleHelp size={17} /><span>{message}</span>
      <button className="icon-button" aria-label="Dismiss notification" onClick={() => notify('')}><X size={16} /></button></div>}
  </main>
}
