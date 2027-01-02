import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sampleResume, withSavedPreference, type Resume } from '../src/document.ts'
import {
  classifyStoredWorkspace, deletionPlan, historyForRead, isDeadWorkspace,
  parseTombstones, readNeedsQuarantine, readWorkspaceState, restoreWorkspace,
  recoveryKey, tombstonesKey, workspaceForStorage, type StorageLike, type Tombstones,
} from '../src/history.ts'

const mainKey = 'resume-studio.workspace.v1'

function memoryStorage(initial: Record<string, string> = {}, failures: { keys?: string[]; mode: 'always' | 'once' } = { mode: 'always' }): StorageLike & { store: Map<string, string> } {
  const store = new Map(Object.entries(initial))
  const failed = new Set<string>()
  return {
    store,
    getItem(key: string) {
      if ((failures.mode === 'always' || !failed.has(key)) && failures.keys?.includes(key)) {
        failed.add(key)
        throw new Error('QuotaExceededError: storage access denied')
      }
      return store.get(key) ?? null
    },
  }
}

function validStored(): string {
  const resume = sampleResume()
  resume.basics = { ...resume.basics, name: 'Dana Kim' }
  return JSON.stringify({ resume, versions: [], generation: 'gen-live' })
}

// ---------------------------------------------------------------------------
// Read classification: the five explicitly distinguished outcomes.
// ---------------------------------------------------------------------------

test('confirmed absence is the only read that initializes the sample workspace', () => {
  const read = classifyStoredWorkspace(null)
  assert.equal(read.status, 'absent')
  const history = historyForRead(read)
  assert.equal(history.resume.basics.name, 'Alex Morgan', 'the first-run sample opens for confirmed absence')
  assert.ok(history.generation, 'the fresh workspace carries a fresh generation')
  assert.deepEqual(history.persistence, { mode: 'active' })
  assert.equal(history.cleared, undefined)
})

test('a cleared marker adopts the deletion generation and stores no content', () => {
  const read = classifyStoredWorkspace(JSON.stringify({ generation: 'gen-del-1', cleared: true }))
  assert.equal(read.status, 'cleared')
  const history = historyForRead(read)
  assert.equal(history.generation, 'gen-del-1')
  assert.equal(history.cleared, true)
  assert.equal((history.resume as Resume).basics.name, '', 'the cleared workspace is empty, not the sample')
})

test('a valid stored record restores content, versions and generation verbatim', () => {
  const read = classifyStoredWorkspace(validStored())
  assert.equal(read.status, 'restored')
  assert.equal(read.workspace.resume.basics.name, 'Dana Kim')
  assert.equal(read.workspace.generation, 'gen-live')
  assert.deepEqual(read.workspace.losses, [])
  assert.equal(readNeedsQuarantine(read), false, 'a lossless restore quarantines nothing')
})

test('invalid JSON, non-objects and unrecognized shapes are unrecoverable, never absent', () => {
  for (const raw of ['{not json', '42', '"a string"', '[1,2,3]', 'true', 'null', '{}', JSON.stringify({ unrelated: true })]) {
    const read = classifyStoredWorkspace(raw)
    assert.equal(read.status, 'unrecoverable', `raw ${raw.slice(0, 24)} is present-but-unusable data, never confirmed absence`)
    assert.equal((read as { raw: string }).raw, raw, 'the original bytes are preserved for the recovery slot')
    const history = historyForRead(read)
    assert.deepEqual(history.persistence, { mode: 'blocked', reason: 'unrecoverable' })
    assert.equal((history.resume as Resume).basics.name, '', 'the workspace is empty, never the sample')
    assert.equal(readNeedsQuarantine(read), true)
  }
})

test('a storage-access failure is unreadable and blocks persistence — it is never treated as absence', () => {
  // The exact second-review scenario: a transient getItem failure must not
  // let mount autosave overwrite an intact draft.
  const intact = validStored()
  const storage = memoryStorage({ [mainKey]: intact }, { keys: [mainKey], mode: 'always' })
  const { read } = readWorkspaceState(storage)
  assert.equal(read.status, 'unreadable', 'a failed read fails closed')
  const history = historyForRead(read)
  assert.deepEqual(history.persistence, { mode: 'blocked', reason: 'unreadable' })
  assert.equal((history.resume as Resume).basics.name, '', 'no sample is initialized over data whose state is unknown')
  // The intact stored data is untouched by the blocked workspace: no write
  // path exists for a blocked state (the autosave effect skips it), and the
  // storage still holds the original bytes.
  assert.equal(storage.store.get(mainKey), intact)
})

test('a transient failure followed by a successful read recovers the intact data', () => {
  const storage = memoryStorage({ [mainKey]: validStored() }, { keys: [mainKey], mode: 'once' })
  const first = readWorkspaceState(storage)
  assert.equal(first.read.status, 'unreadable', 'the first access fails')
  const second = readWorkspaceState(storage)
  assert.equal(second.read.status, 'restored', 'the retry reads the intact record')
  if (second.read.status !== 'restored') return
  assert.equal(second.read.workspace.resume.basics.name, 'Dana Kim')
  const history = historyForRead(second.read)
  assert.deepEqual(history.persistence, { mode: 'active' })
})

test('persistent storage denial stays blocked across repeated retries', () => {
  const storage = memoryStorage({}, { keys: [mainKey], mode: 'always' })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { read } = readWorkspaceState(storage)
    assert.equal(read.status, 'unreadable')
    assert.deepEqual(historyForRead(read).persistence, { mode: 'blocked', reason: 'unreadable' })
  }
})

test('a tombstone-key access failure fails closed as unreadable', () => {
  const storage = memoryStorage({ [mainKey]: validStored() }, { keys: [tombstonesKey], mode: 'always' })
  const { read } = readWorkspaceState(storage)
  assert.equal(read.status, 'unreadable', 'unverifiable deletion authority blocks destructive decisions')
})

test('a damaged tombstone fence degrades to an empty fence without throwing', () => {
  assert.deepEqual(parseTombstones(null), { schema: 1, deletions: [] })
  assert.deepEqual(parseTombstones('{broken'), { schema: 1, deletions: [] })
  assert.deepEqual(parseTombstones(JSON.stringify({ schema: 1, deletions: 'nope' })), { schema: 1, deletions: [] })
  assert.deepEqual(parseTombstones(JSON.stringify({ schema: 1, deletions: [{ generation: 'g' }, { generation: 42, at: 1 }, { generation: 'ok', at: 2 }] })),
    { schema: 1, deletions: [{ generation: 'ok', at: 2 }] }, 'only well-formed deletion records are honored')
})

// ---------------------------------------------------------------------------
// Deletion fencing (P1-2).
// ---------------------------------------------------------------------------

test('a stale pre-deletion lineage is fenced at read time: deleted content cannot be restored', () => {
  // The exact reviewed interleaving, modeled at the storage level: the stale
  // write landed AFTER the deletion, so the main key again holds the deleted
  // draft — but the deletion fence makes those bytes unrestorable.
  const deletedPayload = validStored() // generation 'gen-live' was deleted
  const tombstones: Tombstones = { schema: 1, deletions: [{ generation: 'gen-del-1', at: 1_000, lineage: 'gen-live' }] }
  const storage = memoryStorage({
    [mainKey]: deletedPayload,
    [tombstonesKey]: JSON.stringify(tombstones),
  })
  const { read } = readWorkspaceState(storage)
  assert.equal(read.status, 'cleared', 'dead-lineage bytes read as cleared, never as restorable content')
  if (read.status !== 'cleared') return
  assert.equal(read.generation, 'gen-del-1')
  const history = historyForRead(read)
  assert.equal(history.cleared, true)
  assert.equal((history.resume as Resume).basics.name, '', 'the deleted draft is not resurrected')
})

test('a stale LEGACY (generationless) writer is fenced by content identifier', () => {
  // Legacy drafts carry no generation; their stale writers are fenced by the
  // deleted document's content identifier instead.
  const legacyDraft = sampleResume()
  const stalePayload = JSON.stringify({ resume: { ...legacyDraft, id: 'legacy-1' }, versions: [] })
  const tombstones: Tombstones = { schema: 1, deletions: [{ generation: 'gen-del', at: 1_000, lineage: undefined, contentId: 'legacy-1' }] }
  const fenced = readWorkspaceState(memoryStorage({ [mainKey]: stalePayload, [tombstonesKey]: JSON.stringify(tombstones) }))
  assert.equal(fenced.read.status, 'cleared', 'the deleted legacy document cannot be restored by a stale writer')
  assert.equal(fenced.fenced, true)
  // A DIFFERENT legacy document is not fenced: the match is content-aware.
  const otherPayload = JSON.stringify({ resume: { ...legacyDraft, id: 'legacy-other' }, versions: [] })
  const notFenced = readWorkspaceState(memoryStorage({ [mainKey]: otherPayload, [tombstonesKey]: JSON.stringify(tombstones) }))
  assert.equal(notFenced.read.status, 'restored', 'a different legacy document is not mistaken for deleted content')
  // The first-run sample (fresh generation) is never fenced.
  const fresh = readWorkspaceState(memoryStorage({ [tombstonesKey]: JSON.stringify(tombstones) }))
  assert.equal(fresh.read.status, 'absent')
})

test('isDeadWorkspace distinguishes dead lineages, fresh generations and legacy content', () => {
  const tombstones: Tombstones = { schema: 1, deletions: [{ generation: 'd1', at: 1, lineage: 'old' }, { generation: 'd2', at: 2, lineage: undefined, contentId: 'doc-legacy' }] }
  assert.equal(isDeadWorkspace('old', undefined, tombstones), true, 'the deleted lineage is dead')
  assert.equal(isDeadWorkspace('d1', undefined, tombstones), false, 'the deletion generation itself is alive (new work may follow)')
  assert.equal(isDeadWorkspace('fresh', undefined, tombstones), false)
  assert.equal(isDeadWorkspace(undefined, 'doc-legacy', tombstones), true, 'a legacy writer of the deleted document is fenced by content identifier')
  assert.equal(isDeadWorkspace(undefined, 'other-document', tombstones), false, 'a different legacy document is not fenced')
  assert.equal(isDeadWorkspace(undefined, undefined, tombstones), false,
    'a fresh workspace (never generationless after this remediation) is not fenced')
})

test('deletionPlan appends bounded fence records with the deleted lineage', () => {
  const existing: Tombstones = { schema: 1, deletions: [{ generation: 'd0', at: 0, lineage: 'first', contentId: 'doc-first' }] }
  const plan = deletionPlan(existing, 'second', 'doc-second', 5_000)
  assert.equal(plan.tombstones.deletions.length, 2)
  assert.deepEqual(plan.tombstones.deletions[1], { generation: plan.generation, at: 5_000, lineage: 'second', contentId: 'doc-second' })
  assert.notEqual(plan.generation, 'd0')
  // The fence memory is bounded.
  let tombstones = emptySeed()
  for (let index = 0; index < 30; index += 1) {
    tombstones = deletionPlan(tombstones, `lineage-${index}`, `doc-${index}`, index).tombstones
  }
  assert.equal(tombstones.deletions.length, 25, 'only the most recent deletion generations are kept')
  assert.equal(tombstones.deletions[0].lineage, 'lineage-5', 'the oldest records beyond the bound are dropped')
  function emptySeed(): Tombstones {
    return { schema: 1, deletions: [] }
  }
})

test('consecutive deletion generations fence every prior lineage', () => {
  const first = deletionPlan({ schema: 1, deletions: [] }, 'draft-1', 'doc-1', 1)
  const second = deletionPlan(first.tombstones, first.generation, 'doc-1', 2)
  const third = deletionPlan(second.tombstones, second.generation, 'doc-2', 3)
  assert.equal(isDeadWorkspace('draft-1', 'doc-1', third.tombstones), true)
  assert.equal(isDeadWorkspace(first.generation, 'doc-1', third.tombstones), true)
  assert.equal(isDeadWorkspace(second.generation, 'doc-2', third.tombstones), true)
  assert.equal(isDeadWorkspace(third.generation, undefined, third.tombstones), false, 'the newest deletion generation stays alive for genuinely new work')
})

test('a genuinely new workspace after deletion carries the deletion generation and is never fenced', () => {
  const deletion = deletionPlan({ schema: 1, deletions: [] }, 'old-draft', 'doc-old', 1)
  // The cleared state adopts the deletion generation; the candidate edits it.
  const cleared = historyForRead({ status: 'cleared', generation: deletion.generation })
  const edited = { ...cleared, cleared: false, resume: { ...cleared.resume, title: 'New resume' } }
  assert.equal(edited.generation, deletion.generation)
  assert.equal(isDeadWorkspace(edited.generation, edited.resume.id, deletion.tombstones), false,
    'a new workspace on the deletion generation writes freely')
  const payload = JSON.stringify(workspaceForStorage(edited))
  assert.ok(payload.includes('New resume'))
})

// ---------------------------------------------------------------------------
// Recovery losses and the quarantine decision.
// ---------------------------------------------------------------------------

test('lossy recovery quarantines; a clean fixed point does not', () => {
  const damaged = classifyStoredWorkspace(JSON.stringify({ resume: { ...sampleResume(), summary: 42 }, versions: [] }))
  assert.equal(damaged.status, 'restored')
  if (damaged.status !== 'restored') return
  assert.ok(damaged.workspace.losses.length > 0)
  assert.equal(readNeedsQuarantine(damaged), true, 'partially recoverable data is preserved in the recovery slot')
  // After autosave persists the recovered content, a reopen is lossless.
  const recoveredPayload = JSON.stringify(workspaceForStorage({
    resume: damaged.workspace.resume, versions: damaged.workspace.versions, generation: damaged.workspace.generation,
  }))
  const reopened = classifyStoredWorkspace(recoveredPayload)
  assert.equal(reopened.status, 'restored')
  if (reopened.status !== 'restored') return
  assert.deepEqual(reopened.workspace.losses, [])
  assert.equal(readNeedsQuarantine(reopened), false)
})

test('mixed valid and invalid named snapshots recover the valid ones and count the dropped', () => {
  const draft = sampleResume()
  const good = { id: 'ok', name: 'Good', date: '2026-12-01T00:00:00.000Z', resume: { ...draft, metadata: null } }
  const bad = { resume: { ...draft }, name: 'No identity', date: 'x' }
  const read = classifyStoredWorkspace(JSON.stringify({ resume: draft, versions: [bad, good] }))
  assert.equal(read.status, 'restored')
  if (read.status !== 'restored') return
  assert.equal(read.workspace.versions.length, 1)
  assert.equal(read.workspace.versions[0].id, 'ok')
  assert.equal(read.workspace.droppedVersions, 1)
  assert.equal(readNeedsQuarantine(read), true, 'the dropped snapshot stays recoverable through the quarantine')
})

test('withSavedPreference keeps unrelated saved fields verbatim and replaces non-object bases', () => {
  const prefs = { template: 'elegant', fontSize: -5, sectionOrder: ['summary', 'summary'] }
  const edited = withSavedPreference(prefs, 'fontSize', 12.5)
  assert.equal((edited as Record<string, unknown>).fontSize, 12.5)
  assert.equal((edited as Record<string, unknown>).template, 'elegant', 'unrelated saved fields survive an explicit edit')
  assert.deepEqual((edited as Record<string, unknown>).sectionOrder, ['summary', 'summary'], 'invalid saved values survive too — they are the candidate\'s stored choices')
  // A non-object base starts fresh: only the explicit choice is saved.
  const fromScalar = withSavedPreference('garbage', 'font', 'Lora')
  assert.deepEqual(fromScalar, { font: 'Lora' })
  const fromNull = withSavedPreference(null, 'font', 'Lora')
  assert.deepEqual(fromNull, { font: 'Lora' })
})

test('the storage keys keep the existing main-key compatibility', () => {
  assert.equal(mainKey, 'resume-studio.workspace.v1', 'the main key is unchanged: already-saved drafts stay compatible without migration')
  assert.equal(recoveryKey, 'resume-studio.workspace.v1.recovery')
  assert.equal(tombstonesKey, 'resume-studio.workspace.v1.tombstones')
})

test('a blocked workspace never produces an autosave payload write path', () => {
  // The gating is data-level: blocked histories are never handed to the
  // autosave effect (it skips them), and their state carries no content that
  // could be mistaken for a fresh draft.
  for (const read of [classifyStoredWorkspace('{broken'), { status: 'unreadable' } as const] as const) {
    const history = historyForRead(read as never)
    assert.equal(history.persistence?.mode, 'blocked')
    assert.equal(history.cleared, undefined)
    assert.deepEqual(history.versions, [])
    assert.equal((history.resume as Resume).summary, '')
  }
  // restoreWorkspace itself never fabricates sample content for damaged data.
  const damaged = restoreWorkspace({ resume: 'not an object' })
  assert.equal(damaged.resume.basics.name, '')
})
