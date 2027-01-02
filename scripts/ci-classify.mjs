#!/usr/bin/env node
// Classifies the complete change set of a CI event for the V1.0 verification workflow.
//
// Trust model (P1-4): the workflow checks out the TARGET BASE branch and runs
// this script from that trusted working tree, after fetching the exact event
// head commit by immutable object id. Pull-request content under verification
// can therefore never supply the classification logic that decides whether
// verification is required. Every decision below is derived from commit-graph
// objects and refs, never from the checked-out files.
//
// Fail-closed contract: any anomaly — missing refs or missing head objects,
// failed comparisons, malformed diff records, empty diffs, inconsistent commit
// identities, a missing, invalid or tree-divergent synthetic PR merge commit,
// GitHub API disagreement, a stale, advanced or retargeted target base, or a
// merge conflict against the current target base — exits non-zero with a
// `ci-classify:` diagnostic. The safe outcome of an anomaly is always "stop",
// never "skip verification".
//
// Classification is derived from the complete PR diff between the target base
// branch and the event head (never the latest commit alone). Only plain in-place
// modifications (status M, blob mode 100644 unchanged) to allowlisted
// non-executable tracking documents qualify for the documentation fast path.
// Everything else — additions, deletions, renames, copies, symlinks, type or
// mode changes, specifications, implementation, tests, configuration, workflow,
// package-script and verification-tool changes — receives full verification.

import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

import {
  ALLOWLIST,
  CiError,
  apiFetch,
  gitOk,
  isValidObjectSha,
  parseStringArrayEnv,
  pullFiles,
  runGit,
} from './ci-lib.mjs'

export { ALLOWLIST }

const KNOWN_STATUSES = new Set(['M', 'A', 'D', 'R', 'C', 'T'])
const RENAME_STATUSES = new Set(['R', 'C'])

export class ClassifyError extends CiError {
  constructor(message) {
    super(message)
    this.name = 'ClassifyError'
  }
}

function fail(message) {
  throw new ClassifyError(message)
}

// Strict parser for `git diff --raw -z <A> <B>` output. Every record must carry
// two valid octal blob modes, two valid object ids, a known single-letter status
// and the expected number of NUL-terminated paths. Anything else is malformed.
export function parseRawDiff(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw
  if (text === '') return []
  const tokens = text.split('\0')
  const records = []
  let i = 0
  while (i < tokens.length) {
    const header = tokens[i]
    if (header === '') {
      i += 1
      continue
    }
    if (!header.startsWith(':')) {
      fail(`malformed diff record: expected ':' header, found ${JSON.stringify(header.slice(0, 48))}`)
    }
    const fields = header.split(' ')
    if (fields.length !== 5) {
      fail(`malformed diff record: expected 5 header fields, found ${fields.length}`)
    }
    const srcMode = fields[0].slice(1)
    const dstMode = fields[1]
    const srcSha = fields[2]
    const dstSha = fields[3]
    const statusField = fields[4]
    const status = statusField[0]
    const score = statusField.slice(1)
    if (!/^[0-7]{6}$/.test(srcMode) || !/^[0-7]{6}$/.test(dstMode)) {
      fail(`malformed diff record: invalid blob modes ${srcMode} -> ${dstMode}`)
    }
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(srcSha) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(dstSha)) {
      fail('malformed diff record: invalid object id')
    }
    if (!KNOWN_STATUSES.has(status)) {
      fail(`malformed diff record: unknown status ${JSON.stringify(statusField)}`)
    }
    if (score !== '' && !RENAME_STATUSES.has(status)) {
      fail(`malformed diff record: score ${statusField} on non-rename status`)
    }
    const pathCount = RENAME_STATUSES.has(status) ? 2 : 1
    const paths = tokens.slice(i + 1, i + 1 + pathCount)
    if (paths.length < pathCount || paths.some((p) => p === '')) {
      fail('malformed diff record: missing or empty path')
    }
    records.push({
      status,
      srcMode,
      dstMode,
      srcSha,
      dstSha,
      // Rename and copy records carry two paths: the original first, the new
      // path second (verified against `git diff --raw -z` output).
      path: pathCount === 2 ? paths[1] : paths[0],
      origPath: pathCount === 2 ? paths[0] : null,
    })
    i += 1 + pathCount
  }
  return records
}

export function isDocEligibleRecord(record) {
  return (
    record.status === 'M' &&
    record.srcMode === '100644' &&
    record.dstMode === '100644' &&
    ALLOWLIST.includes(record.path)
  )
}

export function isDocumentationOnly(records) {
  return records.length > 0 && records.every(isDocEligibleRecord)
}

export async function classify(options = {}) {
  const env = options.env ?? process.env
  const eventName = options.eventName ?? env.CI_EVENT_NAME ?? env.GITHUB_EVENT_NAME ?? ''
  const headShaInput = options.headSha ?? env.CI_HEAD_SHA ?? ''
  const baseShaInput = options.baseSha ?? env.CI_BASE_SHA ?? ''
  const baseRefInput = options.baseRef ?? env.CI_BASE_REF ?? ''
  const mergeShaInput = options.mergeSha ?? env.CI_MERGE_SHA ?? ''
  const prNumberInput = options.prNumber ?? env.CI_PR_NUMBER ?? ''
  const apiToken = options.apiToken ?? env.GITHUB_TOKEN ?? ''
  const apiUrl = options.apiUrl ?? env.GITHUB_API_URL ?? 'https://api.github.com'
  const repository = options.repository ?? env.GITHUB_REPOSITORY ?? ''

  if (eventName !== 'push' && eventName !== 'pull_request') {
    fail(`unsupported event ${JSON.stringify(eventName)} (fail closed)`)
  }

  const checkedOutHead = runGit(['rev-parse', 'HEAD']).toString('utf8').trim()
  if (eventName === 'push') {
    // Push verification always targets the exact pushed commit. The run checks
    // out the pushed branch; if its tip is not the event head, the branch has
    // already moved on and this run must not authorize the older commit.
    if (headShaInput !== '' && checkedOutHead !== headShaInput) {
      fail(
        `inconsistent commit identity: event head ${headShaInput} does not match the checked-out head ${checkedOutHead}`,
      )
    }
    const head = headShaInput !== '' ? headShaInput : checkedOutHead
    return {
      mode: 'full',
      files: [],
      head,
      base: '',
      reason: 'push events always receive full verification',
    }
  }

  for (const [name, value] of [
    ['CI_PR_NUMBER', prNumberInput],
    ['CI_HEAD_SHA', headShaInput],
    ['CI_BASE_SHA', baseShaInput],
    ['CI_MERGE_SHA', mergeShaInput],
    ['CI_BASE_REF', baseRefInput],
    ['GITHUB_TOKEN', apiToken],
    ['GITHUB_REPOSITORY', repository],
  ]) {
    if (value === '') {
      fail(`missing required pull_request input ${name} (fail closed)`)
    }
  }
  if (!isValidObjectSha(headShaInput) || !isValidObjectSha(baseShaInput) || !isValidObjectSha(mergeShaInput)) {
    fail('malformed commit identity input: CI_HEAD_SHA, CI_BASE_SHA and CI_MERGE_SHA must be full object ids (fail closed)')
  }
  const head = headShaInput

  // The immutable event head must exist as a local commit object. The workflow
  // fetches it by object id before running this script; a missing object means
  // the identity is forged, pruned or was never fetched — never fall back to
  // any mutable pull-request ref.
  if (!gitOk(['cat-file', '-e', `${head}^{commit}`])) {
    fail(`missing ref: event head ${head} does not exist as a commit object (fail closed)`)
  }

  // Live PR identity: reject runs for a head that the pull request has already
  // moved past (a newer synchronize event owns the verification of that head)
  // and reject a base that has advanced past the event base.
  const pull = await apiFetch(apiUrl, apiToken, `/repos/${repository}/pulls/${prNumberInput}`)
  if (typeof pull.number !== 'number' || pull.number !== Number(prNumberInput)) {
    fail('GitHub API pull identity mismatch (fail closed)')
  }
  if (pull.state !== 'open') {
    fail(`pull request is ${pull.state}, not open (fail closed)`)
  }
  if (pull.head?.sha !== head) {
    fail(
      `inconsistent commit identity: pull request head is ${pull.head?.sha}, this event verifies ${head} (superseded or forged event; fail closed)`,
    )
  }
  if (pull.base?.ref !== baseRefInput) {
    fail(
      `inconsistent pull base: event base ${JSON.stringify(baseRefInput)} does not match live base ${JSON.stringify(pull.base?.ref)}`,
    )
  }
  if (pull.base?.sha !== baseShaInput) {
    fail(
      `stale or rewritten base: live pull base is ${pull.base?.sha}, this event verifies against ${baseShaInput} (the target base moved; update the branch and retry; fail closed)`,
    )
  }

  // The classified base must be EXACTLY the current authoritative target base
  // tip. A stale (advanced), rewritten (force-pushed) or retargeted base is an
  // anomaly: the merge would no longer be what this run verified.
  const baseTip = runGit(['rev-parse', '--verify', `refs/remotes/origin/${baseRefInput}^{commit}`])
    .toString('utf8')
    .trim()
  if (baseTip === '') {
    fail(`missing ref: target base ${baseRefInput} could not be resolved (fail closed)`)
  }
  if (baseShaInput !== baseTip) {
    fail(
      `stale or rewritten base: event base ${baseShaInput} is not the current ${baseRefInput} tip ${baseTip} (update the branch and retry; fail closed)`,
    )
  }

  const mergeBaseResult = spawnSync('git', ['merge-base', baseTip, head])
  if (mergeBaseResult.status === 1) {
    fail(`failed comparison: no merge base between ${baseTip} and ${head} (fail closed)`)
  }
  if (mergeBaseResult.status !== 0) {
    fail(`git merge-base failed with status ${mergeBaseResult.status} (fail closed)`)
  }
  const mergeBase = mergeBaseResult.stdout.toString('utf8').trim()
  if (mergeBase === '') {
    fail('failed comparison: merge base resolved to an empty commit id (fail closed)')
  }

  // The complete PR diff: merge base of the current target base and the head,
  // identical to how GitHub presents the pull request "Files changed".
  const rawDiff = runGit(['diff', '--raw', '-z', '--no-abbrev', mergeBase, head])
  const records = parseRawDiff(rawDiff)
  if (records.length === 0) {
    fail('empty diff: the complete PR diff between the target base and the head is empty (fail closed)')
  }

  // Current-base compatibility: the exact reviewed head must merge cleanly into
  // the current target base tip. merge-tree exits 0 only for a conflict-free
  // merge, and its first output line is the resulting tree object id.
  const mergeTree = spawnSync('git', ['merge-tree', '--write-tree', baseTip, head])
  if (mergeTree.status !== 0) {
    fail(
      `current-base compatibility failed: the reviewed head does not merge cleanly into the current ${baseRefInput} tip ${baseTip} (rebase or merge the target branch first)`,
    )
  }
  const expectedMergeTree = mergeTree.stdout.toString('utf8').trim().split('\n')[0]
  if (!isValidObjectSha(expectedMergeTree)) {
    fail('failed comparison: merge-tree produced no valid tree object id (fail closed)')
  }

  // Validate the synthetic PR merge commit from the event: it must exist, its
  // two parents must be exactly the event base and the event head, and its tree
  // must be exactly the deterministic merge result of that base and head. A
  // mismatching tree means the merge commit GitHub created describes different
  // content than the reviewed head merged onto the reviewed base.
  const mergeCommit = await apiFetch(apiUrl, apiToken, `/repos/${repository}/commits/${mergeShaInput}`)
  const parents = (mergeCommit.parents ?? []).map((parent) => parent.sha)
  if (parents.length !== 2) {
    fail(
      `invalid synthetic merge commit: expected 2 parents (event base + head), found ${parents.length} [${parents.join(', ')}] (fail closed)`,
    )
  }
  const expectedParents = new Set([baseShaInput, head])
  for (const parent of parents) {
    if (!expectedParents.has(parent)) {
      fail(
        `invalid synthetic merge commit: parent ${parent} is neither the event base ${baseShaInput} nor the event head ${head} (fail closed)`,
      )
    }
  }
  if (parents[0] === parents[1]) {
    fail('invalid synthetic merge commit: both parents are identical (fail closed)')
  }
  const mergeTreeSha = mergeCommit.commit?.tree?.sha
  if (!isValidObjectSha(mergeTreeSha)) {
    fail('invalid synthetic merge commit: missing or malformed tree object id (fail closed)')
  }
  if (mergeTreeSha !== expectedMergeTree) {
    fail(
      `invalid synthetic merge commit: tree ${mergeTreeSha} does not match the expected merge result tree ${expectedMergeTree} of base ${baseShaInput} and head ${head} (fail closed)`,
    )
  }

  // Cross-check the locally computed complete diff against the pull request file
  // list that GitHub itself reports. A disagreement means the local view and
  // the hosted view describe different content (stale event, forged refs).
  const apiPaths = await pullFiles(apiUrl, apiToken, repository, prNumberInput)
  const localPaths = new Set(records.map((record) => record.path))
  const apiPathSet = new Set(apiPaths)
  if (localPaths.size !== apiPathSet.size || [...localPaths].some((p) => !apiPathSet.has(p))) {
    const missing = [...localPaths].filter((p) => !apiPathSet.has(p)).slice(0, 5)
    const extra = [...apiPathSet].filter((p) => !localPaths.has(p)).slice(0, 5)
    fail(
      `inconsistent commit identities: local diff (${localPaths.size} files) does not match GitHub's pull request file list (${apiPathSet.size} files); local-only: ${JSON.stringify(missing)}, remote-only: ${JSON.stringify(extra)}`,
    )
  }

  const mode = isDocumentationOnly(records) ? 'docs' : 'full'
  return {
    mode,
    files: records.map((record) => record.path).sort(),
    head,
    base: baseShaInput,
    reason:
      mode === 'docs'
        ? 'complete PR diff contains only in-place modifications of allowlisted tracking documents'
        : 'complete PR diff contains non-documentation changes and receives full verification',
  }
}

export async function main() {
  try {
    const result = await classify()
    const files = result.files
    console.log(`ci-classify: decision mode=${result.mode}`)
    console.log(`ci-classify: ${result.reason}`)
    console.log(`ci-classify: head=${result.head}`)
    console.log(`ci-classify: base=${result.base}`)
    console.log(`ci-classify: files=${JSON.stringify(files)}`)
    const outputFile = process.env.GITHUB_OUTPUT
    if (outputFile) {
      appendFileSync(outputFile, `mode=${result.mode}\n`)
      appendFileSync(outputFile, `files=${JSON.stringify(files)}\n`)
      appendFileSync(outputFile, `head=${result.head}\n`)
      appendFileSync(outputFile, `base=${result.base}\n`)
    }
    // Re-verification inputs arrive through environment variables, never
    // command-line interpolation, so structured payloads stay data.
    const expectMode = process.env.CI_EXPECT_MODE ?? ''
    if (expectMode !== '') {
      if (expectMode !== 'full' && expectMode !== 'docs') {
        fail(`CI_EXPECT_MODE must be "full" or "docs", found ${JSON.stringify(expectMode)} (fail closed)`)
      }
      if (expectMode !== result.mode) {
        console.error(`ci-classify: re-verification mismatch: expected mode ${expectMode}, computed ${result.mode}`)
        return 1
      }
      console.log('ci-classify: re-verification of the classification mode passed')
    }
    const expectFiles = process.env.CI_EXPECT_FILES ?? ''
    if (expectFiles !== '') {
      const expectedFiles = parseStringArrayEnv('CI_EXPECT_FILES', expectFiles)
      const actual = [...files].sort().join('\n')
      const expected = [...expectedFiles].sort().join('\n')
      if (actual !== expected) {
        console.error(`ci-classify: re-verification mismatch: expected files ${JSON.stringify(expectedFiles)}, computed ${JSON.stringify(files)}`)
        return 1
      }
      console.log('ci-classify: re-verification of the changed-file list passed')
    }
    return 0
  } catch (error) {
    console.error(`ci-classify: ${error instanceof ClassifyError ? error.message : `unexpected failure: ${error?.stack ?? error}`}`)
    return 1
  }
}

if (process.argv[1] && process.argv[1].endsWith('ci-classify.mjs')) {
  const code = await main()
  // Exit explicitly once output has drained, so lingering keep-alive sockets
  // from GitHub API requests cannot delay the workflow step.
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code))
  })
}
