import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultEditorPolicy, editorPolicySchema, resolveEffectiveRenderSettings, type EditorPolicy } from '@resume-studio/config/editor-policy'
import {
  applyEdit, applyRedo, applySaveVersion, applyUndo, isResumeContent,
  restoreWorkspace, savedRenderSettings, workspaceForStorage, type Version,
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

test('saved preferences keep plain objects verbatim and normalize non-objects to null', () => {
  const prefs = { template: 'elegant', fontSize: 16, extra: 1 }
  assert.equal(savedRenderSettings(prefs), prefs)
  assert.equal(savedRenderSettings(null), null)
  assert.equal(savedRenderSettings(undefined), null)
  assert.equal(savedRenderSettings(42), null)
  assert.equal(savedRenderSettings('prefs'), null)
  assert.equal(savedRenderSettings([prefs]), null)
})

test('the destructive-restoration scenario from the independent review is corrected: null metadata preserves content and named versions', () => {
  const draft = draftWith(null)
  const version = versionOf(draft, 'v1', 'Offer draft', { template: 'modern', font: 'Lora', fontSize: 12, margins: 40, spacing: 1, pageSize: 'A4', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] })
  const restored = restoreWorkspace({ resume: draft, versions: [version] })
  assert.equal(restored.sampleFallback, false, 'an intact draft with null saved metadata must not fall back to the sample')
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
    assert.equal(restored.sampleFallback, false, `metadata ${JSON.stringify(metadata)}`)
    assert.equal(restored.resume.basics.name, 'Dana Kim')
    assert.equal(restored.versions.length, 1, `version survives metadata ${JSON.stringify(metadata)}`)
  }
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
  const versionC = versionOf(draft, 'c', 'C', { template: 'modern', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'A4', sectionOrder: ['summary', 'skills', 'experience', 'education', 'projects', 'certifications'] })
  const restored = restoreWorkspace({ resume: draft, versions: [versionA, versionB, versionC] })
  assert.equal(restored.versions.length, 3)
  assert.deepEqual(restored.versions[0].resume.metadata, { template: 'elegant', font: 'Lora', fontSize: 99, margins: 0, spacing: 1, pageSize: 'LETTER', sectionOrder: ['skills'] })
  assert.equal(restored.versions[1].resume.metadata, null)
  assert.deepEqual(restored.versions[2].resume.metadata, versionC.resume.metadata)
})

test('a version with damaged content is filtered without discarding the valid ones', () => {
  const draft = draftWith(null)
  const good = versionOf(draft, 'good', 'Good', null)
  const bad = { id: 'bad', name: 'Bad', date: '2026-12-01T00:00:00.000Z', resume: { ...draft, basics: undefined } }
  const restored = restoreWorkspace({ resume: draft, versions: [bad, good] })
  assert.equal(restored.versions.length, 1)
  assert.equal(restored.versions[0].id, 'good')
})

test('unrecoverable current content falls back to the sample while valid named versions still survive', () => {
  const draft = draftWith(null)
  const version = versionOf(draft, 'v2', 'Snapshot', null)
  const damaged = { ...draft, summary: 42 }
  const restored = restoreWorkspace({ resume: damaged, versions: [version] })
  assert.equal(restored.sampleFallback, true)
  assert.notEqual(restored.resume.id, damaged.id)
  assert.equal(restored.resume.basics.name, 'Alex Morgan')
  assert.equal(restored.versions.length, 1, 'named versions survive an unrecoverable current draft')
})

test('a cleared marker, generation and version cap are preserved by restoration', () => {
  // Cleared markers are handled by the hook's readHistory; restoreWorkspace
  // itself keeps unrelated data untouched when the marker is absent.
  const restored = restoreWorkspace({ generation: 'tab-2' })
  assert.equal(restored.generation, 'tab-2')
  assert.equal(restored.sampleFallback, true)
  const draft = draftWith(null)
  const versions = Array.from({ length: 40 }, (_, index) => versionOf(draft, `v${index}`, `V${index}`, null))
  assert.equal(restoreWorkspace({ resume: draft, versions }).versions.length, 30)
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
  assert.equal(second.sampleFallback, false)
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
  state = applyEdit(state, (current) => ({ ...current, metadata: { ...(current.metadata ?? {}), fontSize: 12.5 } }), 'design:fontSize', 1_000)
  assert.equal((state.resume.metadata as { fontSize: number }).fontSize, 12.5)
  assert.equal((state.resume.metadata as Record<string, unknown>).template, 'elegant', 'unrelated invalid saved fields are untouched by an explicit edit')
  // Autosave persists the explicit choice.
  const payload = JSON.parse(JSON.stringify(workspaceForStorage(state as never))) as { resume: Resume }
  assert.equal((payload.resume.metadata as Record<string, unknown>).fontSize, 12.5)
})

test('undo, redo and version restoration preserve saved preferences and remain reversible', () => {
  const prefs = { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] }
  const state = { resume: draftWith(prefs), undo: [] as Resume[], redo: [] as Resume[], versions: [] as Version[] }
  const edited = applyEdit(state, (current) => ({ ...current, metadata: { ...(current.metadata ?? {}), font: 'Lora' } }), 'design:font', 1_000)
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
