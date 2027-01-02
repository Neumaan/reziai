import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeEditorPolicy, defaultEditorPolicy, editorPaperDimensions, editorPolicySchema,
  rendererUnitConversions, resolveEffectiveRenderSettings,
  type EffectiveRenderSettings, type RenderSettings,
} from '@resume-studio/config/editor-policy'
import { renderDocx, renderDocxFromInputs } from '../src/docx.ts'
import { validateRenderInputs } from '../src/validate.ts'
import { fixtureResume, prefs, settingsFromPrefs, zipEntries } from './fixtures.ts'

// RS-009 E5 — the Word generation boundary. The generator consumes only the
// record's validated frozen settings and a content snapshot captured before
// validation (#264): bytes and evidence can never disagree, malformed input
// is rejected before any generation work, and the geometry in the emitted
// XML comes from the contract's authoritative conversions.

async function docxXmlFor(content: unknown, settings: EffectiveRenderSettings) {
  const { bytes, inputs } = await renderDocx(content, settings)
  const files = zipEntries(Buffer.from(bytes))
  return { documentXml: files.get('word/document.xml') ?? '', stylesXml: files.get('word/styles.xml') ?? '', relsXml: files.get('word/_rels/document.xml.rels') ?? '', inputs }
}

test('the Word bytes carry exactly the record evidence: geometry, typography and margins', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4' }))
  const { documentXml, stylesXml, inputs } = await docxXmlFor(resume, settings)
  assert.ok(documentXml.length > 0, 'the export contains a document body')
  // Page geometry from the contract's conversions of the RECORDED values.
  assert.ok(documentXml.includes(`w:w="${rendererUnitConversions.paperTwips(editorPaperDimensions.A4.width)}"`), 'A4 page width in twips is the record conversion')
  assert.ok(documentXml.includes(`w:h="${rendererUnitConversions.paperTwips(editorPaperDimensions.A4.height)}"`), 'A4 page height in twips is the record conversion')
  for (const side of ['top', 'left', 'bottom', 'right']) {
    assert.ok(documentXml.includes(`w:${side}="${rendererUnitConversions.marginTwips(inputs.settings.margins)}"`), `the recorded ${side} margin in twips is the contract conversion`)
  }
  assert.ok(stylesXml.includes(`w:val="${rendererUnitConversions.fontHalfPoints(inputs.settings.fontSize)}"`), 'the recorded font size in half-points')
  // The returned record is frozen evidence.
  assert.ok(Object.isFrozen(inputs) && Object.isFrozen(inputs.settings))
})

test('the Word bytes carry the validated record values, not the caller\'s mutable object', async () => {
  const resume = fixtureResume()
  const base = settingsFromPrefs(prefs({}))
  // A stateful settings impostor: every value is individually valid at every
  // read, but reads drift after the first access. The bytes must reflect the
  // values that were actually validated (the first reads).
  let marginsReads = 0
  let fontReads = 0
  const impostor = {
    ...base,
    get margins() {
      marginsReads += 1
      return marginsReads === 1 ? 47.53 : 60
    },
    get font() {
      fontReads += 1
      return fontReads === 1 ? 'Lato' : 'Lora'
    },
  } as typeof base
  const { documentXml, inputs } = await docxXmlFor(resume, impostor)
  assert.equal(inputs.settings.margins, 47.53, 'the record carries the first-read margins')
  assert.equal(inputs.settings.font, 'Lato', 'the record carries the first-read font')
  assert.equal(documentXml.includes(`w:left="${rendererUnitConversions.marginTwips(47.53)}"`), true,
    'mutation target: the emitted margins are the record\'s validated conversion, never a later drift of the caller object')
  assert.equal(documentXml.includes('Lato'), true, 'the emitted document names the validated font')
})

test('the Word generator consumes the validated content snapshot, not the caller\'s document', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  let titleReads = 0
  let bulletReads = 0
  const impostor = {
    ...resume,
    get title() {
      titleReads += 1
      return titleReads === 1 ? resume.title : 'MUTATED TITLE'
    },
    experience: resume.experience.map((entry, index) => index === 0 ? {
      ...entry,
      get title() {
        bulletReads += 1
        return bulletReads === 1 ? entry.title : 'MUTATED ROLE'
      },
    } : entry),
  }
  const { documentXml } = await docxXmlFor(impostor, settings)
  assert.equal(documentXml.includes('MUTATED'), false,
    'mutation target: the emitted Word XML carries the validated content snapshot, never a later drift')
  assert.equal(documentXml.includes('Alex Morgan'), true)
  assert.equal(documentXml.includes('Senior Product Designer'), true)
})

test('malformed content is rejected before any Word bytes are generated', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({}))
  const malformed: unknown[] = [
    { ...resume, skills: 'Product design' },
    { ...resume, experience: [resume.experience[0]!, { ...resume.experience[0]!, bullets: 'none' }] },
    { ...resume, basics: { ...resume.basics, name: null } },
  ]
  for (const content of malformed) {
    await assert.rejects(renderDocx(content, settings), /Invalid render content:/,
      'mutation target: malformed content is rejected at the boundary with a render-content error, before generation')
  }
})

test('unsafe or impostor settings are rejected before any Word bytes are generated', async () => {
  const resume = fixtureResume()
  const base = settingsFromPrefs(prefs({}))
  const collapsing = { ...base, margins: 305.99, pageSize: 'LETTER' } as typeof base
  await assert.rejects(renderDocx(resume, collapsing), /usable area|safe renderer measure/,
    'zero-usable-twips geometry is rejected at the boundary')
  const overflow = { ...base, fontSize: Number.MAX_VALUE } as typeof base
  await assert.rejects(renderDocx(resume, overflow), /safe renderer measure/,
    'overflowing typography is rejected at the boundary')
  const duplicated = { ...base, sectionOrder: ['summary', 'summary', 'education', 'projects', 'skills', 'certifications'] } as typeof base
  await assert.rejects(renderDocx(resume, duplicated), /permutation/,
    'an impostor section order is rejected at the boundary')
})

test('an impostor record cannot make the Word bytes disagree with the validated record', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({ margins: 47.53 }))
  let marginsReads = 0
  const impostorRecord = {
    schemaVersion: 1,
    policyVersion: activeEditorPolicy.version,
    settings: {
      ...settings,
      get margins() {
        marginsReads += 1
        return marginsReads === 1 ? 47.53 : 60
      },
    },
  }
  const { bytes, inputs } = await renderDocxFromInputs(impostorRecord, resume, activeEditorPolicy)
  const documentXml = zipEntries(Buffer.from(bytes)).get('word/document.xml') ?? ''
  assert.equal(inputs.settings.margins, 47.53, 'the revalidated record carries the first-read margins')
  assert.equal(documentXml.includes(`w:left="${rendererUnitConversions.marginTwips(47.53)}"`), true,
    'mutation target: the bytes are generated from the revalidated frozen record, never from the impostor reference')
})

test('record-driven and settings-driven Word generation agree on every emitted value', async () => {
  const resume = fixtureResume()
  const settings = settingsFromPrefs(prefs({ font: 'Lora', fontSize: 12.5, margins: 40, spacing: 1.2, pageSize: 'A4', template: 'modern' }))
  const viaSettings = await docxXmlFor(resume, settings)
  const record = validateRenderInputs({
    schemaVersion: 1,
    policyVersion: activeEditorPolicy.version,
    settings,
  }, activeEditorPolicy)
  const viaRecord = await renderDocxFromInputs(record, resume, activeEditorPolicy)
  // The boundary revalidates into its own frozen record (it never trusts the
  // caller's object by reference); the returned evidence is value-identical
  // to the caller's record and is the exact object the generator consumed.
  assert.deepEqual({ ...viaRecord.inputs.settings }, { ...record.settings },
    'the returned evidence carries exactly the caller record\'s validated values')
  assert.ok(Object.isFrozen(viaRecord.inputs), 'the returned evidence is frozen')
  const recordXml = zipEntries(Buffer.from(viaRecord.bytes)).get('word/document.xml') ?? ''
  // Same content, same geometry, same typography. The docx library mints a
  // random relationship id per document instance, so the comparison
  // normalizes exactly those ids; everything else must be identical.
  const normalizeRids = (xml: string) => xml.replace(/r:id="rId[^"]*"/g, 'r:id="rIdX"')
  assert.equal(normalizeRids(recordXml), normalizeRids(viaSettings.documentXml),
    'both entries emit one identical document body')
  assert.deepEqual({ ...viaRecord.inputs.settings }, { ...viaSettings.inputs.settings })
})

test('supported links are preserved as real hyperlinks in the Word output', async () => {
  const resume = fixtureResume()
  resume.experience[0]!.url = 'https://forma-studio.example.com/work'
  const settings = settingsFromPrefs(prefs({}))
  const { documentXml, relsXml } = await docxXmlFor(resume, settings)
  assert.ok(documentXml.includes('<w:hyperlink'), 'the entry URL renders as a hyperlink element')
  assert.ok(relsXml.includes('https://forma-studio.example.com/work'), 'the entry hyperlink target is registered in the relationships')
  assert.ok(relsXml.includes('mailto:alex.morgan@example.com'), 'the email contact renders as a mailto relationship')
  assert.ok(documentXml.includes('alexmorgan.example.com'), 'the website text is preserved')
})

test('XML-special content is escaped, never emitted raw', async () => {
  const resume = fixtureResume()
  resume.basics.name = 'Alex & Morgan <Design> "Lead"'
  resume.basics.headline = 'R&D > Design Systems'
  resume.experience[0]!.bullets[0]!.text = 'Shipped A & B where A < B; Q&A "wins"'
  const settings = settingsFromPrefs(prefs({}))
  const { documentXml } = await docxXmlFor(resume, settings)
  assert.ok(documentXml.includes('Alex &amp; Morgan &lt;Design&gt;'), 'special characters are XML-escaped in the body')
  assert.equal(documentXml.includes('<Design>'), false, 'raw unescaped angle brackets never appear')
  assert.ok(documentXml.includes('R&amp;D &gt; Design Systems'), 'headline text is escaped')
  assert.ok(documentXml.includes('A &amp; B where A &lt; B; Q&amp;A'), 'bullet text is escaped')
})

test('the policy-boundary margin is emitted with the exact contract conversion', async () => {
  const resume = fixtureResume()
  const base = settingsFromPrefs(prefs({}))
  // The largest LETTER margins whose rounded twip form keeps positive usable
  // width (the E1 accepted boundary), through a schema-valid permissive policy.
  const permissive = editorPolicySchema.parse(structuredClone(defaultEditorPolicy) as never) as never as typeof defaultEditorPolicy
  ;(permissive.catalog as { paperSizes: string[] }).paperSizes = ['LETTER']
  ;(permissive.newDraftDefaults as { pageSize: string }).pageSize = 'LETTER'
  ;(permissive.typography.margins as { max: number }).max = 305.97
  const validatedPermissive = editorPolicySchema.parse(permissive)
  const boundary = { ...base, margins: 305.97, pageSize: 'LETTER' } as typeof base
  const { bytes, inputs } = await renderDocx(resume, boundary, validatedPermissive)
  const documentXml = zipEntries(Buffer.from(bytes)).get('word/document.xml') ?? ''
  assert.equal(inputs.settings.margins, 305.97)
  assert.ok(documentXml.includes(`w:left="${rendererUnitConversions.marginTwips(305.97)}"`),
    'mutation target: the boundary margin is the contract conversion (6119 twips)')
  const pageWidth = Number(documentXml.match(/<w:pgSz [^>]*w:w="(\d+)"/)?.[1])
  const leftMargin = Number(documentXml.match(/w:left="(\d+)"/)?.[1])
  assert.ok(pageWidth - 2 * leftMargin > 0, `usable width ${pageWidth - 2 * leftMargin} twips stays positive`)
})

test('an unfrozen caller settings object cannot corrupt a produced record', async () => {
  const resume = fixtureResume()
  const mutable = { ...settingsFromPrefs(prefs({})) } as RenderSettings
  const { inputs } = await renderDocx(resume, mutable as EffectiveRenderSettings)
  ;(mutable as { margins: number }).margins = 70
  assert.equal(inputs.settings.margins, 47, 'the record is isolated from the caller object after the boundary')
})
