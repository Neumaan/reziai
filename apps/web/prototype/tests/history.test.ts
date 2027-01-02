import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultEditorPolicy, editorPolicySchema, resolveEffectiveRenderSettings, type EditorPolicy } from '@resume-studio/config/editor-policy'
import {
  applyEdit, applyRedo, applySaveVersion, applyUndo, isResumeContent,
  restoreWorkspace, workspaceForStorage, type Version,
} from '../src/history.ts'
import { emptyResume, sampleResume, type Resume } from '../src/document.ts'

function draftWith(metadata: unknown): Resume {
  const resume = sampleResume()
  return { ...resume, basics: { ...resume.basics, name: 'Dana Kim' }, summary: 'Intact seeded summary.', metadata: metadata as Resume['metadata'] }
}

function versionOf(resume: Resume, id: string, name: string, metadata: unknown): Version {
  return { id, name, date: '2026-12-01T00:00:00.000Z', resume: { ...resume, id: `version-${id}`, metadata: metadata as Resume['metadata'] } }
}

// A schema-valid tightened policy (narrower bounds and catalogs).
function tightenedPolicy(): EditorPolicy {
  const policy = structuredClone(defaultEditorPolicy) as EditorPolicy
  policy.catalog.templates = ['modern']
  policy.typography.fontSize = { min: 9, max: 13, step: 0.5, default: 10 }
  policy.typography.margins = { min: 30, max: 60, step: 1, default: 35 }
  policy.onePageFit.minimumFontSize = 9
  policy.onePageFit.minimumMargins = 30
  policy.newDraftDefaults.template = 'modern'
  policy.newDraftDefaults.fontSize = 10
  policy.newDraftDefaults.margins = 35
  assert.equal(editorPolicySchema.safeParse(policy).success, true)
  return policy
}

// A schema-valid relaxed policy that widens the font-size bound.
function relaxedPolicy(): EditorPolicy {
  const policy = structuredClone(defaultEditorPolicy) as EditorPolicy
  policy.typography.fontSize = { min: 8.5, max: 25, step: 0.5, default: 11 }
  assert.equal(editorPolicySchema.safeParse(policy).success, true)
  return policy
}

test('content validation is independent of saved layout metadata', () => {
  const resume = draftWith(null)
  assert.equal(isResumeContent(resume), true)
  assert.equal(isResumeContent({ ...resume, metadata: undefined }), true)
  assert.equal(isResumeContent({ ...resume, metadata: { template: 'elegant', fontSize: -5 } }), true)
  assert.equal(isResumeContent({ ...resume, metadata: 'garbage' }), true)
  // Damaged content is still detected regardless of metadata.
  assert.equal(isResumeContent({ ...resume, basics: undefined }), false)
  assert.equal(isResumeContent({ ...resume, experience: [{ title: 5 }] }), false)
  assert.equal(isResumeContent(null), false)
  assert.equal(isResumeContent('resume'), false)
})

test('the destructive-restoration scenario from the independent review is corrected: null metadata preserves content and named versions', () => {
  const draft = draftWith(null)
  const version = versionOf(draft, 'v1', 'Offer draft', { template: 'modern', font: 'Lora', fontSize: 12, margins: 40, spacing: 1, pageSize: 'A4', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] })
  const restored = restoreWorkspace({ resume: draft, versions: [version] })
  assert.deepEqual(restored.losses, [], 'an intact draft with null saved metadata recovers without losses')
  assert.equal(restored.resume.basics.name, 'Dana Kim')
  assert.equal(restored.resume.summary, 'Intact seeded summary.')
  assert.equal(restored.resume.metadata, null, 'the null saved preferences are preserved verbatim')
  assert.equal(restored.versions.length, 1)
  assert.equal(restored.versions[0].name, 'Offer draft')
  assert.equal(restored.versions[0].resume.basics.name, 'Dana Kim')
})

test('missing, malformed and unsupported metadata never discard valid content or named versions', () => {
  for (const metadata of [undefined, null, 42, 'prefs', [], { template: 'elegant', fontSize: -5, sectionOrder: ['summary', 'summary'] }]) {
    const draft = draftWith(metadata)
    const version = versionOf(draft, 'v9', 'Snapshot', null)
    const restored = restoreWorkspace({ resume: draft, versions: [version] })
    assert.equal(restored.resume.basics.name, 'Dana Kim', `metadata ${JSON.stringify(metadata)}`)
    assert.ok(restored.resume.experience.length > 0, `metadata ${JSON.stringify(metadata)}: valid sections survive`)
    assert.equal(restored.versions.length, 1, `version survives metadata ${JSON.stringify(metadata)}`)
  }
})

test('saved preferences of every original shape are preserved VERBATIM through restoration and autosave', () => {
  // The second independent-review finding: missing, scalar and array metadata
  // previously became null during mount autosave. They now survive exactly
  // as stored — including through a reopen-and-autosave round trip.
  for (const metadata of [null, 42, 'prefs', [1, 2], { template: 'elegant', fontSize: -5 }]) {
    const draft = draftWith(metadata)
    const stored = { resume: draft, versions: [] }
    const restored = restoreWorkspace(stored)
    const payload = JSON.parse(JSON.stringify(workspaceForStorage({
      resume: restored.resume, undo: [], redo: [], versions: restored.versions, generation: restored.generation,
    }))) as { resume: { metadata?: unknown } }
    assert.deepEqual(payload.resume.metadata, metadata,
      `metadata ${JSON.stringify(metadata)} is preserved verbatim, never normalized to null`)
  }
  // Missing metadata stays missing: the autosave payload has no metadata key.
  const draft = sampleResume()
  delete (draft as { metadata?: unknown }).metadata
  const restored = restoreWorkspace({ resume: draft, versions: [] })
  const payload = JSON.parse(JSON.stringify(workspaceForStorage({
    resume: restored.resume, undo: [], redo: [], versions: restored.versions,
  }))) as { resume: Record<string, unknown> }
  assert.equal('metadata' in payload.resume, false, 'missing metadata stays missing after reopen and autosave')
})

test('valid content with invalid layout preferences preserves the preferences verbatim while rendering uses safe fallbacks', () => {
  const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
  const draft = draftWith(prefs)
  const restored = restoreWorkspace({ resume: draft, versions: [] })
  assert.deepEqual(restored.resume.metadata, prefs, 'saved preferences are preserved exactly, not rewritten')
  // Rendering resolves the effective settings from the unmodified preferences.
  const underDefault = resolveEffectiveRenderSettings(restored.resume.metadata, defaultEditorPolicy)
  assert.equal(underDefault.settings.fontSize, 15)
  assert.equal(underDefault.settings.template, 'classic')
  assert.equal(underDefault.settings.margins, 24)
  assert.ok(underDefault.adjustments.length > 0)
  // A tightened policy changes the fallbacks, still without touching storage.
  const underTightened = resolveEffectiveRenderSettings(restored.resume.metadata, tightenedPolicy())
  assert.equal(underTightened.settings.fontSize, 13)
  assert.equal(underTightened.settings.template, 'modern')
  assert.deepEqual(restored.resume.metadata, prefs)
})

test('multiple named versions with independently invalid metadata are all preserved verbatim', () => {
  const draft = draftWith(null)
  const versionA = versionOf(draft, 'a', 'A', { template: 'elegant', font: 'Lora', fontSize: 99, margins: 0, spacing: 1, pageSize: 'LETTER', sectionOrder: ['skills'] })
  const versionB = versionOf(draft, 'b', 'B', null)
  const versionC = versionOf(draft, 'c', 'C', 42)
  const restored = restoreWorkspace({ resume: draft, versions: [versionA, versionB, versionC] })
  assert.equal(restored.versions.length, 3)
  assert.deepEqual(restored.versions[0].resume.metadata, { template: 'elegant', font: 'Lora', fontSize: 99, margins: 0, spacing: 1, pageSize: 'LETTER', sectionOrder: ['skills'] })
  assert.equal(restored.versions[1].resume.metadata, null)
  assert.equal(restored.versions[2].resume.metadata, 42, 'a version with scalar saved preferences keeps them verbatim')
})

test('a version with damaged content is recovered field by field without discarding the valid ones', () => {
  const draft = draftWith(null)
  const good = versionOf(draft, 'good', 'Good', null)
  const damagedContent = { ...draft, id: 'bad', summary: 42 }
  const bad = { id: 'bad', name: 'Bad', date: '2026-12-01T00:00:00.000Z', resume: { ...damagedContent, metadata: null } }
  const restored = restoreWorkspace({ resume: draft, versions: [bad, good] })
  assert.equal(restored.versions.length, 2, 'a version with a malformed field survives with its valid fields recovered')
  const recoveredBad = restored.versions.find((version) => version.id === 'bad')
  assert.equal(recoveredBad?.resume.summary, '', 'the malformed summary resets to empty, not to invented content')
  assert.equal(recoveredBad?.resume.basics.name, 'Dana Kim', 'the version\'s valid fields survive')
  assert.equal(restored.droppedVersions, 0)
})

test('a version without usable identity is dropped while valid ones survive, and the loss is reported', () => {
  const draft = draftWith(null)
  const good = versionOf(draft, 'good', 'Good', null)
  const noIdentity = { resume: { ...draft }, name: 'NoId', date: '2026-12-01T00:00:00.000Z' }
  const restored = restoreWorkspace({ resume: draft, versions: [noIdentity, good] })
  assert.equal(restored.versions.length, 1)
  assert.equal(restored.versions[0].id, 'good')
  assert.equal(restored.droppedVersions, 1, 'the unusable version is counted, not silently lost')
  assert.ok(restored.losses.length > 0, 'the dropped version is reported as a loss for the recovery surface')
})

test('damaged current content recovers field by field: a malformed field never discards unrelated valid sections', () => {
  const draft = draftWith(null)
  // The exact second-review scenario: one malformed summary must not replace
  // the whole draft with the sample.
  const damagedSummary = { ...draft, summary: 42 }
  const restoredSummary = restoreWorkspace({ resume: damagedSummary, versions: [versionOf(draft, 'v1', 'Offer draft', null)] })
  assert.equal(restoredSummary.resume.basics.name, 'Dana Kim', 'valid basics survive a malformed summary')
  assert.equal(restoredSummary.resume.summary, '', 'the malformed summary resets to empty, never to invented content')
  assert.equal(restoredSummary.resume.experience[0]?.title, 'Senior Product Designer', 'valid experience survives')
  assert.deepEqual(restoredSummary.resume.skills, draft.skills, 'valid skills survive')
  assert.equal(restoredSummary.versions.length, 1, 'named versions survive a malformed current-draft field')
  assert.ok(restoredSummary.losses.some((loss) => loss.includes('summary')), 'the loss is reported')
  assert.notEqual(restoredSummary.resume.summary, sampleResume().summary, 'no sample content is fabricated over the candidate\'s data')
  assert.equal(restoredSummary.resume.basics.name, 'Dana Kim')
  // A malformed contact field preserves its valid siblings.
  const damagedContact = { ...draft, basics: { ...draft.basics, email: 42 } }
  const restoredContact = restoreWorkspace({ resume: damagedContact, versions: [] })
  assert.equal(restoredContact.resume.basics.name, 'Dana Kim', 'valid basics fields survive a malformed sibling field')
  assert.equal(restoredContact.resume.basics.email, '', 'the malformed field resets to empty')
  assert.equal(restoredContact.resume.summary, 'Intact seeded summary.')
  // Malformed nested entries: a bad bullet is dropped, its entry survives.
  const damagedEntry = { ...draft, experience: [{ ...draft.experience[0], bullets: [{ id: 'b1', text: 'Valid bullet.' }, { id: 'b2', text: 7 }, 42] }] }
  const restoredEntry = restoreWorkspace({ resume: damagedEntry, versions: [] })
  assert.deepEqual(restoredEntry.resume.experience[0]?.bullets, [{ id: 'b1', text: 'Valid bullet.' }],
    'valid bullets survive; malformed bullets are removed without dropping the entry')
  // Malformed evidence resets without dropping the entry.
  const damagedEvidence = { ...draft, experience: [{ ...draft.experience[0], evidence: 'not-an-array' }] }
  const restoredEvidence = restoreWorkspace({ resume: damagedEvidence, versions: [] })
  assert.equal(restoredEvidence.resume.experience[0]?.evidence, undefined, 'malformed evidence resets without dropping the entry')
  // Malformed skills keep the valid entries.
  const damagedSkills = { ...draft, skills: ['Valid skill', 42, null] }
  const restoredSkills = restoreWorkspace({ resume: damagedSkills, versions: [] })
  assert.deepEqual(restoredSkills.resume.skills, ['Valid skill'])
})

test('a stored draft that is not an object at all recovers to an empty draft, never the sample', () => {
  const draft = draftWith(null)
  const version = versionOf(draft, 'v2', 'Snapshot', null)
  const restored = restoreWorkspace({ resume: 42, versions: [version] })
  assert.equal(restored.resume.basics.name, '', 'the empty draft is honest: no invented candidate content')
  assert.equal(restored.resume.title, 'Untitled resume')
  assert.ok(!JSON.stringify(restored.resume).includes('Alex Morgan'), 'the sample is never fabricated over existing data')
  assert.equal(restored.versions.length, 1, 'named versions survive an unusable current draft')
  assert.ok(restored.losses.some((loss) => loss.includes('unreadable')), 'the unusable draft is reported for the recovery surface')
})

test('a cleared marker, generation and version cap are preserved by restoration', () => {
  // Cleared markers are handled by the read classifier; restoreWorkspace
  // itself keeps unrelated data untouched when the marker is absent.
  const restored = restoreWorkspace({ generation: 'tab-2' })
  assert.equal(restored.generation, 'tab-2')
  assert.deepEqual(restored.losses, [], 'an empty but well-formed record recovers without losses')
  assert.equal(restored.resume.basics.name, '', 'no resume field means an honest empty draft, not the sample')
  const draft = draftWith(null)
  const versions = Array.from({ length: 40 }, (_, index) => versionOf(draft, `v${index}`, `V${index}`, null))
  const capped = restoreWorkspace({ resume: draft, versions })
  assert.equal(capped.versions.length, 30)
  assert.equal(capped.droppedVersions, 10, 'cap-exceeded versions are counted as dropped')
})

test('repeated reopening never mutates stored data: restoration and autosave form a fixed point', () => {
  const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
  const draft = draftWith(prefs)
  const version = versionOf(draft, 'v1', 'Offer draft', { ...prefs, font: 'Lato' })
  const stored = { resume: draft, versions: [version] }
  const first = restoreWorkspace(stored)
  // The autosave payload of the restored state is semantically identical to
  // what was stored: nothing was rewritten by initialization.
  const payload = JSON.parse(JSON.stringify(workspaceForStorage({ resume: first.resume, undo: [], redo: [], versions: first.versions, generation: first.generation })))
  assert.deepEqual(payload.resume, draft)
  assert.deepEqual(payload.versions, [version])
  // Restoring the autosaved payload again yields the same state.
  const second = restoreWorkspace(payload)
  const payload2 = JSON.parse(JSON.stringify(workspaceForStorage({ resume: second.resume, undo: [], redo: [], versions: second.versions, generation: second.generation })))
  assert.deepEqual(payload2, payload)
  assert.deepEqual(second.losses, [], 'a lossy reopen followed by autosave becomes a clean fixed point')
  assert.deepEqual(second.resume.metadata, prefs)
})

test('policy relaxation restores eligible original preferences after reopening', () => {
  const prefs = { template: 'classic', font: 'Lato', fontSize: 20, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] }
  const draft = draftWith(prefs)
  // Tightened policy: the saved 20pt preference is out of bounds; effective
  // rendering falls back, but the saved preference is preserved verbatim.
  const restored = restoreWorkspace({ resume: draft, versions: [] })
  const tight = resolveEffectiveRenderSettings(restored.resume.metadata, tightenedPolicy())
  assert.equal(tight.settings.fontSize, 13)
  assert.ok(tight.adjustments.some(({ field }) => field === 'fontSize'))
  assert.deepEqual(restored.resume.metadata, prefs)
  // After the policy relaxes again, the original preference becomes effective
  // with no adjustment — nothing was overwritten while the policy was tight.
  const relaxed = resolveEffectiveRenderSettings(restored.resume.metadata, relaxedPolicy())
  assert.equal(relaxed.settings.fontSize, 20)
  assert.deepEqual(relaxed.adjustments, [])
})

test('explicit candidate edits update saved preferences while automatic fallbacks never write', () => {
  const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
  let state = { resume: draftWith(prefs), undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  // Repeated resolution (every render attempt) never writes to saved prefs.
  for (let i = 0; i < 3; i++) {
    resolveEffectiveRenderSettings(state.resume.metadata, defaultEditorPolicy)
    assert.deepEqual(state.resume.metadata, prefs)
  }
  // An explicit edit writes exactly the edited field into the saved prefs.
  state = applyEdit(state, (current) => ({ ...current, metadata: { ...(current.metadata as object), fontSize: 12.5 } }), 'design:fontSize', 1_000)
  assert.equal((state.resume.metadata as { fontSize: number }).fontSize, 12.5)
  assert.equal((state.resume.metadata as Record<string, unknown>).template, 'elegant', 'unrelated invalid saved fields are untouched by an explicit edit')
  // Autosave persists the explicit choice.
  const payload = JSON.parse(JSON.stringify(workspaceForStorage(state as never))) as { resume: Resume }
  assert.equal((payload.resume.metadata as Record<string, unknown>).fontSize, 12.5, 'autosave persists the explicit choice, never substituted defaults')
})

test('undo, redo and version restoration preserve saved preferences and remain reversible', () => {
  const prefs = { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] }
  const state = { resume: draftWith(prefs), undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  const edited = applyEdit(state, (current) => ({ ...current, metadata: { ...(current.metadata as object), font: 'Lora' } }), 'design:font', 1_000)
  assert.notEqual(edited.resume, state.resume)
  const undone = applyUndo(edited)
  assert.deepEqual(undone.resume.metadata, prefs, 'undo restores the previous saved preferences exactly')
  const redone = applyRedo(undone)
  assert.equal((redone.resume.metadata as Record<string, unknown>).font, 'Lora')
  // Restoring a named version is an ordinary reversible edit.
  const snapshot = versionOf(draftWith({ ...prefs, font: 'Lora' }), 'v3', 'Tailored', { ...prefs, font: 'Lora' })
  const withVersion = applySaveVersion(state, 'v3', '2026-12-01T00:00:00.000Z', 'Tailored')
  const restoredVersion = applyEdit(withVersion, () => snapshot.resume, undefined, 2_000)
  assert.deepEqual(restoredVersion.resume.metadata, snapshot.resume.metadata)
  assert.equal(restoredVersion.versions.length, 1, 'the named snapshot itself is immutable')
  assert.deepEqual(restoredVersion.versions[0].resume.metadata, prefs, 'restoring a version does not rewrite the stored snapshot')
  const back = applyUndo(restoredVersion)
  assert.deepEqual(back.resume.metadata, prefs)
})

test('rapid edits to the same field coalesce in the undo history and the cap is enforced', () => {
  const prefs = { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] }
  let state = { resume: draftWith(prefs), undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  state = applyEdit(state, (current) => ({ ...current, summary: 'a' }), 'summary', 1_000)
  state = applyEdit(state, (current) => ({ ...current, summary: 'ab' }), 'summary', 1_100)
  state = applyEdit(state, (current) => ({ ...current, summary: 'abc' }), 'summary', 1_200)
  assert.equal(state.undo.length, 1, 'same-field rapid edits coalesce into one undo entry')
  for (let index = 0; index < 55; index++) {
    state = applyEdit(state, (current) => ({ ...current, title: `Revision ${index}` }), `title:${index}`, 10_000 + index * 1_000)
  }
  assert.equal(state.undo.length, 50, 'the undo history is capped')
  assert.equal((applyUndo(state).resume as Resume).title, 'Revision 53', 'undo restores the state before the most recent edit')
})

test('empty drafts carry the configured new-draft defaults as explicit saved preferences', () => {
  const draft = emptyResume()
  assert.deepEqual(draft.metadata, { ...defaultEditorPolicy.newDraftDefaults, sectionOrder: [...defaultEditorPolicy.newDraftDefaults.sectionOrder] })
})

// ---- RS-009 E1 second remediation: historical snapshot isolation (P2) -----

test('an in-place history callback cannot mutate named snapshots or undo entries', () => {
  const draft = draftWith(null)
  const version = versionOf(draft, 'v1', 'Snapshot v1', null)
  const state = { resume: draft, undo: [] as Resume[], redo: [] as Resume[], versions: [version] as Version[] }
  const withVersion = applySaveVersion(state, 'v1', '2026-12-01T00:00:00.000Z', 'Snapshot v1')
  const restoredFromVersion = applyEdit(withVersion, () => version.resume, undefined, 1_000)
  const originalSkills = [...version.resume.skills]
  // A permitted in-place callback mutates nested data of the current draft.
  const mutated = applyEdit(restoredFromVersion, (current) => {
    current.skills.push('Injected skill')
    return { ...current }
  }, 'skills', 2_000)
  void mutated
  assert.deepEqual(version.resume.skills, originalSkills, 'mutation target: the named snapshot is isolated from in-place mutation')
  const undoEntry = mutated.undo.at(-1)!
  assert.ok(!undoEntry.skills.includes('Injected skill'), 'previous undo entries are isolated from in-place mutation')
  const storedVersion = withVersion.versions[0].resume
  assert.ok(!storedVersion.skills.includes('Injected skill'), 'the stored named version is isolated from in-place mutation')
  assert.ok(!restoredFromVersion.versions[0].resume.skills.includes('Injected skill'), 'no snapshot shares nested references with the live draft')
})

test('in-place mutation cannot reach redo entries, restored versions, or the current draft through a snapshot', () => {
  const draft = draftWith(null)
  const state = { resume: draft, undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  const edited = applyEdit(state, (current) => ({ ...current, title: 'Edited' }), 'title', 1_000)
  const undone = applyUndo(edited)
  assert.equal(undone.redo.length, 1)
  // A rogue in-place mutation of the LIVE draft after an undo: the redo
  // entry was cloned at undo time and stays intact.
  ;(undone.resume as { title: string }).title = 'Mutated in place'
  assert.equal(undone.redo[0].title, 'Edited', 'mutation target: the redo entry is an independent copy, not a reference to the live draft')
  assert.equal(undone.resume.title, 'Mutated in place', 'the live draft holds the rogue mutation')
  // A version restored into the current draft is an independent copy.
  const version = versionOf(draftWith(null), 'v2', 'Snapshot v2', null)
  const withVersion = applySaveVersion(state, 'v2', '2026-12-01T00:00:00.000Z', 'Snapshot v2')
  const restored = applyEdit(withVersion, () => version.resume, undefined, 3_000)
  assert.notEqual(restored.resume, version.resume, 'the restored current draft is not the stored snapshot object')
  const before = JSON.stringify(version.resume)
  applyEdit(restored, (current) => {
    current.summary = 'Mutated through the restored draft'
    return { ...current }
  }, 'summary', 4_000)
  assert.equal(JSON.stringify(version.resume), before, 'the stored version is unchanged after in-place mutation of the restored copy')
})

test('repeated undo/redo stays consistent after in-place mutations', () => {
  const draft = draftWith(null)
  let state = { resume: draft, undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  state = applyEdit(state, (current) => ({ ...current, summary: 'one' }), 'summary', 1_000)
  state = applyEdit(state, (current) => {
    current.summary = 'two (in place)'
    return { ...current }
  }, 'summary', 2_000)
  state = applyEdit(state, (current) => ({ ...current, summary: 'three' }), 'summary', 3_000)
  const undoneOnce = applyUndo(state)
  assert.equal(undoneOnce.resume.summary, 'two (in place)', 'undo restores the state as it was handed to the editor')
  const undoneTwice = applyUndo(undoneOnce)
  assert.equal(undoneTwice.resume.summary, 'one')
  const redoneOnce = applyRedo(undoneTwice)
  assert.equal(redoneOnce.resume.summary, 'two (in place)')
  const redoneTwice = applyRedo(redoneOnce)
  assert.equal(redoneTwice.resume.summary, 'three')
})
