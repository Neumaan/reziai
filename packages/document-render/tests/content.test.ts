import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  renderContentBounds, snapshotResumeContent,
  type Entry, type ResumeContent,
} from '../src/content.ts'
import { fixtureResume } from './fixtures.ts'

// RS-009 E5 — the render content boundary (#264): snapshot before validation,
// read each contract field exactly once, fail closed on anything that is not
// the documented plain shape, and never read opaque draft metadata.

test('valid content snapshots losslessly and ignores storage-only fields', () => {
  const resume = fixtureResume()
  resume.metadata = { anything: 'opaque', nested: { deep: [1, 2, 3] } }
  const snapshot = snapshotResumeContent(resume)
  assert.equal(snapshot.title, resume.title)
  assert.equal(snapshot.basics.name, resume.basics.name)
  assert.equal(snapshot.basics.website, resume.basics.website)
  assert.equal(snapshot.summary, resume.summary)
  assert.deepEqual(snapshot.skills, resume.skills)
  assert.equal(snapshot.experience.length, resume.experience.length)
  assert.deepEqual(snapshot.experience[0]?.bullets, resume.experience[0]?.bullets)
  // Storage-only fields are not part of the render contract: the snapshot is
  // a fresh plain object that carries no reference to the caller's document.
  assert.ok(!('metadata' in snapshot) && !('id' in snapshot), 'the render snapshot carries only the contract fields')
  assert.notEqual(snapshot.experience, resume.experience)
  assert.notEqual(snapshot.experience[0], resume.experience[0])
})

test('opaque draft metadata is never read by the content boundary', () => {
  const resume = fixtureResume()
  // Hostile metadata: functions, class instances, getters that throw — none
  // of it may affect a rendering attempt, because the boundary never reads it.
  class Exotic { constructor() { this.value = 1 } }
  let trapReads = 0
  resume.metadata = {
    callback: () => 'never called',
    exotic: new Exotic(),
    get trap() { trapReads += 1; throw new Error('metadata must never be read') },
  }
  const snapshot = snapshotResumeContent(resume)
  assert.equal(snapshot.basics.name, 'Alex Morgan')
  assert.equal(trapReads, 0, 'the metadata getter was never invoked')
})

test('a stateful content impostor is captured once; later drift never reaches the snapshot', () => {
  const resume = fixtureResume()
  let titleReads = 0
  let summaryReads = 0
  const impostor = {
    ...resume,
    get title() {
      titleReads += 1
      return titleReads === 1 ? resume.title : 'MUTATED TITLE'
    },
    get summary() {
      summaryReads += 1
      return summaryReads === 1 ? resume.summary : 'MUTATED SUMMARY'
    },
  }
  const snapshot = snapshotResumeContent(impostor)
  assert.equal(snapshot.title, resume.title,
    'mutation target: the snapshot carries the first-read title, never a later drift')
  assert.equal(snapshot.summary, resume.summary)
  // The snapshot is isolated: mutating the source afterwards changes nothing.
  resume.basics.name = 'CHANGED AFTER SNAPSHOT'
  assert.equal(snapshot.basics.name, 'Alex Morgan')
})

test('malformed content is rejected with a render-content error before any renderer', () => {
  const resume = fixtureResume()
  const malformed: unknown[] = [
    'not an object',
    null,
    42,
    [],
    { ...resume, title: 42 },
    { ...resume, basics: 'not an object' },
    { ...resume, basics: { ...resume.basics, name: null } },
    { ...resume, summary: undefined },
    { ...resume, skills: 'Product design' },
    { ...resume, skills: ['ok', 42] },
    { ...resume, experience: 'none' },
    { ...resume, experience: ['not an object'] },
    { ...resume, experience: [{ ...resume.experience[0], title: false }] },
    { ...resume, experience: [{ ...resume.experience[0], bullets: 'none' }] },
    { ...resume, experience: [{ ...resume.experience[0], bullets: [{ id: 'b', text: 9 }] }] },
    { ...resume, experience: [{ ...resume.experience[0], bullets: [{ id: 3, text: 'no id type' }] }] },
    { ...resume, education: [new (class ImpostorEntry {})()] },
  ]
  for (const value of malformed) {
    assert.throws(() => snapshotResumeContent(value), /Invalid render content:/,
      `mutation target: ${JSON.stringify(value).slice(0, 60)} must be rejected with a render-content error`)
  }
})

test('a throwing content getter fails closed at the boundary', () => {
  const resume = fixtureResume()
  const impostor = {
    ...resume,
    get basics() { throw new Error('content exploded') },
  }
  assert.throws(() => snapshotResumeContent(impostor), /content exploded/,
    'a throwing getter propagates instead of rendering half-read content')
})

test('the content bounds are enforced before any allocation grows', () => {
  const resume = fixtureResume()
  const wide: ResumeContent & { metadata?: unknown } = { ...resume, skills: Array.from({ length: renderContentBounds.maxSkills + 1 }, () => 'skill') }
  assert.throws(() => snapshotResumeContent(wide), new RegExp(`skills exceeds the bounded length \\(${renderContentBounds.maxSkills}\\)`))
  const manyEntries: Entry[] = Array.from({ length: renderContentBounds.maxEntriesPerSection + 1 }, (_, index) => ({
    id: `e-${index}`, title: `Role ${index}`, organization: '', dates: '', url: '', bullets: [],
  }))
  assert.throws(() => snapshotResumeContent({ ...resume, experience: manyEntries }),
    new RegExp(`experience exceeds the bounded entry count \\(${renderContentBounds.maxEntriesPerSection}\\)`))
  const manyBullets = Array.from({ length: renderContentBounds.maxBulletsPerEntry + 1 }, (_, index) => ({ id: `b-${index}`, text: `bullet ${index}` }))
  assert.throws(() => snapshotResumeContent({ ...resume, experience: [{ ...resume.experience[0]!, bullets: manyBullets }] }),
    new RegExp(`bullets exceeds the bounded bullet count \\(${renderContentBounds.maxBulletsPerEntry}\\)`))
})

// ---- adversarial-review hardening: single-pass capture and faithful strings -

test('an iterator-swapping skills array cannot inject unvalidated content (validated == captured)', () => {
  const resume = fixtureResume()
  // The hostile array serves pristine strings to any FIRST full iteration
  // (the validator) and injected objects to any SECOND iteration (a copy).
  // With single-pass validate-and-capture there is no second iteration.
  let arrayReads = 0
  const swapped = new Proxy(['Product design', 'User research'], {
    get(target, property, receiver) {
      if (property === 'length') return 2
      if (typeof property === 'string' && /^\d+$/.test(property)) {
        arrayReads += 1
        // Every element read serves a valid string first, an injected object
        // on any later read of the same index.
        const reads = arrayReads
        const index = Number(property)
        return reads <= 2 ? target[index] : { toString: () => 'NEVER-VALIDATED-INJECTED-TEXT' }
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const impostor = { ...resume, skills: swapped }
  const snapshot = snapshotResumeContent(impostor)
  assert.deepEqual(snapshot.skills, ['Product design', 'User research'],
    'mutation target: the captured skills are exactly the values that were validated, never a later trap drift')
  assert.ok(snapshot.skills.every((skill) => typeof skill === 'string'),
    'no unvalidated object can reach the renderers through the skills copy')
})

test('a drifting-length content array cannot extend a bounded capture', () => {
  const resume = fixtureResume()
  let lengthReads = 0
  const drifting = new Proxy(resume.experience, {
    get(target, property, receiver) {
      if (property === 'length') {
        lengthReads += 1
        return lengthReads === 1 ? resume.experience.length : 5_000
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const snapshot = snapshotResumeContent({ ...resume, experience: drifting })
  assert.equal(snapshot.experience.length, resume.experience.length,
    'mutation target: the entries capture iterates against the once-read length, never a drifting trap')
  assert.equal(lengthReads, 1, 'the length trap was consulted exactly once')
  // The same guarantee for bullets.
  let bulletLengthReads = 0
  const driftingBullets = new Proxy(resume.experience[0]!.bullets, {
    get(target, property, receiver) {
      if (property === 'length') {
        bulletLengthReads += 1
        return bulletLengthReads === 1 ? resume.experience[0]!.bullets.length : 5_000
      }
      return Reflect.get(target, property, receiver)
    },
  })
  const snapshotBullets = snapshotResumeContent({
    ...resume,
    experience: [{ ...resume.experience[0]!, bullets: driftingBullets }, resume.experience[1]!],
  })
  assert.equal(snapshotBullets.experience[0]!.bullets.length, resume.experience[0]!.bullets.length,
    'mutation target: the bullets capture iterates against the once-read length')
})

test('strings no document format can encode faithfully are rejected at the boundary', () => {
  const resume = fixtureResume()
  // The adversarial-review reproductions: a C0 control character (the Word
  // writer drops it, the PDF writer splits the run) and a lone surrogate
  // (the Word writer emits U+FFFD, the PDF writer drops it). Both are
  // rejected once, here, so the formats can never disagree on accepted
  // content.
  const hostile: unknown[] = [
    { ...resume, basics: { ...resume.basics, name: 'Alex \u0001 Morgan' } },
    { ...resume, basics: { ...resume.basics, headline: 'Broken \uD800 Headline' } },
    { ...resume, summary: 'Summary with \u000B a vertical tab' },
    { ...resume, skills: ['Clean skill', 'Skill with \uFFFE an invalid character'] },
    { ...resume, experience: [{ ...resume.experience[0]!, title: 'Role \uDFFF' }] },
    { ...resume, experience: [{ ...resume.experience[0]!, bullets: [{ id: 'b', text: 'Bullet with \u0000 a NUL' }] }] },
  ]
  for (const value of hostile) {
    assert.throws(() => snapshotResumeContent(value), /no document format can encode faithfully/,
      `mutation target: ${JSON.stringify(value).slice(0, 60)} must be rejected before any renderer`)
  }
  // The control characters both formats encode natively stay accepted.
  const clean = snapshotResumeContent({ ...resume, summary: 'Line one\nLine two\tindented\r\n' })
  assert.equal(clean.summary, 'Line one\nLine two\tindented\r\n')
})
