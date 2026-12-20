import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyProposal, createContactRedactor, prepareReview, resolveAssistantEndpoint, writingSuggestions } from '../src/assistant.ts'
import { resumeText, reorder, safeLink, sampleResume } from '../src/document.ts'
import { matchPosting } from '../src/matching.ts'

test('a proposal updates only its original bullet and rejects a changed source', () => {
  const resume = sampleResume()
  const [proposal] = writingSuggestions(resume)
  const edited = applyProposal(resume, proposal)
  assert.equal(edited.experience[0].bullets[1].text, proposal.replacement)
  assert.equal(edited.experience[1], resume.experience[1])
  assert.equal(applyProposal(edited, proposal), edited)
})

test('moving sections preserves the data and changes plain text order', () => {
  const resume = sampleResume()
  resume.metadata.sectionOrder = reorder(resume.metadata.sectionOrder, 0, 2)
  const text = resumeText(resume)
  assert.ok(text.indexOf('\nExperience\n') < text.indexOf('\nSummary\n'))
  assert.ok(text.includes('increasing activation by 24%'))
  assert.deepEqual(reorder(resume.metadata.sectionOrder, 0, -1), resume.metadata.sectionOrder)
})

test('external document links allow web targets', () => {
  assert.equal(safeLink('example.com/work'), 'https://example.com/work')
  assert.equal(safeLink('javascript:alert(1)'), undefined)
  assert.equal(safeLink('file:///etc/passwd'), undefined)
})

test('matching distinguishes aliases, missing skills, and visibly negated terms', () => {
  const resume = sampleResume()
  resume.skills = ['JavaScript', 'C++']
  resume.summary = 'No experience with Python.'
  const matches = matchPosting('Looking for JS, C++, Python, and Java.', resume)
  assert.deepEqual(Object.fromEntries(matches.map(({ skill, status }) => [skill, status])),
    { JavaScript: 'alias', 'C++': 'shown', Python: 'check', Java: 'gap' })
})

test('a verified project fact stays outside the resume until the user applies a proposal', () => {
  const resume = sampleResume()
  const entry = resume.experience[0]
  const [bullet] = entry.bullets
  const fact = { id: 'fact', text: 'I used Python to automate weekly reporting.' }
  entry.evidence = [fact]
  assert.equal(matchPosting('Python, Node.js', resume).find(({ skill }) => skill === 'Python')?.status, 'fact')
  assert.ok(!matchPosting('Node.js', resume).some(({ skill }) => skill === 'JavaScript'))
  assert.ok(!resumeText(resume).includes(fact.text))
  const proposal = { section: 'experience' as const, entryId: entry.id, bulletId: bullet.id,
    original: bullet.text, replacement: fact.text, reason: 'Include the confirmed project work.', facts: [fact] }
  assert.ok(resumeText(applyProposal(resume, proposal)).includes(fact.text))
  entry.evidence = []
  assert.equal(applyProposal(resume, proposal), resume)
})

test('AI review batches one entry and excludes unrelated hints and oversized highlights', () => {
  const resume = sampleResume()
  const entry = resume.experience[0]
  entry.bullets = Array.from({ length: 7 }, (_, index) => ({ id: String(index), text: `Built Python tool ${index}.` }))
  entry.bullets.push({ id: 'long', text: 'Dense text '.repeat(200) })
  entry.evidence = Array.from({ length: 4 }, (_, index) => ({ id: `fact-${index}`, text: 'Used Python in reporting.' }))
  const first = prepareReview(entry, 0, ['6'], ['Python', 'Figma'])
  assert.equal(first.batches, 2)
  assert.equal(first.excluded, 1)
  assert.deepEqual(first.body.bullets.map(({ bulletId }) => bulletId), ['6', '0', '1', '2', '3'])
  assert.deepEqual(first.body.matchedSkills, ['Python'])
  assert.equal(first.body.bullets[0].facts.length, 3)
  const last = prepareReview(entry, 4, ['6'])
  assert.equal(last.current, 1)
  assert.deepEqual(last.body.bullets.map(({ bulletId }) => bulletId), ['4', '5'])
  assert.ok(!JSON.stringify(first.body).includes(resume.basics.email))
})

test('assistant payload redaction preserves work numbers and removes common contact details', () => {
  const redact = createContactRedactor({
    name: 'Alex Morgan', headline: 'Developer', location: 'Brooklyn, NY',
    email: 'alex@example.com', phone: '+1 (202) 555-0130', website: 'alexmorgan.example.com',
  })
  const text = redact('Alex Morgan in Brooklyn, NY raised activation by 24% in 2022–2024. Reach alex@example.com, team@example.com or +1 (202) 555-0130. See alexmorgan.example.com and https://work.example/case-study.')
  assert.match(text, /raised activation by 24% in 2022–2024/)
  for (const privateValue of ['Alex Morgan', 'Brooklyn', '@example.com', '555-0130', 'alexmorgan.example.com', 'work.example']) {
    assert.ok(!text.includes(privateValue))
  }
})

test('assistant endpoints must stay on origin and carry no URL credentials', () => {
  const page = 'https://studio.example/editor'
  assert.equal(resolveAssistantEndpoint('/api/assistant', page), 'https://studio.example/api/assistant')
  assert.equal(resolveAssistantEndpoint('https://studio.example/api/assistant', page), 'https://studio.example/api/assistant')
  for (const endpoint of ['//other.example/review', 'http://studio.example/api/assistant', 'https://user:key@studio.example/api',
    '/api/review?key=secret', 'javascript:alert(1)']) {
    assert.equal(resolveAssistantEndpoint(endpoint, page), undefined)
  }
})
