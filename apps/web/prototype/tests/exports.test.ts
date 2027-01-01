import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { activeEditorPolicy, editorPaperDimensions, resolveEffectiveRenderSettings } from '@resume-studio/config/editor-policy'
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
