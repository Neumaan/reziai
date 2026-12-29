import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import { test } from 'node:test'

import {
  ALLOWLIST,
  ClassifyError,
  classify,
  isDocEligibleRecord,
  isDocumentationOnly,
  parseRawDiff,
} from './ci-classify.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLASSIFY_CLI = join(HERE, 'ci-classify.mjs')

const BASE_FILES = {
  'AGENT-HANDOFF.md': '# Agent handoff\n\nSection with [target](PROGRESS.md#progress).\n',
  'PROGRESS.md': '# Progress\n\n## Progress\n\nBody.\n',
  'docs/v1.0/CONFIGURATION-COVERAGE.md': '# Coverage\n\n## Coverage Matrix\n\nBody.\n',
  'docs/v1.0/IMPLEMENTATION-TICKETS.md': '# Tickets\n\n## Implementation Progress\n\nBody.\n',
  'package.json': '{ "name": "test", "private": true }\n',
  'src/index.ts': 'export const value = 1\n',
}

function gitOk(cwd, args) {
  const result = spawnSync('git', ['-c', 'advice.detachedHead=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

// Builds a scenario repository: a bare origin with `main` carrying BASE_FILES
// (optionally amended) and a `feature` branch carrying the requested edits.
function buildScenario(t, { baseEdits = {}, edits = {}, orphan = false, skipFeature = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-classify-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const origin = join(root, 'origin.git')
  gitOk(root, ['init', '--bare', '-q', '--initial-branch=main', origin])
  const work = join(root, 'work')
  gitOk(root, ['clone', '-q', origin, work])
  gitOk(work, ['config', 'user.email', 't@example.com'])
  gitOk(work, ['config', 'user.name', 'Test'])

  const writeAll = (overlay) => {
    for (const [path, content] of Object.entries(overlay)) {
      const target = join(work, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
  }
  writeAll(BASE_FILES)
  writeAll(baseEdits)
  gitOk(work, ['add', '-A'])
  gitOk(work, ['commit', '-qm', 'base'])
  gitOk(work, ['push', '-q', 'origin', 'main'])

  if (skipFeature) {
    return { root, origin, work, head: gitOk(work, ['rev-parse', 'HEAD']), base: gitOk(work, ['rev-parse', 'origin/main']) }
  }

  if (orphan) {
    gitOk(work, ['checkout', '-q', '--orphan', 'feature'])
    gitOk(work, ['rm', '-rqf', '--ignore-unmatch', '.'])
  } else {
    gitOk(work, ['checkout', '-q', '-b', 'feature'])
  }
  for (const action of edits) {
    action(work)
  }
  gitOk(work, ['add', '-A'])
  gitOk(work, ['commit', '-qm', 'change'])
  gitOk(work, ['push', '-q', 'origin', 'feature'])

  return {
    root,
    origin,
    work,
    head: gitOk(work, ['rev-parse', 'HEAD']),
    base: gitOk(work, ['rev-parse', 'origin/main']),
  }
}

function edit(path, content) {
  return (work) => {
    const target = join(work, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

function remove(path) {
  return (work) => {
    gitOk(work, ['rm', '-q', path])
  }
}

function makeExecutable(path) {
  return (work) => {
    chmodSync(join(work, path), 0o755)
  }
}

function addSymlink(path) {
  return (work) => {
    symlinkSync('PROGRESS.md', join(work, path))
  }
}

function makeTypeChange(path) {
  return (work) => {
    rmSync(join(work, path))
    symlinkSync('PROGRESS.md', join(work, path))
  }
}

function moveRename(from, to) {
  return (work) => {
    gitOk(work, ['mv', from, to])
  }
}

// A local GitHub API mock serving the pull request, its file list and the
// synthetic merge commit exactly as the classifier requests them.
async function startApiMock(t, { pull, files, commits, failWith = null, trackRequests = false }) {
  const requests = []
  const server = http.createServer((request, response) => {
    if (trackRequests) requests.push(`${request.method} ${request.url}`)
    if (failWith) {
      response.statusCode = failWith.status
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(failWith.body ?? {}))
      return
    }
    const url = new URL(request.url, 'http://localhost')
    const parts = url.pathname.split('/').filter(Boolean)
    response.setHeader('content-type', 'application/json')
    if (parts[3] === 'pulls' && parts.length === 5) {
      response.end(JSON.stringify(pull))
      return
    }
    if (parts[3] === 'pulls' && parts[5] === 'files') {
      response.end(JSON.stringify(files.map((filename) => ({ filename }))))
      return
    }
    if (parts[3] === 'commits' && parts.length === 5) {
      const record = commits[url.pathname.split('/').pop()]
      if (!record) {
        response.statusCode = 404
        response.end('{}')
        return
      }
      response.end(JSON.stringify({
        sha: parts[4],
        commit: { tree: { sha: record.tree } },
        parents: record.parents.map((sha) => ({ sha })),
      }))
      return
    }
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, requests }
}

function standardPull(scenario, { head, base, state = 'open', number = 1, baseRef = 'main' } = {}) {
  return {
    number,
    state,
    head: { sha: head ?? scenario.head },
    base: { ref: baseRef, sha: base ?? scenario.base },
  }
}

// Runs the classifier CLI asynchronously so the parent event loop keeps serving
// the local GitHub API mock while the child process is executing.
function runClassifier(scenario, api, { env = {}, args = [] } = {}) {
  const head = env.CI_HEAD_SHA ?? scenario.head
  const base = env.CI_BASE_SHA ?? scenario.base
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLASSIFY_CLI, ...args], {
      cwd: scenario.work,
      env: {
        ...process.env,
        GITHUB_OUTPUT: '',
        CI_EVENT_NAME: 'pull_request',
        CI_PR_NUMBER: '1',
        CI_HEAD_SHA: head,
        CI_BASE_SHA: base,
        CI_MERGE_SHA: 'f'.repeat(40),
        CI_BASE_REF: 'main',
        GITHUB_TOKEN: 'test-token',
        GITHUB_API_URL: api.url,
        GITHUB_REPOSITORY: 'test/local',
        ...env,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ status: code, signal, stdout, stderr })
    })
  })
}

async function consistentApi(t, scenario, { files = ['AGENT-HANDOFF.md'], pull = standardPull(scenario), parents, tree, baseTip } = {}) {
  // The synthetic merge commit GitHub would report for this pull request: the
  // event base and head as parents, and the deterministic merge result tree of
  // exactly those two commits (head's own tree when the base is an ancestor).
  const base = baseTip ?? pull?.base?.sha ?? scenario.base
  const head = scenario.head
  let expectedTree = tree
  if (expectedTree === undefined) {
    const mergeTree = spawnSync('git', ['merge-tree', '--write-tree', base, head], { cwd: scenario.work, encoding: 'utf8' })
    expectedTree =
      mergeTree.status === 0
        ? mergeTree.stdout.trim().split('\n')[0]
        : gitOk(scenario.work, ['rev-parse', `${head}^{tree}`])
  }
  return await startApiMock(t, {
    pull,
    files,
    commits: { [`${'f'.repeat(40)}`]: { parents: parents ?? [scenario.base, head], tree: expectedTree } },
  })
}

// ---------------------------------------------------------------------------
// Unit coverage: strict raw-diff parsing and documentation eligibility.
// ---------------------------------------------------------------------------

test('parseRawDiff parses in-place modification records with NUL separation', async (t) => {
  const shaA = 'a'.repeat(40)
  const shaB = 'b'.repeat(40)
  const raw = `:100644 100644 ${shaA} ${shaB} M\x00AGENT-HANDOFF.md\x00:100644 100644 ${shaB} ${shaA} M\x00PROGRESS.md\x00`
  const records = parseRawDiff(raw)
  assert.equal(records.length, 2)
  assert.deepEqual(records[0], {
    status: 'M', srcMode: '100644', dstMode: '100644', srcSha: shaA, dstSha: shaB,
    path: 'AGENT-HANDOFF.md', origPath: null,
  })
  assert.equal(records[1].path, 'PROGRESS.md')
})

test('parseRawDiff parses rename and copy records with two paths', async (t) => {
  const raw = `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} R100\x00AGENT-HANDOFF-OLD.md\x00AGENT-HANDOFF.md\x00`
  const records = parseRawDiff(raw)
  assert.equal(records.length, 1)
  assert.equal(records[0].status, 'R')
  assert.equal(records[0].origPath, 'AGENT-HANDOFF-OLD.md')
  assert.equal(records[0].path, 'AGENT-HANDOFF.md')
})

test('parseRawDiff fails closed on malformed records', async (t) => {
  for (const raw of [
    `no-colon ${'a'.repeat(40)}`,
    `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M extra\x00AGENT-HANDOFF.md`,
    `:10075 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\x00AGENT-HANDOFF.md`,
    `:100644 100644 ${'a'.repeat(39)} ${'b'.repeat(40)} M\x00AGENT-HANDOFF.md`,
    `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} X\x00AGENT-HANDOFF.md`,
    `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M99\x00AGENT-HANDOFF.md`,
    `:100644 100644 ${'a'.repeat(40)} ${'b'.repeat(40)} M\x00`,
  ]) {
    assert.throws(() => parseRawDiff(raw), ClassifyError, `expected failure for ${JSON.stringify(raw)}`)
  }
})

test('documentation eligibility requires allowlisted in-place 100644 modifications', async (t) => {
  const m = (path, srcMode = '100644', dstMode = '100644', status = 'M') => ({
    status, srcMode, dstMode, srcSha: 'a'.repeat(40), dstSha: 'b'.repeat(40), path, origPath: null,
  })
  assert.ok(isDocEligibleRecord(m('PROGRESS.md')))
  for (const record of [
    m('src/index.ts'),
    m('docs/untracked.md'),
    m('PROGRESS.md', '100644', '100755'),
    m('PROGRESS.md', '100755', '100644'),
    m('PROGRESS.md', '100644', '100644', 'A'),
    m('PROGRESS.md', '100644', '100644', 'D'),
    m('PROGRESS.md', '100644', '100644', 'T'),
  ]) {
    assert.ok(!isDocEligibleRecord(record), `${record.path} ${record.status} must not be eligible`)
  }
})

test('isDocumentationOnly requires a non-empty set of eligible records', async (t) => {
  assert.equal(isDocumentationOnly([]), false)
  assert.ok(isDocumentationOnly([{ status: 'M', srcMode: '100644', dstMode: '100644', srcSha: 'a'.repeat(40), dstSha: 'b'.repeat(40), path: ALLOWLIST[0], origPath: null }]))
  assert.equal(isDocumentationOnly([
    { status: 'M', srcMode: '100644', dstMode: '100644', srcSha: 'a'.repeat(40), dstSha: 'b'.repeat(40), path: ALLOWLIST[0], origPath: null },
    { status: 'M', srcMode: '100644', dstMode: '100644', srcSha: 'a'.repeat(40), dstSha: 'b'.repeat(40), path: 'src/index.ts', origPath: null },
  ]), false)
})

test('classify exposes the allowlist exactly as specified', async (t) => {
  assert.deepEqual(ALLOWLIST, [
    'AGENT-HANDOFF.md',
    'PROGRESS.md',
    'docs/v1.0/CONFIGURATION-COVERAGE.md',
    'docs/v1.0/IMPLEMENTATION-TICKETS.md',
  ])
  assert.equal(typeof classify, 'function')
})

// ---------------------------------------------------------------------------
// Push events: every push to the development branch receives full verification
// without contacting the GitHub API at all.
// ---------------------------------------------------------------------------

test('push events always classify as full verification without API access', async (t) => {
  const scenario = buildScenario(t, { skipFeature: true })
  const result = spawnSync(process.execPath, [CLASSIFY_CLI], {
    cwd: scenario.work,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, CI_EVENT_NAME: 'push', CI_HEAD_SHA: scenario.head },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
  assert.match(result.stdout, /push events always receive full verification/)
})

test('push events fail closed when the event head does not match the checkout', async (t) => {
  const scenario = buildScenario(t, { skipFeature: true })
  const result = spawnSync(process.execPath, [CLASSIFY_CLI], {
    cwd: scenario.work,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, CI_EVENT_NAME: 'push', CI_HEAD_SHA: '0'.repeat(40) },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /inconsistent commit identity/)
})

test('unsupported event names fail closed', async (t) => {
  const scenario = buildScenario(t, { skipFeature: true })
  const result = spawnSync(process.execPath, [CLASSIFY_CLI], {
    cwd: scenario.work,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, CI_EVENT_NAME: 'schedule' },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unsupported event/)
})

// ---------------------------------------------------------------------------
// Pull-request classification: the documentation fast path and its boundaries.
// ---------------------------------------------------------------------------

test('an in-place allowlisted document edit classifies as docs', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', '# Progress\n\n## Progress\n\nUpdated.\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=docs/)
  assert.match(result.stdout, /files=\["PROGRESS.md"\]/)
})

test('in-place edits of all four allowlisted documents classify as docs', async (t) => {
  const scenario = buildScenario(t, {
    edits: ALLOWLIST.map((path) => edit(path, `${path} updated\n`)),
  })
  const api = await consistentApi(t, scenario, { files: [...ALLOWLIST] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=docs/)
})

test('mixed documentation and implementation changes classify as full', async (t) => {
  const scenario = buildScenario(t, {
    edits: [edit('PROGRESS.md', 'updated\n'), edit('src/index.ts', 'export const value = 2\n')],
  })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md', 'src/index.ts'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a non-allowlisted markdown document edit classifies as full', async (t) => {
  const scenario = buildScenario(t, {
    edits: [edit('docs/specs/new-topic.md', '# New topic spec\n')],
  })
  const api = await consistentApi(t, scenario, { files: ['docs/specs/new-topic.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a workflow file modification classifies as full', async (t) => {
  const scenario = buildScenario(t, {
    edits: [edit('.github/workflows/ci.yml', 'name: changed\n')],
  })
  const api = await consistentApi(t, scenario, { files: ['.github/workflows/ci.yml'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a rename of an allowlisted document (addition plus deletion) classifies as full', async (t) => {
  const scenario = buildScenario(t, {
    edits: [moveRename('PROGRESS.md', 'PROGRESS-OLD.md')],
  })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS-OLD.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a deletion of an allowlisted document classifies as full', async (t) => {
  const scenario = buildScenario(t, { edits: [remove('PROGRESS.md')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('an addition of a new allowlisted document classifies as full', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('docs/v1.0/EXTRA.md', '# Extra\n')] })
  const api = await consistentApi(t, scenario, { files: ['docs/v1.0/EXTRA.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a symlink addition classifies as full', async (t) => {
  const scenario = buildScenario(t, { edits: [addSymlink('docs/link.md')] })
  const api = await consistentApi(t, scenario, { files: ['docs/link.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('an executable mode change on an allowlisted document classifies as full', async (t) => {
  const scenario = buildScenario(t, { edits: [makeExecutable('PROGRESS.md')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

test('a type change (file to symlink) classifies as full', async (t) => {
  const scenario = buildScenario(t, { edits: [makeTypeChange('PROGRESS.md')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})

// ---------------------------------------------------------------------------
// Fail-closed anomalies: live PR identity, base history and merge state.
// ---------------------------------------------------------------------------

test('a missing required pull_request input fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario)
  const result = await runClassifier(scenario, api, { env: { CI_PR_NUMBER: '' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing required pull_request input CI_PR_NUMBER/)
})

test('a pull request head that moved past the event head fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { pull: standardPull(scenario, { head: 'e'.repeat(40) }) })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull request head is/)
})

test('a closed pull request fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { pull: standardPull(scenario, { state: 'closed' }) })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull request is closed, not open/)
})

test('a live base ref disagreement with the event fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { pull: standardPull(scenario, { baseRef: 'development' }) })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /does not match live base/)
})

test('a pull identity mismatch from the API fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { pull: standardPull(scenario, { number: 2 }) })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /pull identity mismatch/)
})

test('a stale or rewritten base fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario)
  const result = await runClassifier(scenario, api, { env: { CI_BASE_SHA: scenario.head } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /stale or rewritten base/)
})

test('an unresolvable target base ref fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { pull: standardPull(scenario, { baseRef: 'missing-branch' }) })
  const result = await runClassifier(scenario, api, { env: { CI_BASE_REF: 'missing-branch' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /rev-parse --verify/)
  assert.match(result.stderr, /missing-branch/)
})

test('an empty complete PR diff fails closed', async (t) => {
  const scenario = buildScenario(t, { skipFeature: true })
  gitOk(scenario.work, ['checkout', '-q', '-b', 'feature'])
  gitOk(scenario.work, ['push', '-q', 'origin', 'feature'])
  const empty = { root: scenario.root, work: scenario.work, head: gitOk(scenario.work, ['rev-parse', 'HEAD']), base: gitOk(scenario.work, ['rev-parse', 'origin/main']) }
  const api = await consistentApi(t, empty, { files: [] })
  const result = await runClassifier(empty, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /empty diff/)
})

test('unrelated histories fail closed', async (t) => {
  const scenario = buildScenario(t, {
    orphan: true,
    edits: [edit('PROGRESS.md', '# Progress\n\n## Progress\n\nBody.\n'), edit('package.json', '{}\n')],
  })
  const api = await consistentApi(t, scenario)
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /failed comparison: no merge base/)
})

test('a single-parent synthetic merge commit fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { parents: [scenario.base] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid synthetic merge commit: expected 2 parents/)
})

test('foreign or identical merge-commit parents fail closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const foreign = await consistentApi(t, scenario, { parents: [scenario.base, 'e'.repeat(40)] })
  assert.equal((await runClassifier(scenario, foreign)).status, 1)
  const identical = await consistentApi(t, scenario, { parents: [scenario.head, scenario.head] })
  const identicalResult = await runClassifier(scenario, identical)
  assert.equal(identicalResult.status, 1)
  assert.match(identicalResult.stderr, /invalid synthetic merge commit/)
})

test('a GitHub API file-list disagreement fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n'), edit('AGENT-HANDOFF.md', 'y\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /does not match GitHub's pull request file list/)
})

test('a merge conflict against the current base fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('src/index.ts', 'export const value = 2\n')] })
  gitOk(scenario.work, ['checkout', '-q', 'main'])
  writeFileSync(join(scenario.work, 'src/index.ts'), 'export const value = 3\n')
  gitOk(scenario.work, ['add', '-A'])
  gitOk(scenario.work, ['commit', '-qm', 'base moves on'])
  gitOk(scenario.work, ['push', '-q', 'origin', 'main'])
  gitOk(scenario.work, ['checkout', '-q', 'feature'])
  const updated = { ...scenario, base: gitOk(scenario.work, ['rev-parse', 'origin/main']) }
  const api = await consistentApi(t, updated, { files: ['src/index.ts'] })
  const result = await runClassifier(updated, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /current-base compatibility failed/)
})

// ---------------------------------------------------------------------------
// GitHub API resilience: fail closed on client errors, server errors and
// unreachable endpoints, with bounded retries for transient failures only.
// ---------------------------------------------------------------------------

test('a GitHub API 404 fails closed immediately', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await startApiMock(t, { failWith: { status: 404 } })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /returned 404 \(fail closed\)/)
})

test('a GitHub API 5xx fails closed after bounded retries', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await startApiMock(t, { failWith: { status: 500 }, trackRequests: true })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /unreachable after retries: HTTP 500/)
  assert.ok(api.requests.length >= 3, `expected at least 3 attempts, saw ${api.requests.length}`)
})

// ---------------------------------------------------------------------------
// Documentation-job re-verification: CI_EXPECT_MODE and CI_EXPECT_FILES arrive
// through environment variables, never command-line interpolation.
// ---------------------------------------------------------------------------

test('re-verification passes when the expected mode matches', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'docs' } })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /re-verification of the classification mode passed/)
})

test('an expected-mode mismatch exits non-zero', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'full' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /re-verification mismatch: expected mode full, computed docs/)
})

test('re-verification passes when the expected file list matches and fails on mismatch', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const pass = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'docs', CI_EXPECT_FILES: '["PROGRESS.md"]' } })
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /re-verification of the changed-file list passed/)
  const fail = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'docs', CI_EXPECT_FILES: '["AGENT-HANDOFF.md"]' } })
  assert.equal(fail.status, 1)
  assert.match(fail.stderr, /re-verification mismatch: expected files/)
})

test('a malformed expected mode or file list fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const badMode = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'fast' } })
  assert.equal(badMode.status, 1)
  assert.match(badMode.stderr, /CI_EXPECT_MODE must be "full" or "docs"/)
  const badFiles = await runClassifier(scenario, api, { env: { CI_EXPECT_FILES: 'not-json' } })
  assert.equal(badFiles.status, 1)
  assert.match(badFiles.stderr, /CI_EXPECT_FILES is not valid JSON/)
  const nonArray = await runClassifier(scenario, api, { env: { CI_EXPECT_FILES: '{"a":1}' } })
  assert.equal(nonArray.status, 1)
  assert.match(nonArray.stderr, /CI_EXPECT_FILES must be a non-empty JSON array/)
})

test('expected file lists containing shell metacharacters are data, never commands', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const payload = '["PROGRESS.md $(rm -rf /) ; echo pwned"]'
  const result = await runClassifier(scenario, api, { env: { CI_EXPECT_MODE: 'docs', CI_EXPECT_FILES: payload } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /re-verification mismatch: expected files/)
  const marker = join(scenario.work, 'pwned')
  assert.equal(existsSync(marker), false, 'the metacharacter payload must never be executed')
})

// ---------------------------------------------------------------------------
// Exact-head and exact-base identity (P1-2/P1-3) and synthetic merge tree
// validation (P2-1).
// ---------------------------------------------------------------------------

test('classification emits the validated immutable head and base as outputs', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'updated\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const output = join(scenario.root, 'outputs.txt')
  const result = await runClassifier(scenario, api, { env: { GITHUB_OUTPUT: output } })
  assert.equal(result.status, 0, result.stderr)
  const written = readFileSync(output, 'utf8')
  assert.equal(written, `mode=docs\nfiles=["PROGRESS.md"]\nhead=${scenario.head}\nbase=${scenario.base}\n`)
})

test('an event base that is an ancestor of, but not equal to, the current tip fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  // The target base advances after the event was created. The live pull still
  // reports the event base (the API view is from event time), but the fetched
  // target-branch tip has moved: the event base is an ancestor of, not equal
  // to, the authoritative tip, which must no longer be accepted.
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const before = await runClassifier(scenario, api)
  assert.equal(before.status, 0)
  gitOk(scenario.work, ['checkout', '-q', 'main'])
  writeFileSync(join(scenario.work, 'package.json'), '{ "name": "test", "private": true, "moved": 1 }\n')
  gitOk(scenario.work, ['add', '-A'])
  gitOk(scenario.work, ['commit', '-qm', 'base advances'])
  gitOk(scenario.work, ['push', '-q', 'origin', 'main'])
  gitOk(scenario.work, ['checkout', '-q', 'feature'])
  const advancedResult = await runClassifier(scenario, api)
  assert.equal(advancedResult.status, 1)
  assert.match(advancedResult.stderr, /stale or rewritten base: event base/)
})

test('a live pull base that advanced past the event base fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const liveBase = 'e'.repeat(40)
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'], pull: standardPull(scenario, { base: liveBase }) })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /stale or rewritten base: live pull base/)
})

test('an event head that does not exist as a commit object fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api, { env: { CI_HEAD_SHA: '0'.repeat(40) } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing ref: event head .* does not exist as a commit object/)
})

test('a malformed commit identity input fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier(scenario, api, { env: { CI_HEAD_SHA: 'not-a-sha' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /malformed commit identity input/)
})

test('a synthetic merge commit with a mismatching tree fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  // Serve the base tree instead of the expected merge-result tree.
  const wrongTree = gitOk(scenario.work, ['rev-parse', `${scenario.base}^{tree}`])
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'], tree: wrongTree })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid synthetic merge commit: tree .* does not match the expected merge result tree/)
})

test('a synthetic merge commit without a tree id fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const api = await startApiMock(t, {
    pull: standardPull(scenario),
    files: ['PROGRESS.md'],
    commits: { [`${'f'.repeat(40)}`]: { parents: [scenario.base, scenario.head], tree: 'malformed' } },
  })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid synthetic merge commit: missing or malformed tree object id/)
})

test('an octopus synthetic merge commit fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'x\n')] })
  const tree = gitOk(scenario.work, ['rev-parse', `${scenario.head}^{tree}`])
  const api = await consistentApi(t, scenario, {
    files: ['PROGRESS.md'],
    parents: [scenario.base, scenario.head, 'd'.repeat(40)],
    tree,
  })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid synthetic merge commit: expected 2 parents/)
})

test('a diverged head with a consistent synthetic merge tree classifies as docs', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', '# Progress\n\n## Progress\n\nUpdated.\n')] })
  // The target base advances after the feature branched: the synthetic merge
  // is a real merge whose tree is the deterministic merge-tree result.
  gitOk(scenario.work, ['checkout', '-q', 'main'])
  writeFileSync(join(scenario.work, 'package.json'), '{ "name": "test", "private": true, "moved": 2 }\n')
  gitOk(scenario.work, ['add', '-A'])
  gitOk(scenario.work, ['commit', '-qm', 'base advances'])
  gitOk(scenario.work, ['push', '-q', 'origin', 'main'])
  gitOk(scenario.work, ['checkout', '-q', 'feature'])
  const newTip = gitOk(scenario.work, ['rev-parse', 'origin/main'])
  const mergeResult = spawnSync('git', ['merge-tree', '--write-tree', newTip, scenario.head], { cwd: scenario.work, encoding: 'utf8' })
  assert.equal(mergeResult.status, 0)
  const tree = mergeResult.stdout.trim().split('\n')[0]
  const diverged = { ...scenario, base: newTip }
  const api = await consistentApi(t, diverged, {
    files: ['PROGRESS.md'],
    parents: [newTip, scenario.head],
    tree,
    baseTip: newTip,
  })
  const result = await runClassifier(diverged, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=docs/)
})

test('a diverged head with a head-tree synthetic merge commit fails closed', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', '# Progress\n\n## Progress\n\nUpdated.\n')] })
  gitOk(scenario.work, ['checkout', '-q', 'main'])
  writeFileSync(join(scenario.work, 'package.json'), '{ "name": "test", "private": true, "moved": 3 }\n')
  gitOk(scenario.work, ['add', '-A'])
  gitOk(scenario.work, ['commit', '-qm', 'base advances'])
  gitOk(scenario.work, ['push', '-q', 'origin', 'main'])
  gitOk(scenario.work, ['checkout', '-q', 'feature'])
  const newTip = gitOk(scenario.work, ['rev-parse', 'origin/main'])
  const wrongTree = gitOk(scenario.work, ['rev-parse', `${scenario.head}^{tree}`])
  const diverged = { ...scenario, base: newTip }
  const api = await consistentApi(t, diverged, {
    files: ['PROGRESS.md'],
    parents: [newTip, scenario.head],
    tree: wrongTree,
    baseTip: newTip,
  })
  const result = await runClassifier(diverged, api)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /does not match the expected merge result tree/)
})

// ---------------------------------------------------------------------------
// Trust boundary (P1-4): classification runs from the trusted base checkout
// using only the fetched head object, and pull-request modifications of the
// classification tools themselves classify as full verification.
// ---------------------------------------------------------------------------

test('classification runs from the target-base checkout using only the fetched head object', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('PROGRESS.md', 'updated\n')] })
  // A separate clone sitting on the base branch, exactly like the CI job: the
  // working tree is the trusted base; the head arrives as a fetched object.
  const baseWork = join(scenario.root, 'base-work')
  gitOk(scenario.root, ['clone', '-q', scenario.origin, baseWork])
  gitOk(baseWork, ['config', 'user.email', 't@example.com'])
  gitOk(baseWork, ['config', 'user.name', 'Test'])
  gitOk(baseWork, ['checkout', '-q', 'main'])
  gitOk(baseWork, ['fetch', '-q', '--no-tags', scenario.origin, scenario.head])
  const api = await consistentApi(t, scenario, { files: ['PROGRESS.md'] })
  const result = await runClassifier({ ...scenario, work: baseWork }, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=docs/)
  assert.match(result.stdout, new RegExp(`head=${scenario.head}`))
})

test('pull-request modifications of the classification tools classify as full', async (t) => {
  const scenario = buildScenario(t, { edits: [edit('scripts/ci-classify.mjs', 'export const tampered = true\n'), edit('scripts/verify-documentation.mjs', 'export const tampered = true\n'), edit('scripts/ci-gate.mjs', 'export const tampered = true\n'), edit('scripts/ci-lib.mjs', 'export const tampered = true\n')] })
  const api = await consistentApi(t, scenario, {
    files: ['scripts/ci-classify.mjs', 'scripts/verify-documentation.mjs', 'scripts/ci-gate.mjs', 'scripts/ci-lib.mjs'],
  })
  const result = await runClassifier(scenario, api)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /decision mode=full/)
})
