import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import {
  activeEditorPolicy, defaultEditorPolicy, editorPaperDimensions, editorPolicySchema,
  rendererUnitConversions, resolveEffectiveRenderSettings, type EditorPolicy,
} from '@resume-studio/config/editor-policy'
import { sampleResume, type Resume } from '../src/document.ts'
import { renderDocx } from '../src/exports.ts'

// Minimal read-only ZIP reader for the Open XML container (central-directory
// driven, so data-descriptor entries parse correctly); no new dependency.
function zipEntries(buffer: Buffer): Map<string, string> {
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
    if (filename === 'word/document.xml' || filename === 'word/styles.xml') {
      files.set(filename, method === 8 ? inflateRawSync(data).toString('utf8') : data.toString('utf8'))
    }
    offset += 46 + filenameLength + extraLength + commentLength
  }
  return files
}

async function renderDocxWith(resume: Resume, settings: ReturnType<typeof resolveEffectiveRenderSettings>['settings']) {
  const blob = await renderDocx(resume, settings)
  return zipEntries(Buffer.from(await blob.arrayBuffer()))
}

async function renderDocxWithPolicy(resume: Resume, settings: ReturnType<typeof resolveEffectiveRenderSettings>['settings'], policy: Parameters<typeof renderDocx>[2]) {
  const blob = await renderDocx(resume, settings, policy)
  return zipEntries(Buffer.from(await blob.arrayBuffer()))
}

async function docxFor(resume: Resume) {
  // The same resolution the application's download path performs: effective
  // settings from the saved preferences against the consumed policy.
  const settings = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy).settings
  const blob = await renderDocx(resume, settings)
  return zipEntries(Buffer.from(await blob.arrayBuffer()))
}

const prefs = (overrides: Record<string, unknown>): Resume['metadata'] =>
  ({ ...sampleResume().metadata, ...overrides }) as Resume['metadata']

test('the Word export consumes effective settings: page geometry, margins and typography come from the resolved record', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ fontSize: 20, margins: 10, pageSize: 'FOLIO' })
  const files = await docxFor(resume)
  const documentXml = files.get('word/document.xml') ?? ''
  const stylesXml = files.get('word/styles.xml') ?? ''
  assert.ok(documentXml.length > 0, 'the export contains a document body')
  // Page geometry derives from the registered paper dimensions (LETTER twips),
  // not the unsupported saved value and not a second hardcoded source.
  assert.ok(documentXml.includes(`w:w="${Math.round(editorPaperDimensions.LETTER.width * 20)}"`), 'Letter page width in twips from the contract')
  assert.ok(documentXml.includes(`w:h="${Math.round(editorPaperDimensions.LETTER.height * 20)}"`), 'Letter page height in twips from the contract')
  // Margins are the effective clamped 24pt (480 twips), not the saved 10pt.
  for (const side of ['top', 'left', 'bottom', 'right']) {
    assert.ok(documentXml.includes(`w:${side}="480"`), `effective 24pt ${side} margin in twips`)
  }
  // Default typography is the effective clamped 15pt (30 half-points).
  assert.ok(stylesXml.includes('w:val="30"') || documentXml.includes('w:val="30"'), 'effective 15pt default font size in half-points')
  assert.ok(documentXml.includes('<w:sz w:val="71"'), 'the name heading uses the effective font size (30 half-points x 2.35, rounded)')
  assert.ok(!documentXml.includes('w:w="19840"') && !documentXml.includes('w:top="200"'), 'the unsupported saved values never reach the bytes')
})

test('the Word export renders the recovered complete section order exactly once per section', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ sectionOrder: ['summary', 'summary'] })
  const files = await docxFor(resume)
  const documentXml = files.get('word/document.xml') ?? ''
  for (const heading of ['SUMMARY', 'EXPERIENCE', 'EDUCATION', 'SKILLS']) {
    assert.equal(documentXml.split(`>${heading}<`).length - 1, 1, `${heading} appears exactly once in the document body`)
  }
  // A valid custom order is respected end to end.
  const reversed = sampleResume()
  reversed.metadata = prefs({ sectionOrder: ['skills', 'experience', 'summary', 'education', 'projects', 'certifications'] })
  const customXml = (await docxFor(reversed)).get('word/document.xml') ?? ''
  assert.ok(customXml.indexOf('>SKILLS<') < customXml.indexOf('>EXPERIENCE<'), 'the explicit order reaches the exported bytes')
  assert.ok(customXml.indexOf('>EXPERIENCE<') < customXml.indexOf('>SUMMARY<'), 'the explicit order reaches the exported bytes (2)')
})

test('the Word export honors A4 geometry from the contract', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ pageSize: 'A4' })
  const files = await docxFor(resume)
  const documentXml = files.get('word/document.xml') ?? ''
  assert.ok(documentXml.includes(`w:w="${Math.round(editorPaperDimensions.A4.width * 20)}"`), 'A4 page width in twips from the contract')
  assert.ok(documentXml.includes(`w:h="${Math.round(editorPaperDimensions.A4.height * 20)}"`), 'A4 page height in twips from the contract')
})

test('valid saved preferences reach the Word export unchanged', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ margins: 47, fontSize: 11 })
  const files = await docxFor(resume)
  const documentXml = files.get('word/document.xml') ?? ''
  const stylesXml = files.get('word/styles.xml') ?? ''
  assert.ok(documentXml.includes('w:top="940"'), 'the saved 47pt margins render verbatim (940 twips)')
  assert.ok(stylesXml.includes('w:val="22"'), 'the saved 11pt font size renders verbatim (22 half-points)')
})

// ---- RS-009 E1 second remediation: renderer-safe geometry and numerics ----

test('the Word generator rejects collapsing geometry before generating any bytes', async () => {
  const resume = sampleResume()
  const base = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy).settings
  // The independent-review Letter case: 305.99pt margins leave exactly zero
  // usable width after twip conversion (12240 - 2x6120).
  const letterCollapse = { ...base, margins: 305.99, pageSize: 'LETTER' } as typeof base
  await assert.rejects(renderDocx(resume, letterCollapse), /usable area|safe renderer measure/,
    'mutation target: zero-usable-width Letter geometry must be rejected before generation')
  // The independent-review A4 case: 297.639pt margins leave exactly zero
  // usable width on the A4 sheet (11906 - 2x5953).
  const a4Collapse = { ...base, margins: 297.639, pageSize: 'A4' } as typeof base
  await assert.rejects(renderDocx(resume, a4Collapse), /usable area|safe renderer measure/,
    'zero-usable-width A4 geometry must be rejected before generation')
  // Just past the point boundary is rejected for the raw point area.
  const negative = { ...base, margins: 306.01, pageSize: 'LETTER' } as typeof base
  await assert.rejects(renderDocx(resume, negative), /usable area/)
  // The largest margins whose rounded twip form keeps positive usable width
  // still generate, with the exact converted geometry in the XML. This needs
  // a schema-valid permissive policy (LETTER-only catalog, wide margin
  // control), exercised through the injectable policy parameter.
  const permissive = editorPolicySchema.parse(structuredClone(defaultEditorPolicy) as never) as never as typeof defaultEditorPolicy
  ;(permissive.catalog as { paperSizes: string[] }).paperSizes = ['LETTER']
  ;(permissive.newDraftDefaults as { pageSize: string }).pageSize = 'LETTER'
  ;(permissive.typography.margins as { max: number }).max = 305.97
  const validatedPermissive = editorPolicySchema.parse(permissive)
  const boundary = { ...base, margins: 305.97, pageSize: 'LETTER' } as typeof base
  const files = await renderDocxWithPolicy(resume, boundary, validatedPermissive)
  const geometry = (files.get('word/document.xml') ?? '').match(/<w:pgSz [^>]*\/>/)?.[0] ?? ''
  assert.ok(geometry.includes('w:w="12240"'), 'the Letter page width in twips is the contract conversion')
  const margins = (files.get('word/document.xml') ?? '').match(/w:left="(\d+)"/)?.[1]
  assert.equal(margins, String(rendererUnitConversions.marginTwips(305.97)), 'the boundary margin is the contract conversion (6119 twips)')
})

test('the Word generator rejects overflowing typography before generating any bytes', async () => {
  const resume = sampleResume()
  const base = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy).settings
  // The independent-review case: Number.MAX_VALUE passed the old schema and
  // threw inside the generator ("Invalid value 'Infinity'"); it is now
  // rejected at the boundary before any generation work.
  const overflowFont = { ...base, fontSize: Number.MAX_VALUE } as typeof base
  await assert.rejects(renderDocx(resume, overflowFont), /safe renderer measure/,
    'mutation target: a font size whose converted measure overflows must be rejected before generation')
  // The independent-review case: extreme spacing previously serialized
  // w:line="Infinity" into the Word XML; it is now rejected at the boundary.
  const overflowSpacing = { ...base, spacing: 1e308 } as typeof base
  await assert.rejects(renderDocx(resume, overflowSpacing), /safe renderer measure/,
    'a spacing whose line measure overflows must be rejected before generation')
})

test('a mutated or impostor section order never reaches the Word generator', async () => {
  const resume = sampleResume()
  const base = resolveEffectiveRenderSettings(resume.metadata, activeEditorPolicy).settings
  const impostor = { ...base, sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'] } as typeof base
  await assert.rejects(renderDocx(resume, impostor), /permutation/,
    'mutation target: an invalid section order must be rejected at the generator boundary, so duplicate headings can never be emitted')
})

test('emitted Word XML carries only finite integer geometry and typography measures', async () => {
  const resume = sampleResume()
  resume.metadata = prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4' })
  const files = await docxFor(resume)
  const documentXml = files.get('word/document.xml') ?? ''
  const stylesXml = files.get('word/styles.xml') ?? ''
  assert.ok(!documentXml.includes('Infinity') && !stylesXml.includes('Infinity'), 'no Infinity is serialized into the Word XML')
  assert.ok(!documentXml.includes('NaN') && !stylesXml.includes('NaN'), 'no NaN is serialized into the Word XML')
  // Every geometry and typography measure in the XML is a finite integer.
  for (const xml of [documentXml, stylesXml]) {
    for (const match of xml.matchAll(/(?:w:line|w:before|w:after|w:sz|w:w|w:h|w:top|w:right|w:bottom|w:left) w:val="([^"]+)"/g)) {
      assert.ok(/^-?\d+$/.test(match[1]!), `the measure ${match[0]} is a plain integer`)
    }
  }
  // The usable width on A4 stays strictly positive with the shared conversions.
  const pageWidth = Number(documentXml.match(/<w:pgSz [^>]*w:w="(\d+)"/)?.[1])
  const leftMargin = Number(documentXml.match(/w:left="(\d+)"/)?.[1])
  assert.ok(pageWidth - 2 * leftMargin > 0, `usable width ${pageWidth - 2 * leftMargin} twips stays positive`)
})
