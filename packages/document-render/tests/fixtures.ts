import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { Font, pdf } from '@react-pdf/renderer'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  activeEditorPolicy, resolveEffectiveRenderSettings,
  type EffectiveRenderSettings, type RenderSettings,
} from '@resume-studio/config/editor-policy'
import type { Entry, ResumeContent, Section } from '../src/content.ts'
import { ResumePDF } from '../src/pdf-document.ts'

// Shared node-side fixtures for the document/render package suites: PDF font
// registration (the same @fontsource sources the browser registers through
// Vite, embedded as data URIs because node fetch cannot read file:// URLs),
// deterministic content fixtures, and the read-only artifact inspectors used
// by the boundary and parity suites. Importing this module registers the
// fonts once per test process.
const require = createRequire(import.meta.url)

const fontSource = (family: string, weight: 400 | 700) => {
  const path = require.resolve(join('@fontsource', family.toLowerCase(), 'files', `${family.toLowerCase()}-latin-${weight}-normal.woff`))
  return `data:font/woff;base64,${readFileSync(path).toString('base64')}`
}
Font.register({ family: 'Lato', fonts: [{ src: fontSource('lato', 400) }, { src: fontSource('lato', 700), fontWeight: 700 }] })
Font.register({ family: 'Lora', fonts: [{ src: fontSource('lora', 400) }, { src: fontSource('lora', 700), fontWeight: 700 }] })

// The fixture mirrors the prototype's sample resume content exactly (same
// names, entries and bullets) with deterministic identifiers, so the pipeline
// suite's assertions carry over unchanged from the E1 prototype suite.
export type FixtureResume = ResumeContent & { metadata: unknown }

export const sampleId = (name: string) => `fixture-${name}`

export function fixtureResume(): FixtureResume {
  return {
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
        id: sampleId('experience-1'), title: 'Senior Product Designer', organization: 'Forma Studio', dates: '2022 – Present', url: '',
        bullets: [
          { id: sampleId('e1-b1'), text: 'Led the redesign of onboarding for a B2B platform, increasing activation by 24%.' },
          { id: sampleId('e1-b2'), text: 'Worked on a shared design system with engineers across three product teams.' },
          { id: sampleId('e1-b3'), text: 'Ran interviews and usability tests to identify where customers struggled with setup.' },
        ],
      },
      {
        id: sampleId('experience-2'), title: 'Product Designer', organization: 'Northline Digital', dates: '2019 – 2022', url: '',
        bullets: [
          { id: sampleId('e2-b1'), text: 'Designed responsive tools for operations teams, from early prototypes to launch.' },
          { id: sampleId('e2-b2'), text: 'Helped with research synthesis and shared findings with product teams.' },
        ],
      },
    ],
    education: [{
      id: sampleId('education-1'), title: 'BFA, Communication Design', organization: 'Parsons School of Design', dates: '2015 – 2019', url: '', bullets: [],
    }],
    projects: [],
    certifications: [],
    skills: ['Product design', 'User research', 'Prototyping', 'Design systems', 'Accessibility', 'Figma'],
    metadata: undefined,
  }
}

export function longFixtureResume(entries: number, bullets: number): FixtureResume {
  const resume = fixtureResume()
  resume.basics.name = 'Taylor Longform'
  const make = (index: number): Entry => ({
    id: `entry-${index}`, title: `Senior Role ${index}`, organization: `Company ${index}`, dates: `20${10 + index} – 20${11 + index}`, url: '',
    bullets: Array.from({ length: bullets }, (_, b) => ({ id: `b-${index}-${b}`, text: `Delivered measurable outcome ${index}.${b} by leading a cross-functional initiative with clear owners.` })),
  })
  resume.experience = Array.from({ length: entries }, (_, index) => make(index))
  resume.summary = 'Comprehensive summary. '.repeat(30)
  return resume
}

// Saved-layout preferences for a fixture: the policy's new-draft defaults
// with explicit overrides — the same shape the prototype's tests build from
// `sampleResume().metadata`.
export const prefs = (overrides: Partial<RenderSettings>): FixtureResume['metadata'] =>
  ({
    template: activeEditorPolicy.newDraftDefaults.template,
    font: activeEditorPolicy.newDraftDefaults.font,
    fontSize: activeEditorPolicy.newDraftDefaults.fontSize,
    margins: activeEditorPolicy.newDraftDefaults.margins,
    spacing: activeEditorPolicy.newDraftDefaults.spacing,
    pageSize: activeEditorPolicy.newDraftDefaults.pageSize,
    sectionOrder: [...activeEditorPolicy.newDraftDefaults.sectionOrder],
    ...overrides,
  }) as FixtureResume['metadata']

export function settingsFromPrefs(metadata: unknown): EffectiveRenderSettings {
  return resolveEffectiveRenderSettings(metadata, activeEditorPolicy).settings
}

// ---- real PDF generation (the node twin of the browser generator) ----------
export type Generated = { pages: number; blob: Blob; doc: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']> }

export async function generateReal(resume: ResumeContent): Promise<(settings: EffectiveRenderSettings) => Promise<Generated>> {
  return async (settings) => {
    const blob = await pdf(createElement(ResumePDF, { resume, settings })).toBlob()
    const data = new Uint8Array(await blob.arrayBuffer())
    const doc = await pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: false }).promise
    return { pages: doc.numPages, blob, doc }
  }
}

export type Item = { text: string; size: number; x: number; y: number }

export async function extractItems(doc: Generated['doc']): Promise<Item[]> {
  const items: Item[] = []
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number)
    const content = await page.getTextContent()
    for (const item of content.items) {
      if ('str' in item && item.str.trim()) {
        items.push({ text: item.str.trim(), size: item.transform[3], x: item.transform[4], y: item.transform[5] })
      }
    }
  }
  return items
}

export function headingCount(items: Item[], heading: string): number {
  return items.filter(({ text }) => text.toUpperCase() === heading.toUpperCase()).length
}

// ---- read-only Open XML container inspector --------------------------------
// Minimal central-directory-driven ZIP reader (data-descriptor entries parse
// correctly); no new dependency. Extracts the parts the suites assert on.
const docxParts = new Set(['word/document.xml', 'word/styles.xml', 'word/_rels/document.xml.rels'])

export function zipEntries(buffer: Buffer): Map<string, string> {
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 66_000); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break }
  }
  assert.ok(eocd >= 0, 'the docx blob contains a ZIP end-of-central-directory record')
  const entryCount = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const files = new Map<string, string>()
  for (let entry = 0; entry < entryCount; entry += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, `central directory entry ${entry} signature`)
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const filenameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const filename = buffer.subarray(offset + 46, offset + 46 + filenameLength).toString('utf8')
    const localFilenameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localFilenameLength + localExtraLength
    const data = buffer.subarray(dataStart, dataStart + compressedSize)
    if (docxParts.has(filename)) {
      files.set(filename, method === 8 ? inflateRawSync(data).toString('utf8') : data.toString('utf8'))
    }
    offset += 46 + filenameLength + extraLength + commentLength
  }
  return files
}

export const sectionHeadings = (order: readonly Section[]): string[] => order.map((section) => section.toUpperCase())
