# RS-009 E1 — Second independent-review remediation evidence

Durable technical evidence for the second remediation round on PR #260
(`glm/rs009-editor-policy-contract`), resolving the BLOCK verdict of the
independent GPT-6.2 Solution review at blocked head
`ed6316fec817b771b5edaff2b145784c988f0911a833c51de8bee37c5e87ac4b`.
The accepted integration baseline
`a3312ccd9c5881b6e57de03ae26bc6ae324069aa3d72a338fd6d6a02e15b72b0`
(merged PR #259) was incorporated by a true merge before any code change.
The first round's accepted fixes (destructive-restoration and
render-record corrections) are preserved and extended, not reverted.

## 1. Pre-fix reproduction (all six findings, at the blocked head)

Every finding was independently reproduced at `ed6316f` before any change.
The reproductions asserted the required contracts against the blocked
implementation and failed as clean assertion failures (node) or as observed
misbehavior (real Chromium). 21 node-level reproduction assertions failed
across the six findings; four real-Chromium scenarios reproduced; DOCX
byte-level probes captured the degenerate outputs.

| # | Finding | Reproduction at the blocked head |
| --- | --- | --- |
| P1-1a | One malformed summary replaced the entire draft with the sample and autosaved it | `restoreWorkspace({resume: {...valid, summary: 42}})` returned the sample (`basics.name = "Alex Morgan"`), discarding all valid sections and the named version |
| P1-1b | A transient storage read failure let mount autosave overwrite an intact draft and its named version | Real Chromium with a one-shot `getItem` override: stored draft `"Dana Kim"` + `versions=1` replaced by the sample (`"Alex Morgan"`, `versions=0`) |
| P1-2 | A stale pre-deletion autosave resurrected the deleted draft and named version | Two real editor tabs; tab B's pending write captured, tab A deleted through the UI, tab B's write replayed — reopen showed the deleted draft (`"Dana Kim — Edited In Tab B"`, `Offer draft` version present) |
| P1-3 | Exhausted fit ladder left the rejected PDF.js workers alive | Real Chromium with Worker instrumentation: after an exhausted 6-rung ladder and release of the selected result, `live=6` (5 rejected workers + 1 selected); after a second render `live=11` — cumulative growth |
| P2-1 | Renderer-unsafe geometry/numerics passed validation and produced degenerate output | Policy schema accepted a LETTER-only catalog with `margins.max=305.99` (pt usable 0.02 > 0); `renderInputsSchema` accepted `margins: 460` standalone; `renderSettingsSchema` accepted `fontSize: Number.MAX_VALUE`; real `renderDocx` emitted `<w:pgMar w:left="6120">` on `<w:pgSz w:w="12240">` (zero usable width), `w:line="Infinity"` for spacing `1e308`, and threw `Invalid value 'Infinity'` for `fontSize: Number.MAX_VALUE` |
| P2-2 | Mutable validated objects and unbounded execution | Typed mutation of a resolved `sectionOrder` produced duplicate DOCX headings (3× SUMMARY) with SKILLS omitted; the pipeline ran the generator before rejecting the record (generation count 1 with the record throwing afterwards); a mutated 40-rung ladder ran 40 attempts |
| P2-3 | Saved preferences mutated by the lifecycle; aliasing across history | `restoreWorkspace` mapped scalar/array metadata (`42`, `"prefs"`, `[]`) and missing metadata to `null` which autosave then persisted; Alt+Up on the first section persisted the recovered order (`["summary","summary"]` → full registry order) with no movement; a permitted in-place callback pushed `'Injected skill'` into the named snapshot and the undo entry |

## 2. Root causes and finding-by-finding closure

### P1-1 — Non-destructive recovery and storage initialization
Root cause: one binary content predicate (`isResumeContent`) gated the whole
draft, and every read failure was caught into a sample workspace that the
mount autosave then persisted over the stored data. Closure
(`history.ts`): five explicitly distinguished read outcomes
(`absent`/`cleared`/`restored`/`unrecoverable`/`unreadable`); field-by-field
recovery (a malformed field resets to empty and is reported as a loss;
unrelated valid sections always survive; sample content is never fabricated
— the sample initializes only for confirmed absence or the explicit
"Start a new resume" action); the exact original raw bytes of lossy or
unrecoverable records are preserved in a safe-recovery slot
(`resume-studio.workspace.v1.recovery`) BEFORE any automatic persistence may
rewrite the main key, and stay there until an explicit replacement or
deletion; persistence is blocked (`unreadable`/`unrecoverable`) until a
successful read or an explicit decision; a blocked workspace never
autosaves (verified byte-identical storage through boot and retry); a
quarantine-write failure blocks at mount AND on retry.

### P1-2 — Deletion resurrection and stale autosave
Root cause: the autosave compared generations only, and the deletion
marker could be overwritten by any writer whose read predated the
deletion; localStorage provides atomic single-key writes but NO multi-key
transactions or cross-tab critical sections. Closure (`history.ts`):
generation fencing — a deletion first records the deleted workspace
lineage AND content identifier in a separate tombstone key that automatic
persistence never overwrites (fence first, content-free marker second,
recovery slot cleared; deletion fails closed when the fence cannot be
written); the automatic-save critical section refuses to write and adopts
the cleared state for any dead-lineage workspace; the read path never
restores fenced bytes and replaces them with the marker as authorized
cleanup; Web Locks serialize the save/delete critical sections across
participating tabs when available (the fence alone covers suspended,
non-participating and event-less writers — verified with live
mid-critical-section debugger suspensions in the adversarial review).
Every workspace initialized after a deletion carries a fresh generation;
legacy generationless drafts are fenced by content identifier so restored
or re-imported documents are never mistaken for deleted content.

### P1-3 — Adaptive-fit resource ownership
Root cause: the pipeline discarded rejected attempts without releasing
their PDF.js documents/workers, and the generator did not own its partial
failures. Closure (`render-pipeline.ts`, `pdf.tsx`): every attempt owns
its resources until it is SELECTED (ownership transfers unreleased to the
consumer) or REJECTED (the injected `dispose` runs exactly once,
immediately); the generator destroys its own loading task exactly once on
failure or supersede; validated settings are produced before the generator
runs and the generator consumes the record's frozen snapshot. Measured in
real Chromium: exhausted ladder → `created +6, terminated +6, live=1`;
mid-ladder supersede churn → `live=1, doubleTerminates=0`; repeated
renders → no cumulative growth; the selected document stays functional
(text extraction works) until its consumer releases it.

### P2-1 — Renderer-safe geometry and numeric bounds
Root cause: validation used unconverted point arithmetic while the Word
generator converts to twips with rounding, and the numeric envelope
allowed any finite positive value. Closure
(`editor-policy.ts`, `exports.ts`): one authoritative conversion table
(`rendererUnitConversions`) shared by validation and generation; a
converted measure must be a finite, positive, safely-representable 32-bit
integer (`isSafeRendererMeasure` — `Number.MAX_VALUE` → Infinity and
zero-rounding values are rejected); the usable area must be strictly
positive in BOTH representations (PDF points and rounded twips) —
`305.99pt` on LETTER and `297.639pt` on A4 (exactly zero usable twips)
are rejected at the policy boundary, the settings schema (standalone
evidence), the runtime assert and the generator boundary; policy bounds,
defaults and fit floors are themselves conversion-checked; `renderDocx`
validates at entry and emits only contract-converted integer measures
(byte-verified: no Infinity/NaN, positive usable twips at the accepted
boundary `305.97pt` → 2 twips usable).

### P2-2 — Immutable effective settings and runtime fit bounds
Root cause: nominal branding was the only "immutability", and the fit
bound existed only in the policy schema. Closure: `deepFreeze` at every
production boundary (parsed policy ladder/catalogs, resolved and fitted
settings, versioned render-input records) — ordinary typed mutation
throws; the pipeline slices the ladder to `maxFitScaleRungs` AT EXECUTION
(a mutated 40-rung impostor runs exactly 32 attempts); every renderer
(Word generator, PDF pipeline, evidence boundary) revalidates its input
BEFORE generation (an invalid impostor is rejected with zero generator
invocations); and the recorded evidence is the exact frozen snapshot the
generator consumed, so a mutating impostor cannot make bytes disagree
with the record.

### P2-3 — Verbatim saved preferences and historical isolation
Root cause: restoration normalized metadata through a narrowing helper,
reorder handlers wrote recovered values on no-ops, and snapshot
boundaries were shallow copies. Closure: `Resume.metadata` is opaque and
preserved verbatim (missing stays missing, null stays null, scalar and
array values survive reopen and autosave exactly); `applyEdit`
deep-copies the pre-edit draft BEFORE the change callback runs and
deep-copies the result before it becomes live (an in-place callback can
never reach any undo entry, redo entry, named version or restored
snapshot); `applyUndo`/`applyRedo`/`applySaveVersion`/`restoreVersion`
deep-copy at every boundary; boundary/out-of-range moves and
re-selections of in-effect values write nothing.

## 3. Storage and deletion invariants (with their evidence)

1. A failed or uncertain read is never confirmed absence; blocked
   workspaces write nothing (node storage suite + Chromium boot/retry with
   injected failures; storage byte-identical).
2. Recoverable content survives field-level damage without sample
   fabrication; the original bytes stay quarantined until an explicit
   decision (Chromium: quarantine holds the exact original bytes through
   reopen, replacement and until deletion).
3. An autosave originating from a pre-deletion workspace cannot resurrect
   deleted candidate content — read-time fencing makes the bytes
   unrestorable even when a stale write lands after the deletion (the
   reviewed interleaving, reproduced and closed in real Chromium with two
   live tabs; write-time fencing closes the delete-before-save, suspended
   tab and missing-event paths; consecutive deletion generations fence all
   prior lineages).
4. Automatic persistence never destructively commits before successful
   initialization or an explicit recovery decision (the quarantine write
   precedes any autosave; blocked states never write — including on
   retry).

Documented limitation (single-key atomicity): localStorage has no
multi-key transactions; under a lost interleaving a stale writer's bytes
may transiently land in the main key, but they carry a dead lineage and
can never be restored or reasserted — the reopened workspace replaces
them with the deletion marker. The fence memory is bounded at 25 records
(`maxDeletionRecords`): deletions older than the bound are no longer
fenced (documented local-memory bound).

## 4. Mutation controls (21/21)

`scripts/e1-mutation-controls.mjs` — ten original control objectives
(first review) plus eleven second-remediation controls. Every control:
applies exactly one invariant mutation in an isolated, dependency-installed
git worktree; runs its designated behavioral test; and passes only when
the designated test fails at the INTENDED assertion (TAP-diagnostic
matching: `ERR_ASSERTION` + the distinctive assertion message, never test
titles, never module/compile errors). The three first-round harness
defects the reviewer identified are repaired: control 4 matches the
assertion message of the explicit-choices test (no title text); control 6
mutates only the generation input with the fit loop, disposal and
supersede logic intact; control 7 removes the section-order validation
invariant at all three enforcement sites so the designated assertion (not
a downstream schema throw) fails. Per-control restoration and the final
worktree-cleanup gate are verified (exit 0).

## 5. Adversarial self-review

A separate reviewer subagent attacked the implementation with executed
probes (storage failure orderings, quota-exhausted stores, live
mid-critical-section tab suspensions, legacy generationless replays,
getter time-bomb impostors, boundary-exact DOCX byte inspection, harness
lying attempts). The deletion fencing, storage-atomicity assumptions,
worker ownership, geometry/numeric boundaries and the 21 controls
survived. Three material findings were found, reproduced, and fixed in
`889e35c`: the retry-path quarantine asymmetry (a lossy workspace could
be destructively unblocked when the recovery slot stayed unwritable), the
evidence/bytes disagreement under a mutating impostor (the generator now
consumes the record's frozen snapshot), and the harness cleanup gate's
trailing-slash false negative. Non-blocking observations closed alongside:
literal `"null"` bytes are present-but-unrecoverable (not absence),
zero-rounding measures are rejected, and the PDF supersede path destroys
its loading task exactly once.

## 6. Verification at the final head

- Frozen install (`pnpm install --frozen-lockfile`) — clean.
- Workspace typecheck 9/9, workspace tests 14/14 turbo tasks
  (prototype: 91 node tests + 19 real-Chromium scenarios with strict
  console/exception assertions; config: 24; boundaries + dependency
  overrides; all commercial/api/db/marketing suites), workspace builds
  4/4.
- Full browser harness (`pnpm verify:browser`): 38 PASS / 0 FAIL,
  including `prototype-studio` desktop and mobile with
  `axe_violations=0, console_errors=0` and all commercial policy and
  checkout-status scenarios — parallel-track browser-level compatibility.
- `pnpm audit --prod` — no known vulnerabilities.
- Mutation controls: 21/21, exit 0 (with the real Chromium binary).
- PostgreSQL: no PostgreSQL 16 exists in the verification sandbox; the
  hosted exact-head CI runs the PG16 fixture suite
  (`pnpm --filter @resume-studio/db test:postgres`). E1 touches no
  database code or migration.
- Hosted CI: both exact-head runs (push + pull_request) on the final head
  are recorded in the PR.

## 7. Remaining limitations and gates

- Restore-time render-settings adjustments and recovery losses are
  reconciled silently in the UI (deterministic, content-preserving,
  quarantined); surfacing them in the editor remains future
  RS-008/RS-009 work.
- The deletion fence is a local, bounded mechanism; RS-008 cloud
  persistence and RS-017 authoritative backend export validation remain
  behind their own gates and are not implemented here.
- Editor publication through the operator settings path remains E2;
  E5 may proceed independently only after this E1 round is accepted and
  merged, using injected validated policies and fixtures.
