import { createElement } from 'react'
import { Document, Font, Link, Page, Text, View } from '@react-pdf/renderer'
import type { EffectiveRenderSettings } from '@resume-studio/config/editor-policy'
import { contactItems, hasContent, hasEntryContent, safeLink, sectionLabels, type ResumeContent } from './content.ts'

// Shared, runtime-agnostic renderer globals. `Font.register` needs
// environment-specific font sources, so it stays with the browser wiring in
// the prototype's pdf.tsx and the node test fixtures; the hyphenation
// callback is font-independent and belongs here so the browser preview and
// the node PDF suite produce the same line breaking.
Font.registerHyphenationCallback((word) => [word])

const ink = '#202634'
const muted = '#465365'

// The resume document consumes ONLY renderer-safe effective settings
// (`EffectiveRenderSettings`): the section order is a complete, unique
// permutation and the typography, margins and paper size are validated, so
// every section with content renders exactly once and no candidate content is
// silently dropped. The candidate's saved preferences never reach this
// component directly.
export function ResumePDF({ resume, settings }: { resume: ResumeContent; settings: EffectiveRenderSettings }) {
  const { basics } = resume
  const { font, fontSize, margins, pageSize, spacing, template } = settings
  const modern = template === 'modern'
  const accent = modern ? '#2556c8' : ink
  const contacts = contactItems(basics)
  const regular = { fontSize, lineHeight: 1.16 * spacing + 0.1 }
  return createElement(Document, { title: resume.title, author: basics.name, language: 'en' },
    createElement(Page, { size: pageSize, style: { padding: margins, fontFamily: font, color: ink, ...regular } },
      createElement(View, { style: { marginBottom: 17 * spacing, textAlign: modern ? 'left' : 'center' }, wrap: false },
        basics.name.trim() ? createElement(Text, { style: { fontSize: fontSize * 2.35, lineHeight: 1.18, fontWeight: 700, color: accent } }, basics.name) : null,
        basics.headline.trim() ? createElement(Text, { style: { marginTop: 4 * spacing, fontSize: fontSize * 1.13, lineHeight: 1.23, fontWeight: 700 } }, basics.headline) : null,
        contacts.length > 0 ? createElement(Text, { style: { marginTop: 6 * spacing, fontSize: fontSize * 0.88, color: muted } },
          contacts.map(({ text, url }, index) =>
            createElement(Text, { key: index }, index > 0 ? '   |   ' : '', url
              ? createElement(Link, { src: url, style: { color: muted, textDecoration: 'none' } }, text)
              : text))) : null),
      settings.sectionOrder.filter((section) => hasContent(resume, section)).map((section) =>
        createElement(View, { key: section, style: { marginBottom: 13 * spacing } },
          createElement(Text, {
            minPresenceAhead: fontSize * 1.9, style: {
              fontSize: fontSize * 0.92, fontWeight: 700, color: accent,
              marginBottom: 5 * spacing, paddingBottom: 3 * spacing, borderBottomWidth: 0.6,
              borderBottomColor: modern ? '#b9c9f2' : '#afb6c0',
            },
          }, sectionLabels[section].toUpperCase()),
          section === 'summary'
            ? createElement(Text, { orphans: 2, widows: 2 }, resume.summary.trim())
            : section === 'skills'
              ? createElement(Text, null, resume.skills.filter((skill) => skill.trim()).join(', '))
              : resume[section].filter(hasEntryContent).map((entry) =>
                createElement(View, { key: entry.id, style: { marginBottom: 8 * spacing } },
                  createElement(View, { minPresenceAhead: entry.bullets.some(({ text }) => text.trim()) ? fontSize * 1.35 : 0, wrap: false },
                    entry.title.trim() || entry.dates.trim() ? createElement(Text, { style: { fontWeight: 700 } },
                      entry.title.trim(),
                      entry.dates.trim() ? createElement(Text, { style: { fontWeight: 400, color: muted } },
                        entry.title.trim() ? '  |  ' : '', entry.dates.trim()) : null) : null,
                    entry.organization.trim() ? createElement(Text, { style: { color: muted, fontSize: fontSize * 0.91, marginTop: 1 } }, entry.organization) : null,
                    entry.url.trim() ? createElement(Text, { style: { marginTop: 2, fontSize: fontSize * 0.86 } },
                      safeLink(entry.url) ? createElement(Link, { src: safeLink(entry.url)!, style: { color: accent } }, entry.url) : entry.url) : null),
                  entry.bullets.filter(({ text }) => text.trim()).map(({ id, text }) =>
                    createElement(Text, { key: id, orphans: 2, widows: 2, style: { marginLeft: 9, marginTop: 2 * spacing } }, '•  ', text.trim()))))))
    ))
}
