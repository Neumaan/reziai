# RS-009 E5 — Shared document/render parity evidence

Durable technical evidence for editor checkpoint E5 on branch
`glm/rs009-e5-render-parity` (review-gated PR against `v1-development-handoff`).
E5 implements the execution plan recorded in the E1 closure issue
(#266, comment 8302821193) under the product owner's authorization. The
accepted baseline at the start was the merged E1 commit `686ecc0`; the
merged ATS track (PR #261) was incorporated mid-checkpoint by a true merge
(commit `d6042f7`), keeping the branch current with the latest accepted
integration baseline.

## 1. Scope and hard exclusions (held)

Implemented: the shared document/render package, the #264 renderer
hardening, the PDF/DOCX parity corpus and discriminating mutation controls.
NOT implemented (deferred behind their gates, unchanged): production
backend generation or delivery, entitlement wiring, RS-008 cloud
persistence, E2 runtime publication, RS-017 authoritative export
validation and delivery. The boundary tests now ENFORCE the production
exclusion: `apps/web/src` and `apps/marketing` may not import
`@resume-studio/document-render` at all.

## 2. The shared package (`packages/document-render`)

One render core, one content contract, one record authority:

- `content.ts` — the render content contract (narrower than the stored
  draft: storage-only identifiers, opaque `metadata` and `evidence`
  annotations are never read), the shared content interpretation
  (`sectionLabels`, `hasContent`, `hasEntryContent`, `contactItems`,
  `safeLink`), and `snapshotResumeContent` — a single-pass, single-read,
  fail-closed content boundary with technical capture bounds (500
  entries/section, 200 bullets/entry, 500 skills) and a faithful-string
  predicate (below).
- `pipeline.ts` + `pdf-document.ts` — the E1 adaptive-fit pipeline and PDF
  document component, moved unchanged (git mv) from the prototype.
- `validate.ts` — `validateRenderInputs`: the pure fail-closed
  validate-and-snapshot record authority (snapshot → schema →
  policy-version equality → policy-relative assert → deep-freeze). A
  record stamped with a policy version that did not validate it is
  rejected as misrepresented evidence.
- `render.ts` / `docx.ts` — `renderPdf(FromInputs)` and
  `renderDocx(FromInputs)`: both entries validate and capture before any
  generation work, generate only from the revalidated frozen record and
  the content snapshot, and return the exact evidence record of the
  emitted bytes. `renderPdf` delegates to `renderPdfFromInputs` through
  the config record boundary (one content-snapshot site, one record
  revalidation); `renderDocx` mirrors it. The Word geometry and typography
  come only from the contract's `rendererUnitConversions`.

The prototype consumes the package (pdf.tsx delegates byte generation;
exports.ts is a Blob adapter; document.ts re-exports the content contract)
and no longer depends on the `docx` engine directly. The boundary suite
enforces: prototype imports limited to the allowlisted submodules
(content, docx, pdf, pipeline), by workspace specifier only; one engine
(no local pipeline/PDF component copies in the prototype); the production
surface excluded.

## 3. #264 resolution — snapshot before validation

The gap: `renderDocx` and `renderInputsFor` validated the caller's object
and then re-read it to build the record or the bytes — a stateful getter,
Proxy trap or concurrent mutator could serve one value to the validator
and another to the recorder/generator. The resolution is mechanical, not
nominal: a bounded single-read snapshot primitive in the config contract
(`snapshotForValidation`: plain objects/arrays/primitives only; functions,
symbols, class instances and hostile `__proto__` keys rejected or
neutralized; node/depth/width bounds; throwing getters propagate), applied
BEFORE validation at every boundary that accepts outside objects:

- `renderInputsFor` (config) snapshots the settings, then asserts and
  schema-parses the snapshot — every value the record carries was
  validated.
- `validateRenderInputs` (package) snapshots the whole record value before
  parsing; the renderers revalidate passed records through it.
- `snapshotResumeContent` validates and captures each contract field in
  the SAME read (no second iteration anywhere); opaque draft metadata is
  never read.
- The renderers generate only from the frozen record and the content
  snapshot, so bytes and evidence share one immutable object.

TypeScript branding remains what it always was — a compile-time aid — and
every boundary revalidates at runtime.

## 4. Actual parity verification (generated artifacts, both formats)

The parity corpus inspects REAL bytes: PDF through pdf.js text extraction,
annotations, page views and document metadata; DOCX through the Open XML
container (document.xml, styles.xml, document.xml.rels). The 17-combo
matrix covers the full paper×template×font catalog, every typography
control boundary, near-boundary LETTER geometry (304pt margins),
reversed and custom section orders, plus adaptive-fit and
injected-validated-policy scenarios.

Established guarantees (same content + same record ⇒ both formats):
- Candidate-approved content preservation: every non-empty field, entry
  and bullet reaches BOTH formats (XML-escaped where required); strings
  neither format can encode faithfully are rejected once at the boundary
  (see §5 M3) so the formats never accept-then-mangle differently.
- Section order and completeness: each content-bearing section exactly
  once, in the recorded order, in both formats' reading orders.
- Page dimensions and margins: PDF points and DOCX twips both derive from
  the contract's registered dimensions and conversions; the formats agree
  on page width to within twip rounding; text starts inside the recorded
  margins in the PDF; usable area stays positive in both representations.
- Typography: DOCX half-points and line spacing exactly from the record
  conversions; the PDF name size reflects the recorded font size through
  the document's fixed 2.35 factor.
- Supported links: mailto/https preserved as live hyperlinks in both
  (PDF annotations; DOCX hyperlink elements + relationships).
- Document metadata: PDF Title/Author from candidate-approved content.
- Adaptive fit: the selected attempt's fitted record drives the PDF bytes
  AND the Word geometry rendered from that record (cross-format evidence).
- Invalid input rejection: both boundaries reject the same invalid
  settings/content with zero bytes generated.

NOT claimed (rendering semantics genuinely differ): pixel-identical
layout, identical line breaking or glyph metrics across formats, and DOCX
adaptive fitting (the Word export renders the caller's record as-is;
one-page fitting is a PDF preview/export concern).

## 5. Adversarial self-audit (independent subagent, executed probes)

Three material findings, each reproduced then fixed:

- M1 — the content boundary validated `skills` in one pass and copied them
  in a second; an iterator-swapping array served pristine strings to the
  validator and injected objects to the copy, reaching both renderers
  unvalidated. Fix: single-pass validate-and-capture everywhere;
  regression with an element-read-trap array.
- M2 — capture loops re-read array length per iteration and object width
  was unbounded; drifting-length traps bypassed the bounds (executed OOM
  reproductions). Fix: lengths read once and loops iterate against the
  captured value; `Object.keys` width bounded by the same technical
  limit; regressions for drifting lengths (settings, entries, bullets)
  and hostile wide objects.
- M3 — boundary-accepted hostile strings were mangled DIFFERENTLY per
  format (C0 controls dropped by the Word writer, run-split by the PDF
  writer; lone surrogates became U+FFFD in Word, vanished in the PDF) —
  the preview and the export disagreed on accepted content. Fix: strings
  containing characters no supported format can encode faithfully are
  rejected once at the shared content boundary (tab/newline/CR stay
  native); regressions in the content suite and the cross-format
  rejection parity test.

Executed attacks the implementation survived: full settings TOCTOU trap
matrices (each property read exactly once, verified by trap counters),
throwing getters, `__proto__` payloads, symbol-keyed getters, snapshot
aliasing; bytes/evidence disagreement attempts against both renderers
(emitted geometry and PDF text origin/size always match the frozen
record); policy impostors (enforcement is truthful relative to the
consumed policy; version drift fails closed); and an independent
re-execution of all eight E5 mutation controls plus the re-anchored E1
controls in a replica, confirming each fails at its intended assertion.
Non-material hardening from the audit was also applied: relative-path
imports into workspace packages are now rejected by the boundary suite
for the prototype and the production surface.

## 6. Mutation controls (29/29 at the final head)

- `scripts/e5-mutation-controls.mjs` — 8/8, each a one-invariant mutation
  failing its designated package/config test at the intended assertion
  (TAP ERR_ASSERTION matching; no compile errors, no title matches, no
  wrong-reason passes): config snapshot removal, Word generation from the
  caller's record reference, content-validation removal, invalid-input
  normalization, hardcoded PDF section order, second Word geometry
  source, PDF generation from the caller's content reference, and record
  revalidation removal.
- `scripts/e1-mutation-controls.mjs` — 21/21 with the real Chromium
  binary. Controls 5/14/18 are re-anchored to the moved pipeline
  (designated tests in the package suite) and control 6 to the renderPdf
  delegation; the P1-2 browser scenario now ends its preview wait in an
  explicit assertion, so the raw-saved-settings mutation fails at the
  intended assertion instead of a timeout. The document-render suite
  joined the harness baseline. Same 21 invariants, no weakening.

## 7. Verification at the final head (E5 + merged ATS baseline)

- Frozen install (`pnpm install --frozen-lockfile`) — clean, including
  the merged lockfile carrying both new packages.
- `pnpm check`: typecheck 11/11 turbo tasks, test 17/17 turbo tasks
  (config 76, document-render 61, prototype 84 including 19 real-Chromium
  scenarios, ats-engine, and all commercial/api/db/marketing suites),
  build 4/4.
- `pnpm verify:browser` (real Chromium): 38 PASS / 0 FAIL including
  `prototype-studio` desktop and mobile with `axe_violations=0,
  console_errors=0` and the commercial policy and checkout-status
  scenarios — browser-level parallel-track compatibility on the merged
  tree. The pre-existing commercial checkout-liveness timing flake
  (documented in the E1 closure record #266) was not observed in this
  checkpoint's browser runs; its assertions are unchanged and no failed
  run is represented as passing.
- `pnpm audit --prod` — no known vulnerabilities.
- PostgreSQL: no PostgreSQL 16 in the verification sandbox; the hosted
  exact-head CI runs the PG16 fixture suite. E5 touches no database code
  or migration.

## 8. Remaining limitations and gates

- Policies remain trusted-caller input at the renderer boundaries (the
  contract documents unvalidated-policy consumption as a programming
  error); runtime publication of policies is E2.
- String SIZE bounding (multi-megabyte fields) is deferred to the
  persistence/server gates; the capture bounds cover structure, and
  strings are immutable references.
- #263 (durable non-resurrection before production cloud persistence) and
  #265 (recovery/quarantine reporting) remain open under their owning
  checkpoints; E5 did not expand into persistence.
- E5's server-validation contract (`validateRenderInputs` +
  `renderDocxFromInputs`/`renderPdfFromInputs`) is fixture-driven (RS-003);
  production server-side generation and delivery remain RS-017 behind its
  own gates.
