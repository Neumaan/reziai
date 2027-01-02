import type { EditorSectionId } from '@resume-studio/config/editor-policy'

// RS-009 E5 — the shared render content contract. The resume content consumed
// by every renderer (browser preview, Word export, plain text) is owned HERE,
// in the shared document/render package, so the prototype and any future
// server-side delivery path (RS-017) validate and render ONE content shape
// with ONE interpretation — no duplicated engines and no per-caller policy.
//
// The contract is deliberately narrower than the stored draft: storage-only
// fields (the draft identifier, the opaque saved-layout `metadata` and the
// RS-010/RS-011 `evidence` annotations) are NOT part of the render content
// and are never read by the snapshot boundary below, so opaque or hostile
// metadata can never affect a rendering attempt. Content validation is
// independent of layout-settings validation, mirroring the storage lifecycle
// (RS-009 E1): a malformed preferences object can never make valid content
// unrenderable, and malformed content is rejected before any renderer runs.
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
}
export type ResumeContent = {
  title: string
  basics: { name: string; email: string; headline: string; phone: string; location: string; website: string }
  summary: string
  experience: Entry[]
  education: Entry[]
  projects: Entry[]
  certifications: Entry[]
  skills: string[]
}

export const sectionLabels: Record<Section, string> = {
  summary: 'Summary',
  experience: 'Experience',
  education: 'Education',
  projects: 'Projects',
  skills: 'Skills',
  certifications: 'Certifications',
}

// Technical safety bounds for one rendering attempt's content (allocation-
// bounded execution, mirroring the fit-ladder bound in the policy contract).
// These are not product policy: they bound the capture and generation cost of
// one document; the editor's real documents stay far below them, and content
// size policy itself belongs to the persistence checkpoints (RS-008).
export const renderContentBounds = {
  maxEntriesPerSection: 500,
  maxBulletsPerEntry: 200,
  maxSkills: 500,
} as const

// Characters that neither supported document representation can faithfully
// encode: XML 1.0 forbids most C0 controls (and both engines silently drop
// or replace them today, each in its own way), and lone surrogate code points
// are invalid Unicode that the engines mangle DIFFERENTLY (the Word writer
// emits U+FFFD while the PDF writer drops the run). A boundary-accepted value
// must mean the same thing in every format, so such strings are rejected
// here, once, fail-closed — never silently normalized per format
// (adversarial-review finding: the formats disagreed on accepted hostile
// strings, breaking the parity claim in both directions). Tab, newline and
// carriage return are the control characters both formats encode natively.
const unrenderableCharacter = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\uFFFE\uFFFF]/

function isRenderableString(value: string): boolean {
  return !unrenderableCharacter.test(value)
}

// ---- the snapshot boundary (#264: snapshot before validation) --------------
//
// Every property of the caller's object is read EXACTLY ONCE — validated and
// captured in the SAME read, so a stateful getter, an iterator-swapping
// array, a Proxy trap or a concurrently mutating impostor can never make the
// validated content differ from the content the renderers consume
// (adversarial-review finding: validating in one pass and copying in a second
// let a hostile array serve pristine values to the validator and injected
// objects to the copy). Array lengths are likewise read once and the capture
// loops iterate against the captured value, so a drifting length trap cannot
// extend a bounded capture. The boundary is fail-closed: anything that is
// not the documented plain shape — or a string no document format can
// faithfully encode — is rejected with a `render content` error BEFORE any
// renderer is invoked. Only the contract fields are read; every other
// property of the caller's object (identifiers, saved preferences, evidence
// annotations) is ignored, never copied, never rejected.

function plainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`Invalid render content: ${label} must be a plain object`)
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`Invalid render content: ${label} must be a plain object`)
  }
  return value as Record<string, unknown>
}

function readString(container: Record<string, unknown>, key: string, label: string): string {
  const value = container[key]
  if (typeof value !== 'string') {
    throw new TypeError(`Invalid render content: ${label} must be a string`)
  }
  if (!isRenderableString(value)) {
    throw new TypeError(`Invalid render content: ${label} contains a character no document format can encode faithfully (control character or invalid Unicode)`)
  }
  return value
}

function snapshotBullets(value: unknown, label: string): Bullet[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`Invalid render content: ${label} must be an array`)
  }
  const length = value.length
  if (length > renderContentBounds.maxBulletsPerEntry) {
    throw new RangeError(`Invalid render content: ${label} exceeds the bounded bullet count (${renderContentBounds.maxBulletsPerEntry})`)
  }
  const bullets: Bullet[] = []
  for (let index = 0; index < length; index += 1) {
    const bullet = plainObject(value[index], `${label}[${index}]`)
    bullets.push({
      id: readString(bullet, 'id', `${label}[${index}].id`),
      text: readString(bullet, 'text', `${label}[${index}].text`),
    })
  }
  return bullets
}

function snapshotEntries(value: unknown, label: string): Entry[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`Invalid render content: ${label} must be an array`)
  }
  const length = value.length
  if (length > renderContentBounds.maxEntriesPerSection) {
    throw new RangeError(`Invalid render content: ${label} exceeds the bounded entry count (${renderContentBounds.maxEntriesPerSection})`)
  }
  const entries: Entry[] = []
  for (let index = 0; index < length; index += 1) {
    const entry = plainObject(value[index], `${label}[${index}]`)
    entries.push({
      id: readString(entry, 'id', `${label}[${index}].id`),
      title: readString(entry, 'title', `${label}[${index}].title`),
      organization: readString(entry, 'organization', `${label}[${index}].organization`),
      dates: readString(entry, 'dates', `${label}[${index}].dates`),
      url: readString(entry, 'url', `${label}[${index}].url`),
      bullets: snapshotBullets(entry.bullets, `${label}[${index}].bullets`),
    })
  }
  return entries
}

/**
 * Capture and validate the render content for one rendering attempt from an
 * untrusted value. Reads every contract field exactly once — validating and
 * capturing in the same read — into a fresh plain object, and throws a
 * descriptive `render content` error on the first violation, so no renderer
 * is ever invoked on unvalidated content and no accepted string can be
 * silently mangled by one format but not the other. The returned snapshot is
 * private to the rendering attempt: later mutation of the caller's object
 * cannot reach it.
 */
export function snapshotResumeContent(value: unknown): ResumeContent {
  const document = plainObject(value, 'the resume document')
  const basics = plainObject(document.basics, 'basics')
  const skills = document.skills
  if (!Array.isArray(skills)) {
    throw new TypeError('Invalid render content: skills must be an array')
  }
  const skillsLength = skills.length
  if (skillsLength > renderContentBounds.maxSkills) {
    throw new RangeError(`Invalid render content: skills exceeds the bounded length (${renderContentBounds.maxSkills})`)
  }
  // Validate and capture in ONE pass: each element is read exactly once, and
  // the copy is built from the value that was actually validated.
  const skillsCopy: string[] = []
  for (let index = 0; index < skillsLength; index += 1) {
    const skill = skills[index]
    if (typeof skill !== 'string') {
      throw new TypeError('Invalid render content: every skills entry must be a string')
    }
    if (!isRenderableString(skill)) {
      throw new TypeError('Invalid render content: a skills entry contains a character no document format can encode faithfully (control character or invalid Unicode)')
    }
    skillsCopy.push(skill)
  }
  return {
    title: readString(document, 'title', 'title'),
    basics: {
      name: readString(basics, 'name', 'basics.name'),
      email: readString(basics, 'email', 'basics.email'),
      headline: readString(basics, 'headline', 'basics.headline'),
      phone: readString(basics, 'phone', 'basics.phone'),
      location: readString(basics, 'location', 'basics.location'),
      website: readString(basics, 'website', 'basics.website'),
    },
    summary: readString(document, 'summary', 'summary'),
    skills: skillsCopy,
    experience: snapshotEntries(document.experience, 'experience'),
    education: snapshotEntries(document.education, 'education'),
    projects: snapshotEntries(document.projects, 'projects'),
    certifications: snapshotEntries(document.certifications, 'certifications'),
  }
}

// ---- shared content interpretation (one implementation, every renderer) ----

export function hasEntryContent(entry: Entry): boolean {
  return Boolean(entry.title.trim() || entry.organization.trim() || entry.dates.trim() || entry.url.trim()
    || entry.bullets.some((bullet) => bullet.text.trim()))
}

export function hasContent(resume: ResumeContent, section: Section): boolean {
  if (section === 'summary') return Boolean(resume.summary.trim())
  if (section === 'skills') return resume.skills.some((skill) => skill.trim())
  return resume[section].some(hasEntryContent)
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

export function contactItems(basics: ResumeContent['basics']) {
  return [
    { text: basics.email, url: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(basics.email) ? `mailto:${basics.email}` : undefined },
    { text: basics.phone, url: undefined },
    { text: basics.location, url: undefined },
    { text: basics.website, url: safeLink(basics.website) },
  ].filter(({ text }) => text.trim())
}
