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
  (`verify` → success, completed 2027-01-01T07:14:17Z).
- Editor feature branches must start from the latest accepted baseline with successful
  hosted verification, never from an unmerged commercial-track PR head.

## 3. Editor dependency matrix

Classification: **A** = independently implementable now · **B** = implementable against an
existing approved, stable contract · **C** = blocked by unfinished specification,
commercial dependency, shared migration/contract ownership, or a product-owner decision.

| # | Editor checkpoint | Classification | Blocking facts |
| --- | --- | --- | --- |
| E1 | Typed editor policy contract (`packages/config/src/editor-policy.ts`): template/font/paper catalogs, typography/margins/spacing bounds and defaults, one-page fit policy, section registry, deterministic restore normalization, versioned render inputs; prototype migration to consume it | **A** | Approved by RS-009 + RS-003 + the RS-009 coverage row and the configuration-coverage audit finding ("move applicable policies to the typed contract"). No DB, migration, auth, entitlement or commercial-track file required. RS-003 permits code-registered technical defaults and fixture-driven consumption before runtime publication. |
| E2 | Runtime publication wiring for the editor policy (new `editor` settings section in `draft.ts`, capability registration, reader projection, operator governance, DB reader) | **C** | Conflicts with the commercial track's in-flight changes to `draft.ts`, `capabilities.ts`, `runtime.ts` and `routes.ts` (all modified by PR #259). Requires the commercial track to merge first, then coordinated shared-file changes and independent review of the publication extension. |
| E3 | Production workspace editor shell (responsive shared pane per `design.md#editor-layout-and-interaction`, production routes, accessibility) | **C** | Depends on RS-008 cloud revision storage for draft persistence, editor access/entitlement semantics tied to the commercial track, and the publication wiring of E2. Building it earlier would either duplicate the prototype or hardcode an unauthorized policy source. |
| E4 | RS-008 draft/revision schema and cloud sync (account-owned revisions, IndexedDB cache, conflict semantics) | **C** | Requires new forward migrations. The commercial track owns `0019` in flight and the approved 12.3.2 checkpoint reserves `0020`; allocating competing migration numbers is forbidden without explicit product-owner coordination. Contract/schema design that needs no migration can proceed as a specification-faithful draft on an editor branch. |
| E5 | Shared document/render package for server-validated PDF/DOCX delivery parity (RS-017 alignment) | **B** (after E1) | E1's versioned `RenderInputs` is the approved shared input contract. Server rendering and validation remain RS-017 territory and depend on commercial gates. |
| E6 | Checker-to-editor import handoff (RS-010), confirmed facts (RS-011), job tailoring (RS-012), in-editor AI assistant (RS-015) | **C** | Depend on RS-005 pass/entitlement enforcement, the RS-013 AI gateway, and E3/E4. The prototype's assistant/matching behavior is preserved as the migration baseline only. |

Prototype policies intentionally deferred to their owning checkpoints: assistant prompt
text, AI timeouts/caches and the assistant endpoint environment read (RS-013/RS-015),
history limits `maxUndo`/`maxVersions` (RS-008 sync/cache bounds policy).

## 4. Checkpoint sequence and status

| Order | Checkpoint | Status |
| --- | --- | --- |
| 1 | **E1 · Typed editor policy contract + prototype migration** | Implemented on `glm/rs009-editor-policy-contract`; review-gated PR against `v1-development-handoff`; stops at the mandatory independent review and product-owner merge gate. |
| 2 | E2 publication wiring | Blocked until the commercial track's shared publication files merge; then a coordinated, independently reviewed checkpoint. |
| 3 | E3 production editor shell | After E2 and the RS-008 checkpoint that owns draft persistence. |
| 4 | E4 RS-008 persistence | Migration-number coordination with the commercial track through the product owner; design-only work may proceed earlier. |
| 5 | E5 render parity package | After E2; coordinates with RS-017 qualification. |
| 6 | E6 dependent editor features | After their owning specifications' prerequisites land. |

Each editor checkpoint: verify acceptance criteria and dependency boundaries → implement →
targeted tests + adversarial self-review → commit and push → full hosted verification →
focused review-gated PR → stop at independent review and the merge gate.

## 5. E1 evidence record

- Requirement-to-evidence matrix and executed results are recorded in the E1 pull request
  description and mirrored in the pull request's review thread. Local evidence: config
  suite 58/58 (36 pre-existing + this checkpoint's editor-policy coverage), prototype
  suite 12/12 (8 pre-existing + 4 contract-consumption tests), workspace typecheck 9/9,
  test 14/14 tasks, build 4/4, boundaries/dependency-overrides 4/4, full browser harness
  (`prototype-studio` desktop and mobile, `axe_violations=0`, `console_errors=0`),
  `pnpm audit --prod` clean.
- Not executed locally (no PostgreSQL 16 in the sandbox): the hosted PG16 suite runs in
  the PR's exact-head CI. E1 touches no database code or migration; the baseline PG
  evidence remains valid for unchanged files.
- Known limitations: restore-time render-settings adjustments are reconciled silently
  (deterministic, content-preserving); surfacing them in the UI is future RS-008/RS-009
  work. Editor publication through the operator settings path (coverage-row acceptance)
  is E2.

## 6. Recovery protocol

1. `git fetch origin` and confirm the accepted baseline in section 2 (or its verified
   successor after a merge) still matches `v1-development-handoff`.
2. Inspect `origin/glm/rs009-*` editor branches and existing PRs before writing anything;
   never reimplement completed work.
3. Resume the first checkpoint whose status is not merged, following section 4's order
   and the section 1 boundaries.
4. Keep this file updated on the editor feature branch as checkpoints progress.
