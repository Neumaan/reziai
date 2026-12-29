#!/usr/bin/env node
// Classifies the complete change set of a CI event for the V1.0 verification workflow.
//
// Fail-closed contract: any anomaly — missing refs, failed comparisons, malformed
// diff records, empty diffs, inconsistent commit identities, a missing or invalid
// synthetic PR merge commit, GitHub API disagreement, or a merge conflict against
// the current target base — exits non-zero with a `ci-classify:` diagnostic. The
// safe outcome of an anomaly is always "stop", never "skip verification".
//
// Classification is derived from the complete PR diff between the target base
// branch and the event head (never the latest commit alone). Only plain in-place
// modifications (status M, blob mode 100644 unchanged) to allowlisted
// non-executable tracking documents qualify for the documentation fast path.
// Everything else — additions, deletions, renames, copies, symlinks, type or mode
// changes, specifications, implementation, tests, configuration and workflow
// changes — receives full verification.

import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

export const ALLOWLIST = [
  'AGENT-HANDOFF.md',
  'PROGRESS.md',
  'docs/v1.0/CONFIGURATION-COVERAGE.md',
  'docs/v1.0/IMPLEMENTATION-TICKETS.md',
]

const KNOWN_STATUSES = new Set(['M', 'A', 'D', 'R', 'C', 'T'])
const RENAME_STATUSES = new Set(['R', 'C'])

export class ClassifyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ClassifyError'
  }
}

function fail(message) {
  throw new ClassifyError(message)
}

export function runGit(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'buffer', ...options })
  if (result.error) {
    fail(`git ${args[0]} could not execute: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : ''
    fail(`git ${args.join(' ')} failed (${result.status}): ${stderr || 'no stderr'}`)
  }
  return result.stdout
}

// Strict parser for `git diff --raw -z <A> <B>` output. Every record must carry two
// valid octal blob modes, two valid object ids, a known single-letter status and
// the expected number of NUL-terminated paths. Anything else is malformed.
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

async function apiFetch(url, token, path) {
  const target = `${url.replace(/\/$/, '')}${path}`
  let lastError = ''
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(target, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
      })
      if (response.ok) {
        return await response.json()
      }
      if (response.status >= 400 && response.status < 500) {
        fail(`GitHub API ${path} returned ${response.status} (fail closed)`)
      }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
  }
  fail(`GitHub API ${path} unreachable after retries: ${lastError} (fail closed)`)
}

async function pullFiles(url, token, repository, number) {
  const paths = []
  for (let page = 1; page <= 30; page += 1) {
    const batch = await apiFetch(
      url,
      token,
      `/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`,
    )
    if (!Array.isArray(batch)) {
      fail('GitHub API pull files response was malformed (fail closed)')
    }
    for (const entry of batch) {
      if (typeof entry.filename !== 'string' || entry.filename === '') {
        fail('GitHub API pull files response contained a malformed filename (fail closed)')
      }
      paths.push(entry.filename)
    }
    if (batch.length < 100) return paths
  }
  fail('GitHub API pull files pagination exceeded the verification limit (fail closed)')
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
  const git = options.git ?? runGit

  if (eventName !== 'push' && eventName !== 'pull_request') {
    fail(`unsupported event ${JSON.stringify(eventName)} (fail closed)`)
  }

  const checkedOutHead = git(['rev-parse', 'HEAD']).toString('utf8').trim()
  if (headShaInput !== '' && checkedOutHead !== headShaInput) {
    fail(
      `inconsistent commit identity: event head ${headShaInput} does not match the checked-out head ${checkedOutHead}`,
    )
  }
  const head = headShaInput !== '' ? headShaInput : checkedOutHead

  if (eventName === 'push') {
    // Every push to the development branch receives full verification. There is
    // nothing to classify and no fast path exists on push events.
    return { mode: 'full', files: [], reason: 'push events always receive full verification' }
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

  // Live PR identity: reject runs for a head that the pull request has already
  // moved past (a newer synchronize event owns the verification of that head).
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

  // Resolve the current target base tip and require the event base to be one of
  // its ancestors. A rewritten target base (force push) is an anomaly.
  const baseTip = git(['rev-parse', '--verify', `refs/remotes/origin/${baseRefInput}^{commit}`])
    .toString('utf8')
    .trim()
  if (baseTip === '') {
    fail(`missing ref: target base ${baseRefInput} could not be resolved (fail closed)`)
  }
  const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', baseShaInput, baseTip])
  if (ancestor.status === 1) {
    fail(
      `stale or rewritten base: event base ${baseShaInput} is not an ancestor of the current ${baseRefInput} tip ${baseTip} (fail closed)`,
    )
  }
  if (ancestor.status !== 0) {
    fail(`git merge-base --is-ancestor failed with status ${ancestor.status} (fail closed)`)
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
  const rawDiff = git(['diff', '--raw', '-z', '--no-abbrev', mergeBase, head])
  const records = parseRawDiff(rawDiff)
  if (records.length === 0) {
    fail('empty diff: the complete PR diff between the target base and the head is empty (fail closed)')
  }

  // Validate the synthetic PR merge commit from the event against its base and
  // head: it must exist and its two parents must be exactly the event base and
  // the event head. A null merge commit means the PR is not mergeable.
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

  // Current-base compatibility: the exact reviewed head must merge cleanly into
  // the current target base tip. merge-tree exits 0 only for a conflict-free merge.
  const mergeTree = spawnSync('git', ['merge-tree', '--write-tree', baseTip, head])
  if (mergeTree.status !== 0) {
    fail(
      `current-base compatibility failed: the reviewed head does not merge cleanly into the current ${baseRefInput} tip ${baseTip} (rebase or merge the target branch first)`,
    )
  }

  const mode = isDocumentationOnly(records) ? 'docs' : 'full'
  return {
    mode,
    files: records.map((record) => record.path).sort(),
    reason:
      mode === 'docs'
        ? 'complete PR diff contains only in-place modifications of allowlisted tracking documents'
        : 'complete PR diff contains non-documentation changes and receives full verification',
  }
}

export async function main(argv) {
  const expectModeIndex = argv.indexOf('--expect-mode')
  const expectFilesIndex = argv.indexOf('--expect-files')
  try {
    const result = await classify()
    const files = result.files
    console.log(`ci-classify: decision mode=${result.mode}`)
    console.log(`ci-classify: ${result.reason}`)
    console.log(`ci-classify: files=${JSON.stringify(files)}`)
    const outputFile = process.env.GITHUB_OUTPUT
    if (outputFile) {
      appendFileSync(outputFile, `mode=${result.mode}\n`)
      appendFileSync(outputFile, `files=${JSON.stringify(files)}\n`)
    }
    if (expectModeIndex !== -1) {
      const expectedMode = argv[expectModeIndex + 1]
      if (expectedMode !== result.mode) {
        console.error(`ci-classify: re-verification mismatch: expected mode ${expectedMode}, computed ${result.mode}`)
        return 1
      }
      console.log('ci-classify: re-verification of the classification mode passed')
    }
    if (expectFilesIndex !== -1) {
      const expectedFiles = JSON.parse(argv[expectFilesIndex + 1])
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
  const code = await main(process.argv.slice(2))
  // Exit explicitly once output has drained, so lingering keep-alive sockets
  // from GitHub API requests cannot delay the workflow step.
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code))
  })
}
