import {
  activeEditorPolicy, editorSectionIds, type EditorFontFamily, type EditorPaperSizeId,
  type EditorPolicy, type EditorSectionId, type EditorTemplateId, type EffectiveRenderSettings,
  type RenderSettings, type RenderSettingsField, type SavedRenderSettings,
} from '@resume-studio/config/editor-policy'

export type Section = EditorSectionId
export type EntrySection = 'experience' | 'education' | 'projects' | 'certifications'
export type Bullet = { id: string; text: string }
export type Entry = {
  id: string
  title: string
  organization: string
  dates: string
  url: string
  bullets: Bullet[]
  evidence?: Bullet[]
}
// The candidate's document content. Content validation is independent of the
// saved layout preferences (`metadata`), so a malformed, missing or null
// preference object can never cause valid content to be discarded.
export type ResumeContent = {
  id: string
  title: string
  basics: { name: string; email: string; headline: string; phone: string; location: string; website: string }
  summary: string
  experience: Entry[]
  education: Entry[]
  projects: Entry[]
  certifications: Entry[]
  skills: string[]
}
// The full stored document: content plus the candidate's saved layout
// preferences, preserved verbatim as an opaque value (they may be missing,
// null, scalar, array, malformed, unregistered or out-of-bounds; rendering
// always resolves them through `resolveEffectiveRenderSettings`, never
// `metadata` directly). Nothing in the storage lifecycle rewrites them:
// missing stays missing, null stays null, and every other original value
// survives restoration and autosave exactly as stored.
export type Resume = ResumeContent & { metadata: unknown }

// The resume section registry is owned by the shared editor policy contract
// (RS-009); the editor, preview and restore path consume it from there.
export const sections: readonly Section[] = editorSectionIds

export const sectionLabels: Record<Section, string> = {
  summary: 'Summary',
  experience: 'Experience',
  education: 'Education',
  projects: 'Projects',
  skills: 'Skills',
  certifications: 'Certifications',
}

export const createId = () => crypto.randomUUID()
export const createBullet = (text = ''): Bullet => ({ id: createId(), text })
export const createEntry = (): Entry => ({
  id: createId(), title: '', organization: '', dates: '', url: '', bullets: [],
})

// New-draft defaults come from the shared typed editor policy contract
// (RS-009 through RS-003); the editor never defines a second policy source.
// Every configured `newDraftDefaults` field — including `sectionOrder` —
// reaches ordinary new-draft creation through this function.
export function defaultSettingsFor(policy: EditorPolicy): RenderSettings {
  return {
    template: policy.newDraftDefaults.template,
    font: policy.newDraftDefaults.font,
    fontSize: policy.newDraftDefaults.fontSize,
    margins: policy.newDraftDefaults.margins,
    spacing: policy.newDraftDefaults.spacing,
    pageSize: policy.newDraftDefaults.pageSize,
    sectionOrder: [...policy.newDraftDefaults.sectionOrder],
  }
}
export const defaultSettings: RenderSettings = defaultSettingsFor(activeEditorPolicy)
export function emptyResume(policy: EditorPolicy = activeEditorPolicy): Resume {
  return {
    id: createId(),
    title: 'Untitled resume',
    basics: { name: '', email: '', headline: '', phone: '', location: '', website: '' },
    summary: '',
    experience: [],
    education: [],
    projects: [],
    skills: [],
    certifications: [],
    metadata: defaultSettingsFor(policy),
  }
}

export function sampleResume(policy: EditorPolicy = activeEditorPolicy): Resume {
  return {
    ...emptyResume(policy),
    title: 'Alex Morgan — Product Designer',
    basics: {
      name: 'Alex Morgan',
      headline: 'Senior Product Designer',
      email: 'alex.morgan@example.com',
      phone: '',
      location: 'Brooklyn, NY',
      website: 'alexmorgan.example.com',
    },
    summary: 'Product designer with 7 years of experience building clear, accessible digital experiences. I partner with engineering and research teams to turn complex workflows into products people can use with confidence.',
    experience: [
      {
        ...createEntry(),
        title: 'Senior Product Designer',
        organization: 'Forma Studio',
        dates: '2022 – Present',
        bullets: [
          createBullet('Led the redesign of onboarding for a B2B platform, increasing activation by 24%.'),
          createBullet('Worked on a shared design system with engineers across three product teams.'),
          createBullet('Ran interviews and usability tests to identify where customers struggled with setup.'),
        ],
      },
      {
        ...createEntry(),
        title: 'Product Designer',
        organization: 'Northline Digital',
        dates: '2019 – 2022',
        bullets: [
          createBullet('Designed responsive tools for operations teams, from early prototypes to launch.'),
          createBullet('Helped with research synthesis and shared findings with product teams.'),
        ],
      },
    ],
    education: [{
      ...createEntry(), title: 'BFA, Communication Design', organization: 'Parsons School of Design', dates: '2015 – 2019',
    }],
    skills: ['Product design', 'User research', 'Prototyping', 'Design systems', 'Accessibility', 'Figma'],
  }
}

export function hasContent(resume: ResumeContent, section: Section): boolean {
  if (section === 'summary') return Boolean(resume.summary.trim())
  if (section === 'skills') return resume.skills.some((skill) => skill.trim())
  return resume[section].some(hasEntryContent)
}

export function hasEntryContent(entry: Entry): boolean {
  return Boolean(entry.title.trim() || entry.organization.trim() || entry.dates.trim() || entry.url.trim()
    || entry.bullets.some((bullet) => bullet.text.trim()))
}

export function safeLink(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed) return
  const withProtocol = /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(withProtocol)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href
  } catch {
    return
  }
}

export function contactItems(basics: Resume['basics']) {
  return [
    { text: basics.email, url: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(basics.email) ? `mailto:${basics.email}` : undefined },
    { text: basics.phone, url: undefined },
    { text: basics.location, url: undefined },
    { text: basics.website, url: safeLink(basics.website) },
  ].filter(({ text }) => text.trim())
}

export function reorder<T>(array: readonly T[], from: number, to: number): T[] {
  if (from < 0 || to < 0 || from >= array.length || to >= array.length || from === to) return [...array]
  const result = [...array]
  const [item] = result.splice(from, 1)
  result.splice(to, 0, item)
  return result
}

// The design controls read their options, bounds and steps from the shared
// editor policy contract so a policy change reaches the controls without a
// second hardcoded source (RS-009 configuration coverage).
export type DesignControls = {
  templates: readonly EditorTemplateId[]
  fonts: readonly EditorFontFamily[]
  paperSizes: readonly EditorPaperSizeId[]
  fontSize: { min: number; max: number; step: number }
  margins: { min: number; max: number; step: number }
  spacing: { min: number; max: number; step: number }
}

/**
 * The saved preferences after ONE explicit design change: an object base
 * keeps every unrelated saved field verbatim (including invalid ones); a
 * non-object base starts a fresh preferences object — an explicit candidate
 * action is the only authorized replacement for unusable stored preferences.
 */
export function withSavedPreference(metadata: unknown, name: RenderSettingsField, value: unknown): SavedRenderSettings {
  const base = typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>) }
    : {}
  return { ...base, [name]: value }
}

export function designControlsFor(policy: EditorPolicy): DesignControls {
  return {
    templates: [...policy.catalog.templates],
    fonts: [...policy.catalog.fonts],
    paperSizes: [...policy.catalog.paperSizes],
    fontSize: { ...policy.typography.fontSize },
    margins: { ...policy.typography.margins },
    spacing: { ...policy.typography.spacing },
  }
}

// Plain-text export renders through the effective settings, never the saved
// preferences directly: the effective section order is a complete, unique
// permutation, so every section with content appears exactly once.
export function resumeText(resume: ResumeContent, settings: EffectiveRenderSettings): string {
  const groups = [[resume.basics.name, resume.basics.headline, contactItems(resume.basics).map(({ text }) => text).join(' | ')].filter(Boolean).join('\n')]
  for (const section of settings.sectionOrder) {
    if (!hasContent(resume, section)) continue
    const content = section === 'summary' ? resume.summary.trim()
      : section === 'skills' ? resume.skills.filter((skill) => skill.trim()).join(', ')
      : resume[section].filter(hasEntryContent).map((entry) =>
        [entry.title, entry.organization, entry.dates, entry.url, ...entry.bullets.filter(({ text }) => text.trim()).map(({ text }) => `• ${text}`)]
          .filter((value) => value.trim()).join('\n')).join('\n\n')
    groups.push(`${sectionLabels[section]}\n${content}`)
  }
  return groups.filter(Boolean).join('\n\n') + '\n'
}
