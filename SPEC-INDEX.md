# Resume Studio specification index

[V1.0](V1.0.md) is the only active planning and development scope. The other 40 features remain deferred. Their release documents retain the roadmap and decision record. V1.0 excludes their specifications, implementation, infrastructure and feature flags.

Use the [commercial SaaS specification index](COMMERCIAL-SAAS-INDEX.md) for coverage across product, business setup, finance, legal and trust, support, engineering, operations and launch. Use this index to look up feature specifications and release assignments.

## Releases

| Release | Features | Status | Scope |
| --- | ---: | --- | --- |
| [V1.0](V1.0.md) | 22 | Active | First paid release |
| [V1.1](V1.1.md) | 6 | Deferred | Proposed resume and repeat-use improvements |
| [V1.2](V1.2.md) | 3 | Deferred | Proposed application workspace |
| [V1.3](V1.3.md) | 3 | Deferred | Proposed discovery and outreach |
| [V2.0](V2.0.md) | 3 | Deferred | Proposed sponsorship and authorized submission |
| [Future](FUTURE.md) | 25 | Deferred | Unassigned enhancements and research candidates |

## V1.0 specifications

All 22 specs are approved for V1.0. Use the release document for dependency order and validation follow-up, and the tickets for delivery status. [V1.0 dependency order](V1.0.md#v10-review-order) · [Implementation tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md#tickets) · [Implementation progress](docs/v1.0/IMPLEMENTATION-TICKETS.md#implementation-progress)

| Approved specification | Configuration coverage |
| --- | --- |
| [RS-001 · Production web foundation](docs/specs/v1.0/RS-001.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-001) |
| [RS-002 · Candidate identity and market eligibility](docs/specs/v1.0/RS-002.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-002) |
| [RS-003 · Runtime catalog and feature settings](docs/specs/v1.0/RS-003.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-003) |
| [RS-004 · Candidate privacy and support](docs/specs/v1.0/RS-004.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-004) |
| [RS-005 · Verified checkout and 30-day pass](docs/specs/v1.0/RS-005.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-005) |
| [RS-006 · Public site, pricing and synthetic demo](docs/specs/v1.0/RS-006.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-006) |
| [RS-007 · Free ATS checker and public scoring](docs/specs/v1.0/RS-007.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-007) |
| [RS-008 · Draft Library, cloud sync and version history](docs/specs/v1.0/RS-008.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-008) |
| [RS-009 · Structured editor, templates and preview](docs/specs/v1.0/RS-009.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-009) |
| [RS-010 · Resume import and checker-to-editor handoff](docs/specs/v1.0/RS-010.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-010) |
| [RS-011 · Confirmed career facts and claim integrity](docs/specs/v1.0/RS-011.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-011) |
| [RS-012 · Pasted-job tailoring, role copies and match score](docs/specs/v1.0/RS-012.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-012) |
| [RS-013 · Hosted AI authorization, routing and usage](docs/specs/v1.0/RS-013.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-013) |
| [RS-014 · Paid ATS assessment and actionable findings](docs/specs/v1.0/RS-014.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-014) |
| [RS-015 · AI writing actions and in-editor assistant](docs/specs/v1.0/RS-015.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-015) |
| [RS-016 · Public GitHub project analysis](docs/specs/v1.0/RS-016.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-016) |
| [RS-017 · Validated PDF and editable DOCX delivery](docs/specs/v1.0/RS-017.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-017) |
| [RS-018 · Read-only recovery and account deletion](docs/specs/v1.0/RS-018.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-018) |
| [RS-019 · Portable ZIP backup and background restore](docs/specs/v1.0/RS-019.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-019) |
| [RS-020 · Hosted disaster recovery](docs/specs/v1.0/RS-020.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-020) |
| [RS-021 · Activation, attribution and repeat use measurement](docs/specs/v1.0/RS-021.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-021) |
| [RS-022 · Release approval, economics and controlled rollout](docs/specs/v1.0/RS-022.md) | [Policy and acceptance evidence](docs/v1.0/CONFIGURATION-COVERAGE.md#rs-022) |

## Requirements and decision sources

- [V1.0 shared configuration contract](docs/specs/v1.0/RS-003.md) · [Product requirements](PRD.md) · [Production architecture](REZI-ARCHITECTURE.md) · [Existing V1.0 execution plan](EXECUTION-PLAN.md)
- [V1.0 configuration coverage](docs/v1.0/CONFIGURATION-COVERAGE.md) · [Implementation tickets](docs/v1.0/IMPLEMENTATION-TICKETS.md) · [Implementation readiness and release checklist](docs/v1.0/IMPLEMENTATION-READINESS.md) · [Definition of done](EXECUTION-PLAN.md#definition-of-done)
- [Feature inventory and decision crosswalk](FEATURES.md#decision-traceability) · [Original interview decisions](RESUME-STUDIO-CHAT-SUMMARY.md) · [Historical topic index](SPEC-INDEX-HISTORY.md)
