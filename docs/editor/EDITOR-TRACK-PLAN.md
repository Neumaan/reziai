# Editor-track execution plan (Resume Studio V1.0 · RS-009 parallel track)

This file is the durable execution and recovery record for the product-owner-authorized
parallel resume-editor development track. It exists so any later session can resume the
editor track from the feature branch without a new implementation prompt. It does not
modify or supersede `AGENT-HANDOFF.md`, `PROGRESS.md` or the shared tracking documents,
which are updated only through the established post-merge closure pull requests.

## 1. Authorization and boundaries

- The product owner explicitly authorized a bounded parallel editor track alongside the
  commercial backend track. The authorization permits independent editor work; it does
  **not** waive specification approval, checkpoint acceptance, independent review
  (GPT-6.2 Solution through T3 Code), exact-head CI or the product-owner merge gate.
- The commercial track currently owns PR #259 (checkpoint 12.3.1, branch
  `glm/rs005-12-3-1-checkout-status`, issue #255). The editor track must not interrupt,
  review, merge or modify that work, and must not branch from it.
- Shared-file policy for the editor track while PR #259 is open: no edits to
  `AGENT-HANDOFF.md`, `PROGRESS.md`, `docs/v1.0/CONFIGURATION-COVERAGE.md`,
  `docs/v1.0/IMPLEMENTATION-TICKETS.md`, `packages/config/src/{capabilities,commerce-route,draft,routes,runtime}.ts`,
  `packages/api-contract/**`, `apps/api/**`, `apps/web/{src,tests,worker.ts}`,
  `packages/db/**` (especially migrations and `meta/_journal.json` — the commercial track
  owns migration `0019` and the approved 12.3 sequence reserves `0020`),
  `scripts/{mutation-controls,verify-browser}.mjs` or CI workflows.
- Editor-track evidence for the shared coverage row and ticket records is added through a
  separate closure pull request after merge, following the repository's established
  pattern (e.g. #246, #248, #250, #252).

## 2. Accepted baseline

- Baseline branch: `v1-development-handoff`.
- Exact accepted baseline for editor-track work:
  `71fbb54af4f32e4bfc01e715db668c45347b96774768e0a6399bb7b1128b9105`
  (PR #258 merge head) with hosted verification CI run
  [53104798107](https://github.com/Neumaan/reziai/actions/runs/53104798107)
  (`verify` → success, completed 2027-01-01T07:14:17Z). Superseded by the reviewer-confirmed
  integration baseline
  `a3312ccd9c5881b6e57de03ae26bc6ae324069aa3d72a338fd6d6a02e15b72b0`
  (merged PR #259), incorporated into the editor branch by a true merge for
  the second remediation round.
- Editor feature branches must start from the latest accepted baseline with successful
  hosted verification, never from an unmerged commercial-track PR head.

## 3. Editor dependency matrix

Classification: **A** = independently implementable now · **B** = implementable against an
existing approved, stable contract · **C** = blocked by unfinished specification,
commercial dependency, shared migration/contract ownership, or a product-owner decision.

| # | Editor checkpoint | Classification | Blocking facts |
| --- | --- | --- | --- |
| E1 | Typed editor policy contract (`packages/config/src/editor-policy.ts`): template/font/paper catalogs, typography/margins/spacing bounds and defaults, one-page fit policy, section registry, deterministic restore recovery, renderer-safe effective settings and versioned render inputs; prototype migration to consume it | **A** | Approved by RS-009 + RS-003 + the RS-009 coverage row and the configuration-coverage audit finding ("move applicable policies to the typed contract"). No DB, migration, auth, entitlement or commercial-track file required. RS-003 permits code-registered technical defaults and fixture-driven consumption before runtime publication. |
| E2 | Runtime publication wiring for the editor policy (new `editor` settings section in `draft.ts`, capability registration, reader projection, operator governance, DB reader) | **C** | Conflicts with the commercial track's in-flight changes to `draft.ts`, `capabilities.ts`, `runtime.ts` and `routes.ts` (all modified by PR #259). Requires the commercial track to merge first, then coordinated shared-file changes and independent review of the publication extension. |
| E4 | RS-008 revision persistence (account-owned revisions, migration-backed storage, conflict semantics; the prototype's local autosave is the behavioral baseline only) | **C** | Requires new forward migrations. The commercial track owns `0019` in flight and the approved 12.3.2 checkpoint reserves `0020`; allocating competing migration numbers is forbidden without explicit product-owner coordination. Contract/schema design that needs no migration can proceed as a specification-faithful draft on an editor branch. |
| E3 | Production workspace editor shell (responsive shared pane per `design.md#editor-layout-and-interaction`, production routes, accessibility) | **C** | Requires E2 (runtime policy publication), E4 (RS-008 draft persistence for production drafts) and the applicable commercial access/entitlement prerequisites. Building it before E2/E4 would either duplicate the prototype or hardcode an unauthorized policy source. |
| E5 | Shared document/render package for server-validated PDF/DOCX delivery parity | **B** (independently after accepted E1) | E1's versioned `RenderInputs` and `EffectiveRenderSettings` are the approved shared input contract. E5 may proceed independently once E1 is accepted, using injected validated policies and fixtures (RS-003 fixture-driven consumption); it does not gate on E2 or E4. It does **not** authorize production backend generation, export delivery, publication or entitlement bypass — server-side rendering and validation remain RS-017 territory behind its own gates. |
| E6 | Checker-to-editor import handoff (RS-010), confirmed facts (RS-011), job tailoring (RS-012), in-editor AI assistant (RS-015) | **C** | Depend on RS-005 pass/entitlement enforcement, the RS-013 AI gateway, and E3/E4. The prototype's assistant/matching behavior is preserved as the migration baseline only. |

Prototype policies intentionally deferred to their owning checkpoints: assistant prompt
text, AI timeouts/caches and the assistant endpoint environment read (RS-013/RS-015),
history limits `maxUndo`/`maxVersions` (RS-008 sync/cache bounds policy).

## 4. Checkpoint sequence and status

Dependency-corrected order (E3 requires the RS-008 persistence of E4, so E4
precedes E3; E5 may proceed independently after accepted E1 and is not gated
on E2/E4):

| Order | Checkpoint | Status |
| --- | --- | --- |
| 1 | **E1 · Typed editor policy contract + prototype migration** | Merged into `v1-development-handoff` as `686ecc0` (squash of PR #260 at approved head `fae54afc`); closure record #266; non-blocking observations tracked in #263/#264/#265. |
| 2 | E2 publication wiring | Blocked until the commercial track's shared publication files merge; then a coordinated, independently reviewed checkpoint. |
| 3 | E4 RS-008 revision persistence | After (or alongside) E2, subject to migration-number coordination with the commercial track through the product owner and the RS-008 specification gates; design-only work may proceed earlier. |
| 4 | E3 production editor shell | Requires E2, E4 and the applicable commercial access prerequisites. |
| 5 | **E5 render parity package** | Implemented on `glm/rs009-e5-render-parity` (review-gated PR): the shared document/render package behind the versioned render-input contract, the #264 snapshot-before-validation hardening, the actual PDF/DOCX parity corpus and 29/29 mutation controls; evidence in `docs/editor/E5-RENDER-PARITY.md`. #264 is resolved; #263/#265 remain with their owning checkpoints. |
| 6 | E6 dependent editor features | After their owning specifications' prerequisites land. |

Each editor checkpoint: verify acceptance criteria and dependency boundaries → implement →
targeted tests + adversarial self-review → commit and push → full hosted verification →
focused review-gated PR → stop at independent review and the merge gate.

## 5. E1 evidence record

- Requirement-to-evidence matrix and executed results are recorded in the E1 pull request
  description and mirrored in the pull request's review thread. Original checkpoint evidence:
  config suite 58/58, prototype suite 12/12 (8 pre-existing + 4 contract-consumption
  tests), workspace typecheck 9/9, test 14/14 tasks, build 4/4, boundaries/
  dependency-overrides 4/4, full browser harness (`prototype-studio` desktop and
  mobile, `axe_violations=0`, `console_errors=0`), `pnpm audit --prod` clean.
- Not executed locally (no PostgreSQL 16 in the sandbox): the hosted PG16 suite runs in
  the PR's exact-head CI. E1 touches no database code or migration; the baseline PG
  evidence remains valid for unchanged files.
- Independent-review remediation (GPT-6.2 Solution review of `fe950b7`, verdict BLOCK,
  resolved on the same branch): destructive draft restoration corrected by separating
  document-content validation from layout-metadata validation (saved preferences,
  named snapshots and null/missing/malformed metadata preserved verbatim; effective
  settings resolved per rendering attempt); generated-PDF/render-record disagreement
  corrected by resolving and validating effective settings before rendering and
  recording the exact fitted inputs of the selected bytes; policy schema hardened
  (positive finite typography, complete unique section orders, cross-field paper/
  margin geometry for every registered paper size, `maxFitScaleRungs` = 32 fit-work
  bound, consumed-policy validation at the trusted boundary); competing new-draft
  defaults removed (`newDraftDefaults.sectionOrder` reaches ordinary new-draft
  creation). Remediation evidence: pre-fix reproductions of every finding (node and
  real Chromium), 46 deterministic prototype tests + 65 config tests + real-Chromium
  normal-entry regressions in the default hosted path, prototype-scoped boundary
  verification, and 10/10 discriminating mutation controls
  (`scripts/e1-mutation-controls.mjs`). The prior known limitation (silent restore-time
  adjustments) is narrowed to: adjustments are recorded and recoverable, never
  destructive; surfacing them in the UI remains future RS-008/RS-009 work.
- Known limitations: restore-time render-settings adjustments are reconciled silently
  in the UI (deterministic, content-preserving, recorded as recoverable findings);
  surfacing them in the editor is future RS-008/RS-009 work. Editor publication through
  the operator settings path (coverage-row acceptance) is E2.
- Second independent-review remediation (GPT-6.2 Solution review of `ed6316f`,
  verdict BLOCK with three P1 and three P2 findings, resolved on the same branch
  after incorporating baseline `a3312cc` / merged PR #259): non-destructive
  storage lifecycle (five-way read classification, field-by-field content
  recovery that never fabricates sample content, a safe-recovery slot
  preserving the exact original bytes before any automatic write, blocked
  persistence with explicit retry/replacement/deletion); authoritative
  deletion fencing for browser storage (tombstone fence written before the
  content-free marker, generation + content-identifier matching at read and
  write time, Web Locks serialization when available, fail-closed deletion,
  fresh generations for every post-deletion workspace); explicit adaptive-fit
  resource ownership (rejected attempts released exactly once, the selected
  attempt owned by its consumer, generator-owned failure cleanup, measured
  zero cumulative PDF.js worker growth in real Chromium); one authoritative
  renderer-safe geometry and numeric contract (shared pt/twips conversions,
  positive usable area in points AND twips, positive safe-integer 32-bit
  measures, policy/schema/assert/generator enforcement, byte-verified Word
  XML with no Infinity/NaN and no zero usable width); runtime-immutable
  validated objects with execution-time fit bounds (deep-frozen
  policies/settings/records, the ladder capped at the execution boundary,
  validation before every renderer invocation, evidence and bytes sharing one
  frozen snapshot); verbatim saved preferences and isolated history
  (missing/null/scalar/array metadata preserved exactly, deep-copied
  undo/redo/version/restore boundaries, no-op design actions persisting
  nothing). Remediation evidence: pre-fix reproductions of all six findings
  (node + real Chromium + DOCX byte probes), 91 prototype node tests + 24
  config tests + 19 real-Chromium normal-entry scenarios in the default
  hosted path, 21/21 discriminating mutation controls with TAP
  assertion-diagnostic matching in isolated installed worktrees, a mandatory
  adversarial self-review whose three material findings (retry-path quarantine
  asymmetry, evidence/bytes disagreement under a mutating impostor, harness
  cleanup-gate false negative) are fixed and regression-covered, and the full
  local verification battery — all recorded in
  `docs/editor/E1-SECOND-REMEDIATION.md`.
- E5 · Shared document/render parity (product-owner authorized; review-gated
  PR on `glm/rs009-e5-render-parity`): the render core (adaptive-fit pipeline,
  PDF document component, Word generator) moved into
  `packages/document-render` behind E1's versioned `RenderInputs` and
  `EffectiveRenderSettings` contracts, with a pure fail-closed
  validate-and-snapshot record authority (`validateRenderInputs`), a
  single-pass content boundary that never reads opaque draft metadata, and
  prototype consumption through allowlisted submodules (one engine, no
  duplicated policy interpretation; the production surface is excluded and
  boundary-enforced). #264 resolved by snapshot-before-validation at every
  renderer boundary (`snapshotForValidation` in the config contract plus
  single-read content capture), closing the stateful-getter/Proxy/mutator
  time-of-check gap; an adversarial self-audit's three material findings
  (content double-read injection, unbounded capture via drifting length
  traps, per-format mangling of unencodable strings) are reproduced, fixed
  and regression-covered. Parity is verified on generated artifacts (pdf.js
  reads and Open XML inspection) across paper/template/font catalogs,
  typography boundaries, near-boundary geometry, section orders, adaptive
  fit and injected validated policies; the established and the explicitly
  not-claimed guarantees are recorded in `docs/editor/E5-RENDER-PARITY.md`.
  Mutation controls: 8/8 E5 (`scripts/e5-mutation-controls.mjs`) plus the 21
  E1 controls re-anchored to the moved files (21/21 with the real Chromium
  binary). The merged ATS baseline (PR #261) is incorporated by a true merge
  and the combined tree passes the full local battery (frozen install,
  typecheck 11/11, tests 17/17 tasks, builds 4/4, browser harness 38/38,
  production audit clean). E5 stops at the independent review and the
  product-owner merge gate; #263 and #265 remain open under their owning
  checkpoints.

## 6. Recovery protocol

1. `git fetch origin` and confirm the accepted baseline in section 2 (or its verified
   successor after a merge) still matches `v1-development-handoff`.
2. Inspect `origin/glm/rs009-*` editor branches and existing PRs before writing anything;
   never reimplement completed work.
3. Resume the first checkpoint whose status is not merged, following section 4's order
   and the section 1 boundaries.
4. Keep this file updated on the editor feature branch as checkpoints progress.
