import { useRef, useState, type ReactNode } from 'react'
import { BriefcaseBusiness, ChevronDown, ChevronUp, FileBadge, Folder, GraduationCap, GripVertical, Plus, SlidersHorizontal, Trash2, Type, UserRound, Wrench } from 'lucide-react'
import { activeEditorPolicy, type EditorFontFamily, type EditorPaperSizeId, type EditorTemplateId, type EffectiveRenderSettings, type RenderSettingsField } from '@resume-studio/config/editor-policy'
import { createBullet, createEntry, designControlsFor, reorder, sectionLabels, withSavedPreference, type Entry, type EntrySection, type Resume, type Section } from './document.ts'
import type { useResumeHistory } from './history.ts'

type Update = ReturnType<typeof useResumeHistory>['update']
const sectionIcons = { summary: Type, experience: BriefcaseBusiness, education: GraduationCap, projects: Folder, skills: Wrench, certifications: FileBadge }
const entryLabels: Record<EntrySection, { item: string; title: string; organization: string }> = {
  experience: { item: 'Position', title: 'Job title', organization: 'Company' },
  education: { item: 'Education', title: 'Degree or program', organization: 'School' },
  projects: { item: 'Project', title: 'Project name', organization: 'Organization' },
  certifications: { item: 'Certification', title: 'Credential', organization: 'Issuer' },
}

function TextField({ label, value, onChange, placeholder, type = 'text' }: {
  label: string; value: string; onChange: (value: string) => void; placeholder?: string; type?: string
}) {
  return <label className="field"><span>{label}</span>
    <input value={value} type={type} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
  </label>
}

function EntryEditor({ entry, section, update, index }: {
  entry: Entry; section: EntrySection; update: Update; index: number
}) {
  const [open, setOpen] = useState(index === 0 || !entry.title)
  const labels = entryLabels[section]
  const changeEntry = (change: (value: Entry) => Entry, field?: string) => update((resume) => ({
    ...resume, [section]: resume[section].map((value) => value.id === entry.id ? change(value) : value),
  }), field ? `${entry.id}:${field}` : undefined)
  const changeField = (field: 'title' | 'organization' | 'dates' | 'url', value: string) =>
    changeEntry((current) => ({ ...current, [field]: value }), field)

  return <div className="entry">
    <div className="entry-header">
      <button className="entry-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span><strong>{entry.title || `New ${labels.item.toLowerCase()}`}</strong>
          {entry.organization && <small>{entry.organization}</small>}</span>
        {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </button>
      {open && <button className="icon-button delete-button" title={`Remove ${labels.item.toLowerCase()}`}
        aria-label={`Remove ${entry.title || labels.item.toLowerCase()}`} onClick={() =>
          update((resume) => ({ ...resume, [section]: resume[section].filter((item) => item.id !== entry.id) }))}><Trash2 size={14} /></button>}
    </div>
    {open && <div className="entry-fields">
      <TextField label={labels.title} value={entry.title} onChange={(value) => changeField('title', value)} />
      <div className="field-grid">
        <TextField label={labels.organization} value={entry.organization} onChange={(value) => changeField('organization', value)} />
        <TextField label="Dates" placeholder="2022 – Present" value={entry.dates} onChange={(value) => changeField('dates', value)} />
      </div>
      {(section === 'projects' || section === 'certifications' || entry.url) && <TextField label="Link" placeholder="https://…" value={entry.url} onChange={(value) => changeField('url', value)} />}
      {entry.bullets.length > 0 && <div className="bullets">
        <span className="field-label">Highlights</span>
        {entry.bullets.map((bullet, index) => <div key={bullet.id} className="bullet">
          <span aria-hidden="true">•</span>
          <textarea aria-label={`Highlight ${index + 1} for ${entry.title || labels.item}`} rows={2} value={bullet.text}
            onChange={(event) => {
              const text = event.target.value
              changeEntry((value) => ({ ...value, bullets: value.bullets.map((item) => item.id === bullet.id ? { ...item, text } : item) }), bullet.id)
            }} />
          <button className="icon-button delete-button" aria-label={`Remove highlight ${index + 1}`} onClick={() =>
            changeEntry((value) => ({ ...value, bullets: value.bullets.filter((item) => item.id !== bullet.id) }))}><Trash2 size={13} /></button>
        </div>)}
      </div>}
      {!!entry.evidence?.length && <details className="job-context">
        <summary>Confirmed evidence ({entry.evidence.length})</summary>
        {entry.evidence.map((fact, index) => <div key={fact.id} className="bullet evidence-note">
          <span aria-hidden="true">•</span>
          <textarea aria-label={`Evidence ${index + 1} for ${entry.title}`} rows={3} maxLength={500} value={fact.text}
            onChange={(event) => {
              const text = event.target.value
              changeEntry((value) => ({ ...value, evidence: value.evidence?.map((item) => item.id === fact.id ? { ...item, text } : item) }), fact.id)
            }} />
          <button className="icon-button delete-button" aria-label={`Remove evidence ${index + 1}`} onClick={() =>
            changeEntry((value) => ({ ...value, evidence: value.evidence?.filter((item) => item.id !== fact.id) }))}><Trash2 size={13} /></button>
        </div>)}
      </details>}
      <button className="text-button" onClick={() => {
        const bullet = createBullet()
        changeEntry((value) => ({ ...value, bullets: [...value.bullets, bullet] }))
      }}><Plus size={15} /> Add highlight</button>
    </div>}
  </div>
}

function SectionHeader({ icon, label, summary, open, onClick, handle, children }:
  { icon: ReactNode; label: string; summary?: string; open: boolean; onClick: () => void; handle?: ReactNode; children?: ReactNode }) {
  return <div className="section-header">
    {handle}
    <button className="section-toggle" aria-expanded={open} onClick={onClick}>
      <span className="section-icon">{icon}</span>
      <strong>{label}</strong>
      {summary && <span className="section-summary">{summary}</span>}
      {open ? <ChevronUp size={15} className="chevron" /> : <ChevronDown size={15} className="chevron" />}
    </button>
    {children}
  </div>
}

const templateLabels: Record<EditorTemplateId, string> = { classic: 'Classic', modern: 'Modern' }
const paperLabels: Record<EditorPaperSizeId, string> = { LETTER: 'US Letter', A4: 'A4' }

export function Design({ resume, update, settings }: { resume: Resume; update: Update; settings: EffectiveRenderSettings }) {
  const controls = designControlsFor(activeEditorPolicy)
  // The controls display the effective settings (policy fallbacks applied) but
  // write explicit candidate choices into the saved preferences; an automatic
  // fallback never rewrites what the candidate saved. A no-op action —
  // re-selecting the value already in effect — writes nothing, so a recovered
  // fallback can never be persisted as if it were a candidate choice.
  const set = (name: RenderSettingsField, value: unknown) =>
    update((current) => (settings as Record<string, unknown>)[name] === value
      ? current
      : { ...current, metadata: withSavedPreference(current.metadata, name, value) }, `design:${name}`)
  return <div className="design-options">
    <h2>Template</h2>
    <div className="template-options">{controls.templates.map((template) =>
      <button className={`template-button ${template === settings.template ? 'active' : ''}`} aria-pressed={template === settings.template}
        key={template} onClick={() => set('template', template)}>
        <div className={`template-sheet ${template}`} aria-hidden="true"><b /><span /><i /><span /><span /><i /><span /></div>
        <span>{templateLabels[template]}</span>
      </button>)}</div>
    <h2>Typography & layout</h2>
    <div className="field-grid">
      <label className="field"><span>Typeface</span><select value={settings.font} onChange={(event) => set('font', event.target.value as EditorFontFamily)}>
        {controls.fonts.map((font) => <option key={font} value={font}>{font}</option>)}
      </select></label>
      <label className="field"><span>Paper size</span><select value={settings.pageSize} onChange={(event) => set('pageSize', event.target.value as EditorPaperSizeId)}>
        {controls.paperSizes.map((paper) => <option key={paper} value={paper}>{paperLabels[paper]}</option>)}
      </select></label>
    </div>
    <label className="range-field"><span>Font size <strong>{settings.fontSize} pt</strong></span>
      <input aria-label="Font size" type="range" min={controls.fontSize.min} max={controls.fontSize.max} step={controls.fontSize.step}
        value={settings.fontSize} onChange={(event) => set('fontSize', +event.target.value)} />
    </label>
    <label className="range-field"><span>Page margins <strong>{settings.margins} pt</strong></span>
      <input aria-label="Page margins" type="range" min={controls.margins.min} max={controls.margins.max} step={controls.margins.step}
        value={settings.margins} onChange={(event) => set('margins', +event.target.value)} />
    </label>
    <label className="range-field"><span>Spacing <strong>{Math.round(settings.spacing * 100)}%</strong></span>
      <input aria-label="Spacing" type="range" min={controls.spacing.min} max={controls.spacing.max} step={controls.spacing.step}
        value={settings.spacing} onChange={(event) => set('spacing', +event.target.value)} />
    </label>
  </div>
}

export function Editor({ resume, update, settings }: { resume: Resume; update: Update; settings: EffectiveRenderSettings }) {
  const [tab, setTab] = useState<'content' | 'design'>('content')
  const [expanded, setExpanded] = useState<string[]>(['experience'])
  const [dropTarget, setDropTarget] = useState<Section>()
  const dragging = useRef<Section>(undefined)
  const toggle = (section: string) => setExpanded((current) => current.includes(section) ? current.filter((item) => item !== section) : [...current, section])
  // A reorder is a real design change only when it moves a section inside the
  // order; boundary moves (Alt+Up on the first section, drops past the ends)
  // are no-ops that must not persist the recovered order as a saved choice.
  const pushSection = (from: number, to: number) => update((current) => {
    const order = settings.sectionOrder
    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to
      || from < 0 || to < 0 || from >= order.length || to >= order.length) return current
    return {
      ...current, metadata: withSavedPreference(current.metadata, 'sectionOrder', reorder(order, from, to)),
    }
  })
  const endDrag = () => { dragging.current = undefined; setDropTarget(undefined) }

  return <section className="editor-panel" aria-label="Resume editor">
    <div className="editor-tabs" role="group" aria-label="Editor mode">
      <button className={tab === 'content' ? 'active' : ''} aria-pressed={tab === 'content'} onClick={() => setTab('content')}><Type size={16} /> Content</button>
      <button className={tab === 'design' ? 'active' : ''} aria-pressed={tab === 'design'} onClick={() => setTab('design')}><SlidersHorizontal size={15} /> Design</button>
    </div>
    <div className="editor-scroll">
      {tab === 'design' ? <Design resume={resume} update={update} settings={settings} /> : <div className="sections">
        <div className="section-card basics-card">
          <SectionHeader icon={<UserRound size={16} />} label="Personal details" summary={resume.basics.name} open={expanded.includes('contact')} onClick={() => toggle('contact')} />
          {expanded.includes('contact') && <div className="section-body fields">
            {([
              ['name', 'Full name'], ['headline', 'Headline'], ['email', 'Email'],
              ['phone', 'Phone'], ['location', 'Location'], ['website', 'Website'],
            ] as const).map(([field, label]) => <TextField key={field} label={label} type={field === 'email' ? 'email' : field === 'phone' ? 'tel' : 'text'}
              value={resume.basics[field]} onChange={(value) => update((current) =>
                ({ ...current, basics: { ...current.basics, [field]: value } }), field)} />)}
          </div>}
        </div>
        <div className="section-list-heading"><h2>Resume sections</h2></div>
        {settings.sectionOrder.map((section, index, order) => {
          const Icon = sectionIcons[section]
          const open = expanded.includes(section)
          const count = section === 'summary' ? 0 : resume[section].length
          return <div className={`section-card ${dropTarget === section ? 'drop-target' : ''}`} key={section}
            onDragOver={(event) => {
              if (dragging.current && dragging.current !== section) {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'move'
                setDropTarget(section)
              }
            }}
            onDrop={(event) => {
              event.preventDefault()
              if (dragging.current) pushSection(order.indexOf(dragging.current), index)
              endDrag()
            }}>
            <SectionHeader icon={<Icon size={16} />} label={sectionLabels[section]} summary={count ? String(count) : undefined}
              open={open} onClick={() => toggle(section)} handle={
                <button className="drag-handle" draggable title="Drag to reorder or use Alt + arrow keys" aria-label={`Reorder ${sectionLabels[section]}`}
                  onKeyDown={(event) => {
                    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
                    event.preventDefault()
                    pushSection(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                  }}
                  onDragStart={(event) => {
                    dragging.current = section
                    event.dataTransfer.setData('text/plain', section)
                    event.dataTransfer.effectAllowed = 'move'
                  }} onDragEnd={endDrag}><GripVertical size={15} /></button>
              }>
              <div className="section-arrows">
                <button className="icon-button" aria-label={`Move ${sectionLabels[section]} up`} disabled={index === 0} onClick={() => pushSection(index, index - 1)}><ChevronUp size={14} /></button>
                <button className="icon-button" aria-label={`Move ${sectionLabels[section]} down`} disabled={index === order.length - 1} onClick={() => pushSection(index, index + 1)}><ChevronDown size={14} /></button>
              </div>
            </SectionHeader>
            {open && <div className="section-body">
              {section === 'summary' && <label className="field"><span>Professional summary</span>
                <textarea rows={5} value={resume.summary} onChange={(event) => {
                  const summary = event.target.value
                  update((current) => ({ ...current, summary }), 'summary')
                }} /></label>}
              {section === 'skills' && <label className="field"><span>Comma-separated skills</span>
                <textarea rows={4} value={resume.skills.join(',')} onChange={(event) => {
                  const skills = event.target.value.split(',')
                  update((current) => ({ ...current, skills }), 'skills')
                }} /></label>}
              {section !== 'summary' && section !== 'skills' && <>
                {resume[section].map((entry, index) => <EntryEditor key={entry.id} {...{ entry, section, index, update }} />)}
                <button className="text-button add-entry" onClick={() => {
                  const entry = createEntry()
                  update((current) => ({ ...current, [section]: [...current[section], entry] }))
                }}><Plus size={15} /> Add {entryLabels[section].item.toLowerCase()}</button>
              </>}
            </div>}
          </div>
        })}
      </div>}
    </div>
  </section>
}
