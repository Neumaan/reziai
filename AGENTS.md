# Resume Studio repository instructions

## V1.0 configuration

- Work within [V1.0](V1.0.md). Its [22 specifications](V1.0.md#v10-review-order) cover the active release. Application implementation follows the [PRD approval checkpoint](PRD.md#open-questions).
- Before planning, changing or reviewing any V1.0 feature, read [RS-003](docs/specs/v1.0/RS-003.md) and the feature's row in the [configuration coverage matrix](docs/v1.0/CONFIGURATION-COVERAGE.md#coverage-matrix). Update the row and its [ticket](docs/v1.0/IMPLEMENTATION-TICKETS.md) when ownership, consumers, validation or evidence changes.
- Place policy in the shared typed configuration contract. Consume validated settings through that contract in UI, API, shared packages, agents, integrations and workers. Keep deployment inputs at startup, secret values server-side, and mandatory safeguards enforceable in code. Reject local policy defaults, direct feature environment reads, duplicate configuration sources and deferred feature flags.
- Before requesting review or marking a feature complete, provide [configuration compliance evidence](EXECUTION-PLAN.md#definition-of-done) through its normal entry points. Use the [configuration code-review requirements](EXECUTION-PLAN.md#configuration-code-review-requirements) to decide whether changes can merge.

## Development workflow

- Draft, implement, test and remediate approved work on dedicated feature branches with pull requests targeting `v1-development-handoff`. Never push directly to the development branch.
- An independent reviewer (GPT-6.2 Solution through T3 Code) reviews every specification and code change. Merging requires passing verification, that independent review and explicit product-owner approval. Apply review corrections to the same feature branch.
- Keep development sequential: one active slice at a time, no simultaneous implementation by multiple agents. Follow the [permanent audit policy](AGENT-HANDOFF.md#7-permanent-audit--review-policy) and the [incremental delivery loop](docs/specs/commercial/README.md#delivery-loop), reuse valid evidence, and focus reviews on changed code and affected dependencies.
