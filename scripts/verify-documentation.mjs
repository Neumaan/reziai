#!/usr/bin/env node
// Verifies tracking-document consistency for documentation fast-path changes.
//
// Fail-closed contract: any anomaly — missing or unresolvable refs, failed
// comparisons, unparseable inputs, files outside the documentation allowlist,
// a changed file missing from the working tree, or newly broken tracking
// links/anchors — exits non-zero with a `verify-documentation:` diagnostic.
// The safe outcome of an anomaly is always "stop".
//
// Checks performed for the head state of every fast-path file:
//  - Outbound links: every repository-internal markdown link must resolve to an
//    existing file and, for `.md` targets carrying a fragment, to an existing
//    heading anchor (GitHub anchor algorithm approximation).
//  - Inbound anchors: every other repository markdown file that links into a
//    changed file with a fragment must still find that anchor.
//
// Breakage that already exists at the merge base of the current target base and
// the head is pre-existing: it is tolerated and reported. Only breakage that the
// reviewed change introduces fails. The classification itself is re-verified
// separately by `ci-classify.mjs --expect-mode/--expect-files` before this runs.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

export const ALLOWLIST = [
  'AGENT-HANDOFF.md',
  'PROGRESS.md',
  'docs/v1.0/CONFIGURATION-COVERAGE.md',
  'docs/v1.0/IMPLEMENTATION-TICKETS.md',
]

const MARKDOWN_LINK = /\]\(([^)]+)\)/g
const EXCLUDED_DIRS = new Set(['.git', 'node_modules'])

export class VerificationError extends Error {
  constructor(message) {
    super(message)
    this.name = 'VerificationError'
  }
}

function fail(message) {
  throw new VerificationError(message)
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

// GitHub anchor algorithm approximation, validated against the repository's
// tracking corpus: lowercase, keep letters and digits (Unicode-aware, so CJK
// text is preserved), keep `-` and `_`, turn spaces into dashes, drop the
// remaining punctuation (em and en dashes included), and suffix duplicate
// headings with a numeric counter.
export function githubSlug(headingText) {
  const text = headingText.trim().toLowerCase()
  let out = ''
  for (const ch of text) {
    if (/[\p{L}\p{N}]/u.test(ch) || ch === '-' || ch === '_') {
      out += ch
    } else if (ch === ' ') {
      out += '-'
    }
  }
  return out
}

// Link anchors of a markdown document: GitHub heading slugs plus explicit
// HTML anchor ids (`<a id="..."></a>`), which the repository's coverage matrix
// uses for its row anchors. Fenced code blocks are skipped for headings and
// duplicate headings gain GitHub's numeric suffixes.
export function headingsOf(text) {
  const ids = {}
  const result = new Set()
  let inCode = false
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    for (const anchor of line.matchAll(/<a\b[^>]*\bid="([^"]+)"[^>]*>/g)) {
      result.add(anchor[1])
    }
    const match = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (match) {
      let slug = githubSlug(match[2])
      if (Object.prototype.hasOwnProperty.call(ids, slug)) {
        ids[slug] += 1
        slug = `${slug}-${ids[slug]}`
      } else {
        ids[slug] = 0
      }
      result.add(slug)
    }
  }
  return result
}

export function extractLinks(text) {
  const links = []
  for (const match of text.matchAll(MARKDOWN_LINK)) links.push(match[1])
  return links
}

// External URLs, mailto targets, pure fragments and empty targets are not
// repository-internal links.
export function isInternalTarget(target) {
  return target !== '' && !/^(?:https?:|mailto:|#)/.test(target)
}

// Resolves a raw markdown link target. Returns { path, fragment } where `path`
// is an absolute normalized repository path and `fragment` is the decoded
// anchor or null. Absolute link paths resolve from the repository root, other
// paths from the directory of the file containing the link.
export function resolveTarget(raw, file, repoRoot) {
  const hashIndex = raw.indexOf('#')
  const pathPart = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).replaceAll('%20', ' ')
  const fragment = hashIndex === -1 ? null : raw.slice(hashIndex + 1).replaceAll('%20', ' ')
  if (pathPart !== '' && isAbsolute(pathPart)) {
    return { path: normalize(join(repoRoot, pathPart)), fragment }
  }
  const baseDir = dirname(join(repoRoot, file))
  return { path: normalize(resolve(baseDir, pathPart === '' ? '.' : pathPart)), fragment }
}

function toPosix(path, repoRoot) {
  return path.slice(repoRoot.length + 1).replaceAll('\\', '/')
}

// Broken-link reason for one resolved target inside one repository state, or
// null when the target resolves. `state` supplies `has(path)`,
// `isFile(path)` and `readMarkdown(path)`.
function brokenReason(target, state) {
  if (!state.has(target.path)) return 'missing-file'
  if (target.fragment !== null && state.isFile(target.path)) {
    const relative = toPosix(target.path, state.repoRoot)
    if (relative.endsWith('.md')) {
      const headings = headingsOf(state.readMarkdown(target.path))
      if (!headings.has(target.fragment)) return 'missing-anchor'
    }
  }
  return null
}

// A repository state: the head working tree or the merge-base snapshot.
function headState(repoRoot) {
  return {
    repoRoot,
    has: (path) => existsSync(path),
    isFile: (path) => statSync(path).isFile(),
    readMarkdown: (path) => readFileSync(path, 'utf8'),
  }
}

function baseState(repoRoot, mergeBase) {
  return {
    repoRoot,
    has: (path) =>
      spawnSync('git', ['cat-file', '-e', `${mergeBase}:${toPosix(path, repoRoot)}`]).status === 0,
    isFile: (path) => {
      const kind = spawnSync('git', ['cat-file', '-t', `${mergeBase}:${toPosix(path, repoRoot)}`])
      return kind.status === 0 && kind.stdout.toString('utf8').trim() === 'blob'
    },
    readMarkdown: (path) =>
      runGit(['show', `${mergeBase}:${toPosix(path, repoRoot)}`]).toString('utf8'),
  }
}

function collectRepositoryMarkdown(repoRoot, current = '.') {
  const entries = []
  const absolute = join(repoRoot, current)
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue
      entries.push(...collectRepositoryMarkdown(repoRoot, join(current, entry.name)))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      entries.push(join(current, entry.name).replaceAll('\\', '/'))
    }
  }
  return entries
}

export async function main(argv) {
  try {
    return await runChecks(argv)
  } catch (error) {
    console.error(`verify-documentation: ${error instanceof VerificationError ? error.message : `unexpected failure: ${error?.stack ?? error}`}`)
    return 1
  }
}

async function runChecks(argv) {
  const filesIndex = argv.indexOf('--files')
  if (filesIndex === -1) {
    fail('missing required --files <json-array> input (fail closed)')
  }
  let files
  try {
    files = JSON.parse(argv[filesIndex + 1])
  } catch (error) {
    fail(`--files input is not valid JSON: ${error.message}`)
  }
  if (!Array.isArray(files) || files.length === 0) {
    fail('--files input must be a non-empty JSON array of changed files (fail closed)')
  }
  for (const file of files) {
    if (typeof file !== 'string' || !ALLOWLIST.includes(file)) {
      fail(`--files entry ${JSON.stringify(file)} is not an allowlisted tracking document (fail closed)`)
    }
  }

  const env = process.env
  const baseRef = env.CI_BASE_REF ?? ''
  if (baseRef === '') {
    fail('missing required CI_BASE_REF input (fail closed)')
  }
  const git = (args) => runGit(args)

  const head = git(['rev-parse', 'HEAD']).toString('utf8').trim()
  const baseTipResult = spawnSync('git', ['rev-parse', '--verify', `refs/remotes/origin/${baseRef}^{commit}`])
  if (baseTipResult.status !== 0) {
    fail(`missing ref: target base ${baseRef} could not be resolved (fail closed)`)
  }
  const baseTip = baseTipResult.stdout.toString('utf8').trim()
  const mergeBaseResult = spawnSync('git', ['merge-base', baseTip, head])
  if (mergeBaseResult.status !== 0) {
    fail(`failed comparison: no merge base between ${baseTip} and ${head} (fail closed)`)
  }
  const mergeBase = mergeBaseResult.stdout.toString('utf8').trim()
  if (mergeBase === '') {
    fail('failed comparison: merge base resolved to an empty commit id (fail closed)')
  }

  const repoRoot = process.cwd()
  const headS = headState(repoRoot)
  const baseS = baseState(repoRoot, mergeBase)

  console.log(`verify-documentation: checking ${files.length} changed tracking document(s) at head ${head.slice(0, 12)} against ${baseRef} merge base ${mergeBase.slice(0, 12)}`)

  let tolerated = 0
  let newlyBroken = 0

  // Outbound links of the changed documents, head state versus base state.
  for (const file of files) {
    const headPath = join(repoRoot, file)
    if (!existsSync(headPath)) {
      fail(`changed file ${file} is missing from the working tree (fail closed)`)
    }
    const baseTextResult = spawnSync('git', ['cat-file', '-e', `${mergeBase}:${file}`])
    if (baseTextResult.status !== 0) {
      fail(`changed file ${file} does not exist at the merge base ${mergeBase} (fail closed)`)
    }
    const baseText = runGit(['show', `${mergeBase}:${file}`]).toString('utf8')

    const headReasons = new Map()
    for (const raw of extractLinks(readFileSync(headPath, 'utf8'))) {
      if (!isInternalTarget(raw)) continue
      const target = resolveTarget(raw, file, repoRoot)
      const key = `${target.path}#${target.fragment ?? ''}`
      if (!headReasons.has(key)) headReasons.set(key, brokenReason(target, headS))
    }
    const baseReasons = new Map()
    for (const raw of extractLinks(baseText)) {
      if (!isInternalTarget(raw)) continue
      const target = resolveTarget(raw, file, repoRoot)
      const key = `${target.path}#${target.fragment ?? ''}`
      if (!baseReasons.has(key)) baseReasons.set(key, brokenReason(target, baseS))
    }
    for (const [key, reason] of headReasons) {
      if (reason === null) continue
      const target = key.slice(0, key.lastIndexOf('#'))
      const fragment = key.slice(key.lastIndexOf('#') + 1)
      const shown = `${toPosix(target, repoRoot)}${fragment === '' ? '' : `#${fragment}`}`
      if (baseReasons.get(key)) {
        tolerated += 1
        console.log(`verify-documentation: ${file}: pre-existing broken link tolerated and reported: ${shown} (${reason})`)
      } else {
        newlyBroken += 1
        console.error(`verify-documentation: ${file}: newly broken link: ${shown} (${reason})`)
      }
    }
  }

  // Inbound anchors: unchanged repository markdown files linking into the
  // changed documents. Fragments that the change removed fail; anchors that were
  // already missing at the merge base are tolerated pre-existing breakage.
  const changedSet = new Set(files)
  for (const other of collectRepositoryMarkdown(repoRoot)) {
    if (changedSet.has(other)) continue
    const text = readFileSync(join(repoRoot, other), 'utf8')
    for (const raw of extractLinks(text)) {
      if (!isInternalTarget(raw) || !raw.includes('#')) continue
      const target = resolveTarget(raw, other, repoRoot)
      const relative = toPosix(target.path, repoRoot)
      if (!changedSet.has(relative) || target.fragment === null) continue
      const headReason = brokenReason(target, headS)
      if (headReason === null) continue
      const baseReason = brokenReason(target, baseS)
      if (baseReason !== null) {
        tolerated += 1
        console.log(`verify-documentation: ${other}: pre-existing broken link into ${relative}#${target.fragment} tolerated and reported (${baseReason})`)
      } else {
        newlyBroken += 1
        console.error(`verify-documentation: ${other}: newly broken link into ${relative}#${target.fragment}: anchor removed by this change`)
      }
    }
  }

  console.log(`verify-documentation: summary: ${files.length} document(s) checked, ${tolerated} pre-existing broken link(s) tolerated, ${newlyBroken} newly broken`)
  if (newlyBroken > 0) {
    console.error(`verify-documentation: ${newlyBroken} newly broken tracking link(s) — failing closed`)
    return 1
  }
  return 0
}

if (process.argv[1] && process.argv[1].endsWith('verify-documentation.mjs')) {
  const code = await main(process.argv.slice(2))
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code))
  })
}
