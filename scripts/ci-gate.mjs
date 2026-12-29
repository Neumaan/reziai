#!/usr/bin/env node
// The aggregate fail-closed verification gate of the "V1.0 verification"
// workflow. It owns the stable check name "V1.0 verification / verify".
//
// Trust model (P1-4): the workflow checks out the TARGET BASE branch and runs
// this script from that trusted working tree, so pull-request content under
// verification can never supply the gate logic.
//
// This job ALWAYS runs (`if: always()`): classification failure, an unexpected
// execution-job skip, cancellation, missing results or a mandatory verification
// failure can never leave the "verify" check green. It fails closed on every
// combination that is not exactly "classification succeeded, and the single
// expected verification execution job for that mode succeeded while the other
// execution job was skipped".
//
// For pull_request events it additionally revalidates the live pull-request
// identity against the classified identity (P1-2/P1-3): the live head, base
// commit and base branch must still be exactly the classified ones and the pull
// request must still be open. Any drift — a head advanced between jobs, a base
// advanced before the final gate, a retargeted or closed pull request, or a
// GitHub API error — fails closed. Push events have no pull-request identity to
// revalidate.
//
// Procedural merge gate (branch protection is verified unavailable for this
// repository): a merge requires this check to be green on the pull request's
// LATEST head, and the operator must perform an immediate pre-merge freshness
// check — re-open the pull request immediately before merging and confirm the
// head commit, the base branch tip and the base selection are unchanged from
// the verified run. Any change requires a fresh verified run first.

import {
  CiError,
  apiFetch,
  isValidObjectSha,
} from './ci-lib.mjs'

export class GateError extends CiError {
  constructor(message) {
    super(message)
    this.name = 'GateError'
  }
}

function fail(message) {
  throw new GateError(message)
}

export const EXECUTION_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped'])

// Aggregate decision over the concluded jobs of the workflow run. Pure and
// deterministic: given the same job conclusions it always reaches the same
// verdict, which the regression suite exercises combination by combination.
export function decideResults({ eventName, bootstrap, classifyResult, classifyMode, fullResult, docsResult }) {
  if (typeof classifyResult !== 'string' || !EXECUTION_RESULTS.has(classifyResult)) {
    return { ok: false, reason: `classification result is missing or invalid (${JSON.stringify(classifyResult)}); a merge cannot be authorized` }
  }
  if (classifyResult !== 'success') {
    return { ok: false, reason: `classification was ${classifyResult}, not successful; a merge cannot be authorized (fail closed)` }
  }
  if (eventName === 'push' && classifyMode !== 'full') {
    return { ok: false, reason: `push events must receive full verification, but classification selected ${JSON.stringify(classifyMode)}; a merge cannot be authorized (fail closed)` }
  }
  if (classifyMode === 'full') {
    if (fullResult !== 'success') {
      return { ok: false, reason: `full verification was ${fullResult || '(missing)'}, not successful; a merge cannot be authorized (fail closed)` }
    }
    if (docsResult !== 'skipped') {
      return { ok: false, reason: `full verification ran, but the documentation job was ${docsResult ?? '(missing)'} instead of skipped; this is not the expected verification path (fail closed)` }
    }
    return { ok: true, reason: 'classification succeeded (mode full) and full verification succeeded exactly as expected' }
  }
  if (classifyMode === 'docs') {
    if (docsResult !== 'success') {
      return { ok: false, reason: `documentation verification was ${docsResult || '(missing)'}, not successful; a merge cannot be authorized (fail closed)` }
    }
    if (fullResult !== 'skipped') {
      return { ok: false, reason: `documentation verification ran, but the full verification job was ${fullResult ?? '(missing)'} instead of skipped; this is not the expected verification path (fail closed)` }
    }
    return { ok: true, reason: 'classification succeeded (mode docs) and documentation verification succeeded exactly as expected' }
  }
  return { ok: false, reason: `classification produced no valid mode (${JSON.stringify(classifyMode)}); a merge cannot be authorized (fail closed)` }
}

// Bootstrap rollout control (P1-4): while the trusted scripts are not yet
// present on the target base branch, classification runs from the reviewed head
// of the infrastructure pull request. The documentation fast path stays
// disabled during that window — only full verification can authorize a merge.
export function decideBootstrap({ bootstrap, classifyMode }) {
  if (bootstrap !== 'true') return { ok: true }
  if (classifyMode !== 'full') {
    return { ok: false, reason: `initial rollout (bootstrap): the documentation fast path is disabled while the trusted scripts are not on the target base, but classification selected mode ${JSON.stringify(classifyMode)}; a merge cannot be authorized (fail closed)` }
  }
  return { ok: true, reason: 'initial rollout (bootstrap): full verification only' }
}

// Revalidates the live pull-request identity against the classified identity.
// Any drift or API failure fails closed.
async function revalidatePullIdentity({ apiUrl, apiToken, repository, prNumber, classifiedHead, classifiedBase, baseRef }) {
  if (!isValidObjectSha(classifiedHead) || !isValidObjectSha(classifiedBase)) {
    fail(`classified identity is missing or malformed (head ${JSON.stringify(classifiedHead)}, base ${JSON.stringify(classifiedBase)}); a merge cannot be authorized (fail closed)`)
  }
  const pull = await apiFetch(apiUrl, apiToken, `/repos/${repository}/pulls/${prNumber}`)
  if (typeof pull.number !== 'number' || pull.number !== Number(prNumber)) {
    fail('GitHub API pull identity mismatch (fail closed)')
  }
  if (pull.state !== 'open') {
    fail(`pull request is ${pull.state}, not open at the final gate; a merge cannot be authorized (fail closed)`)
  }
  if (pull.head?.sha !== classifiedHead) {
    fail(
      `pull request head advanced or changed: live head is ${pull.head?.sha}, this run verified ${classifiedHead}; a merge cannot be authorized (re-run verification on the new head; fail closed)`,
    )
  }
  if (pull.base?.sha !== classifiedBase) {
    fail(
      `pull request base advanced or changed: live base is ${pull.base?.sha}, this run verified against ${classifiedBase}; a merge cannot be authorized (update the branch and re-run verification; fail closed)`,
    )
  }
  if (pull.base?.ref !== baseRef) {
    fail(
      `pull request was retargeted: live base is ${JSON.stringify(pull.base?.ref)}, this run verified against ${JSON.stringify(baseRef)}; a merge cannot be authorized (fail closed)`,
    )
  }
}

export async function main() {
  try {
    const env = process.env
    const eventName = env.CI_EVENT_NAME ?? ''
    if (eventName !== 'push' && eventName !== 'pull_request') {
      fail(`unsupported event ${JSON.stringify(eventName)} (fail closed)`)
    }
    const bootstrap = env.CI_BOOTSTRAP ?? 'false'
    if (bootstrap !== 'true' && bootstrap !== 'false') {
      fail(`CI_BOOTSTRAP must be "true" or "false", found ${JSON.stringify(bootstrap)} (fail closed)`)
    }

    const decision = decideResults({
      eventName,
      bootstrap,
      classifyResult: env.GATE_CLASSIFY_RESULT,
      classifyMode: env.GATE_CLASSIFY_MODE,
      fullResult: env.GATE_FULL_RESULT,
      docsResult: env.GATE_DOCS_RESULT,
    })
    if (!decision.ok) {
      console.error(`verify-gate: ${decision.reason}`)
      return 1
    }
    console.log(`verify-gate: ${decision.reason}`)

    const bootstrapDecision = decideBootstrap({
      bootstrap,
      classifyMode: env.GATE_CLASSIFY_MODE,
    })
    if (!bootstrapDecision.ok) {
      console.error(`verify-gate: ${bootstrapDecision.reason}`)
      return 1
    }
    if (bootstrapDecision.reason) console.log(`verify-gate: ${bootstrapDecision.reason}`)

    if (eventName === 'pull_request') {
      const prNumber = env.CI_PR_NUMBER ?? ''
      const repository = env.GITHUB_REPOSITORY ?? ''
      for (const [name, value] of [
        ['CI_PR_NUMBER', prNumber],
        ['GITHUB_REPOSITORY', repository],
        ['GITHUB_TOKEN', env.GITHUB_TOKEN ?? ''],
      ]) {
        if (value === '') {
          fail(`missing required pull_request input ${name} (fail closed)`)
        }
      }
      await revalidatePullIdentity({
        apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
        apiToken: env.GITHUB_TOKEN,
        repository,
        prNumber,
        classifiedHead: env.CI_CLASSIFIED_HEAD ?? '',
        classifiedBase: env.CI_CLASSIFIED_BASE ?? '',
        baseRef: env.CI_BASE_REF ?? '',
      })
      console.log(`verify-gate: live pull request identity confirmed: head and base are unchanged since classification (${env.CI_CLASSIFIED_HEAD.slice(0, 12)} on ${env.CI_BASE_REF})`)
      console.log('verify-gate: mandatory immediate pre-merge freshness check: immediately before merging, confirm this check is green on the LATEST head and the head, base tip and base branch are still unchanged; otherwise re-run verification first')
    } else {
      console.log('verify-gate: push event: exact pushed head verified with full verification; no pull-request identity to revalidate')
    }
    console.log('verify-gate: verdict: PASS — verification concluded successfully for the exact verified identity')
    return 0
  } catch (error) {
    console.error(`verify-gate: ${error instanceof GateError ? error.message : `unexpected failure: ${error?.stack ?? error}`}`)
    return 1
  }
}

if (process.argv[1] && process.argv[1].endsWith('ci-gate.mjs')) {
  const code = await main()
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code))
  })
}
