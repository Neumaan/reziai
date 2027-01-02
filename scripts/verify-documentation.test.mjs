import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import {
  ALLOWLIST,
  extractLinks,
  githubSlug,
  headingsOf,
  isInternalTarget,
  resolveTarget,
} from './verify-documentation.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const VERIFY_CLI = join(HERE, 'verify-documentation.mjs')

function gitOk(cwd, args) {
  const result = spawnSync('git', ['-c', 'advice.detachedHead=false', ...args], { cwd, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

const BASE_CORPUS = {
  'AGENT-HANDOFF.md': '# Agent handoff\n\nSee [progress](PROGRESS.md#progress) and [coverage](docs/v1.0/CONFIGURATION-COVERAGE.md#coverage-matrix).\n\n## Handoff Notes\n',
  'PROGRESS.md': '# Progress\n\n## Progress\n\nBody.\n\n### Duplicate Heading\n\nText.\n\n### Duplicate Heading\n\nMore.\n',
  'docs/v1.0/CONFIGURATION-COVERAGE.md': '# Coverage\n\n## Coverage Matrix\n\nBody.\n',
  'docs/v1.0/IMPLEMENTATION-TICKETS.md': '# Tickets\n\n## Implementation Progress\n\nBody.\n',
  'docs/with space.md': '# With Space\n\n## Space Heading\n\nBody.\n',
  'OTHER.md': '# Other\n\nSee [handoff notes](AGENT-HANDOFF.md#handoff-notes).\n',
  'docs/deep/linker.md': '# Linker\n\nSee [root file](../../OTHER.md).\n',
}

// A scenario repository on `feature` whose `refs/remotes/origin/main` points at
// the base commit, exactly like the CI checkout provides.
function buildDocsScenario(t, { corpus = BASE_CORPUS, edits = {} } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'verify-doc-'))
  t.after(() => rmSync(work, { recursive: true, force: true }))
  gitOk(work, ['init', '-q', '--initial-branch=main', '.'])
  gitOk(work, ['config', 'user.email', 't@example.com'])
  gitOk(work, ['config', 'user.name', 'T'])
  for (const [path, content] of Object.entries(corpus)) {
    const target = join(work, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  gitOk(work, ['add', '-A'])
  gitOk(work, ['commit', '-qm', 'base'])
  gitOk(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])
  gitOk(work, ['checkout', '-q', '-b', 'feature'])
  for (const [path, content] of Object.entries(edits)) {
    const target = join(work, path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  gitOk(work, ['add', '-A'])
  gitOk(work, ['commit', '-qm', 'change'])
  return { work, changed: Object.keys(edits), head: gitOk(work, ['rev-parse', 'HEAD']) }
}

// The verifier receives every input through environment variables and reads
// both the classified head and the merge base through git object access; the
// working tree itself is never consulted.
function runVerify(scenario, { files, env = {} } = {}) {
  return spawnSync(process.execPath, [VERIFY_CLI], {
    cwd: scenario.work,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      CI_BASE_REF: 'main',
      CI_FILES: JSON.stringify(files ?? scenario.changed),
      CI_HEAD_SHA: scenario.head,
      ...env,
    },
  })
}

// ---------------------------------------------------------------------------
// Unit coverage: anchor algorithm, link extraction and target resolution.
// ---------------------------------------------------------------------------

test('githubSlug approximates the GitHub anchor algorithm', () => {
  assert.equal(githubSlug('Coverage Matrix'), 'coverage-matrix')
  assert.equal(githubSlug('What is new? (v1.2)'), 'what-is-new-v12')
  assert.equal(githubSlug('Config_check - 2026'), 'config_check---2026')
  assert.equal(githubSlug('Admission — settlement'), 'admission--settlement')
  assert.equal(githubSlug('Findings 2–7 focused review'), 'findings-27-focused-review')
  assert.equal(githubSlug('配置覆盖率'), '配置覆盖率')
})

test('headingsOf collects explicit HTML anchor ids alongside heading slugs', () => {
  const text = [
    'Row anchor <a id="rs-005"></a> and <a data-x="1" id="rs-006"></a>.',
    '```',
    '<a id="ghost"></a>',
    '```',
    '## Real Heading',
  ].join('\n')
  const anchors = headingsOf(text)
  assert.ok(anchors.has('rs-005'))
  assert.ok(anchors.has('rs-006'))
  assert.ok(anchors.has('real-heading'))
  assert.ok(!anchors.has('ghost'), 'fenced anchors must not count')
})

test('headingsOf counts duplicates with numeric suffixes and skips fenced code', () => {
  const text = [
    '# Title',
    '```',
    '## Ghost In Fence',
    '```',
    '### Duplicate Heading',
    '### Duplicate Heading',
    'Trailing text ## Not A Heading',
    '###### Deep ## closing # hashes ###',
  ].join('\n')
  const headings = headingsOf(text)
  assert.ok(headings.has('title'))
  assert.ok(!headings.has('ghost-in-fence'), 'fenced headings must not count')
  assert.ok(headings.has('duplicate-heading'))
  assert.ok(headings.has('duplicate-heading-1'))
  assert.ok(!headings.has('duplicate-heading-2'))
  assert.ok(headings.has('deep--closing--hashes'))
  assert.ok(!headings.has('not-a-heading'))
})

test('extractLinks collects markdown link targets and filters external ones', () => {
  const links = extractLinks('A [b](B.md#c) and [d](https://x.test/d) plus ![img](img.png) and [e](mailto:a@b.c) and [f](#frag)')
  assert.deepEqual(links, ['B.md#c', 'https://x.test/d', 'img.png', 'mailto:a@b.c', '#frag'])
  assert.ok(isInternalTarget('B.md#c'))
  assert.ok(isInternalTarget('img.png'))
  assert.ok(!isInternalTarget('https://x.test/d'))
  assert.ok(!isInternalTarget('http://x.test/d'))
  assert.ok(!isInternalTarget('mailto:a@b.c'))
  assert.ok(!isInternalTarget('#frag'))
  assert.ok(!isInternalTarget(''))
})

test('resolveTarget resolves relative, absolute and percent-encoded targets', () => {
  const root = '/repo'
  const relative = resolveTarget('docs/deep/../../OTHER.md#anchor', 'docs/v1.0/FILE.md', root)
  assert.equal(relative.path, '/repo/docs/v1.0/OTHER.md')
  assert.equal(relative.fragment, 'anchor')
  const absolute = resolveTarget('/PROGRESS.md', 'docs/x/FILE.md', root)
  assert.equal(absolute.path, '/repo/PROGRESS.md')
  assert.equal(absolute.fragment, null)
  const encoded = resolveTarget('with%20space.md#space%20heading', 'docs/FILE.md', root)
  assert.equal(encoded.path, '/repo/docs/with space.md')
  assert.equal(encoded.fragment, 'space heading')
})

test('the allowlist matches the classified fast-path documents', () => {
  assert.deepEqual(ALLOWLIST, [
    'AGENT-HANDOFF.md',
    'PROGRESS.md',
    'docs/v1.0/CONFIGURATION-COVERAGE.md',
    'docs/v1.0/IMPLEMENTATION-TICKETS.md',
  ])
})

// ---------------------------------------------------------------------------
// Integration: the documentation gate over a realistic tracking corpus.
// ---------------------------------------------------------------------------

test('a clean documentation edit passes and prints the summary', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [notes](AGENT-HANDOFF.md#handoff-notes).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /summary: 1 document\(s\) checked, 0 pre-existing broken link\(s\) tolerated, 0 newly broken/)
})

test('a newly broken outbound file link fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [gone](GONE.md).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /PROGRESS\.md: newly broken link: GONE\.md \(missing-file\)/)
})

test('a newly broken outbound anchor fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [ghost](AGENT-HANDOFF.md#nonexistent).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /newly broken link: AGENT-HANDOFF\.md#nonexistent \(missing-anchor\)/)
})

test('pre-existing outbound breakage is tolerated and reported', async (t) => {
  const scenario = buildDocsScenario(t, {
    corpus: { ...BASE_CORPUS, 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nStale [old](MISSING.md) kept.\n` },
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nStale [old](MISSING.md) kept.\nFresh content.\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /pre-existing broken link tolerated and reported: MISSING\.md/)
  assert.match(result.stdout, /1 pre-existing broken link\(s\) tolerated/)
})

test('an anchor removed by another changed document in the same pull request fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: {
      'AGENT-HANDOFF.md': '# Agent handoff\n\nSee [progress](PROGRESS.md#progress).\n\nThe section is gone.\n',
      'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [notes](AGENT-HANDOFF.md#handoff-notes).\n`,
    },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /newly broken link: AGENT-HANDOFF\.md#handoff-notes/)
})

test('a removed inbound anchor from an unchanged repository document fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'AGENT-HANDOFF.md': '# Agent handoff\n\nSee [progress](PROGRESS.md#progress).\n\nNo notes here.\n' },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /OTHER\.md: newly broken link into AGENT-HANDOFF\.md#handoff-notes/)
})

test('an inbound anchor that was already broken at the base is tolerated', async (t) => {
  const scenario = buildDocsScenario(t, {
    corpus: { ...BASE_CORPUS, 'OTHER.md': '# Other\n\nSee [missing](PROGRESS.md#never-existed).\n' },
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nFresh content.\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /OTHER\.md: pre-existing broken link into PROGRESS\.md#never-existed/)
})

test('external, mailto and fragment links are ignored', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\n[web](https://example.com/a) [mail](mailto:a@b.c) [frag](#local)\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
})

test('percent-encoded paths and anchors resolve against real files', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [space](docs/with%20space.md#space-heading).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
})

test('duplicate headings are reachable through their numeric anchor suffixes', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nFirst [one](#duplicate-heading) and second [two](#duplicate-heading-1).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
})

test('a heading that only exists inside a fenced code block is not an anchor', async (t) => {
  const scenario = buildDocsScenario(t, {
    corpus: { ...BASE_CORPUS, 'AGENT-HANDOFF.md': '# Agent handoff\n\n```\n## Ghost Heading\n```\n\n## Handoff Notes\n' },
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [ghost](AGENT-HANDOFF.md#ghost-heading).\n` },
  })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /newly broken link: AGENT-HANDOFF\.md#ghost-heading \(missing-anchor\)/)
})

test('a missing CI_FILES input fails closed', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nRefreshed.\n` } })
  const result = runVerify(scenario, { env: { CI_FILES: '' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing required CI_FILES/)
})

test('an invalid CI_FILES JSON payload fails closed', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nRefreshed.\n` } })
  const result = runVerify(scenario, { env: { CI_FILES: 'not-json' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /CI_FILES is not valid JSON/)
})

test('a CI_FILES payload that is not a JSON array of strings fails closed', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nRefreshed.\n` } })
  const object = runVerify(scenario, { env: { CI_FILES: '{"a":1}' } })
  assert.equal(object.status, 1)
  assert.match(object.stderr, /CI_FILES must be a non-empty JSON array/)
  const nonStrings = runVerify(scenario, { env: { CI_FILES: '[["PROGRESS.md"]]'} })
  assert.equal(nonStrings.status, 1)
  assert.match(nonStrings.stderr, /CI_FILES must contain only strings/)
})

test('CI_FILES payloads with shell metacharacters are data, never commands', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nRefreshed.\n` } })
  const result = runVerify(scenario, { env: { CI_FILES: '["PROGRESS.md $(rm -rf /) ; echo pwned"]' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not an allowlisted tracking document/)
  const marker = join(scenario.work, 'pwned')
  assert.equal(existsSync(marker), false, 'the metacharacter payload must never be executed')
})

test('a missing, malformed or unknown CI_HEAD_SHA fails closed', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nFresh.\n` } })
  const missing = runVerify(scenario, { env: { CI_HEAD_SHA: '' } })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /missing required CI_HEAD_SHA/)
  const malformed = runVerify(scenario, { env: { CI_HEAD_SHA: 'not-a-sha' } })
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /CI_HEAD_SHA must be a full commit object id/)
  const unknown = runVerify(scenario, { env: { CI_HEAD_SHA: '0'.repeat(64) } })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /failed comparison/)
})

test('verification reads the classified head through git objects, not the working tree', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nSee [notes](AGENT-HANDOFF.md#handoff-notes).\n` } })
  // A dirtied working tree carrying a broken link must not influence the
  // verdict: the classified head commit is the only source of truth.
  writeFileSync(join(scenario.work, 'PROGRESS.md'), '# Dirtied\n\nSee [gone](GONE.md).\n')
  gitOk(scenario.work, ['checkout', '-q', '--detach', 'HEAD'])
  const result = runVerify(scenario)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /summary: 1 document\(s\) checked, 0 pre-existing broken link\(s\) tolerated, 0 newly broken/)
})

test('a CI_FILES entry outside the allowlist fails closed', async (t) => {
  const scenario = buildDocsScenario(t, { edits: { 'OTHER.md': `${BASE_CORPUS['OTHER.md']}\nExtra.\n` } })
  const result = runVerify(scenario)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not an allowlisted tracking document/)
})

test('an unresolvable target base ref fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nFresh.\n` },
  })
  const result = runVerify(scenario, { env: { CI_BASE_REF: 'missing-branch' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /target base missing-branch could not be resolved/)
})

test('a missing CI_BASE_REF input fails closed', async (t) => {
  const scenario = buildDocsScenario(t, {
    edits: { 'PROGRESS.md': `${BASE_CORPUS['PROGRESS.md']}\nFresh.\n` },
  })
  const result = runVerify(scenario, { env: { CI_BASE_REF: '' } })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing required CI_BASE_REF/)
})
