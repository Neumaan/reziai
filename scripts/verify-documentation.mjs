#!/usr/bin/env node
// Verifies tracking-document consistency for documentation fast-path changes.
//
// Trust model (P1-4): the workflow checks out the TARGET BASE branch and runs
// this script from that trusted working tree. The exact classified head commit
// arrives as an immutable object id (CI_HEAD_SHA) that the workflow fetched;
// every file it examines is read from the commit graph via git object access,
// never from a working tree. Pull-request content under verification can
// therefore never supply the verification logic.
//
// Fail-closed contract: any anomaly — missing or unresolvable refs, failed
// comparisons, unparseable inputs, files outside the documentation allowlist,
// a changed file missing from the classified head, or newly broken tracking
// links/anchors — exits non-zero with a `verify-documentation:` diagnostic.
// The safe outcome of an anomaly is always "stop".
//
// Checks performed for the classified head state of every fast-path file:
//  - Outbound links: every repository-internal markdown link must resolve to an
//    existing file and, for `.md` targets carrying a fragment, to an existing
//    heading anchor (GitHub anchor algorithm approximation).
//  - Inbound anchors: every other repository markdown file that links into a
//    changed file with a fragment must still find that anchor.
//
// Breakage that already exists at the merge base of the current target base and
// the classified head is pre-existing: it is tolerated and reported. Only
// breakage that the reviewed change introduces fails. The classification itself
// is re-verified separately by ci-classify.mjs with CI_EXPECT_MODE/CI_EXPECT_FILES
// before this runs.

import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

import { ALLOWLIST, CiError, isValidObjectSha, parseStringArrayEnv, runGit } from './ci-lib.mjs'

export { ALLOWLIST }

const MARKDOWN_LINK = /\]\(([^)]+)\)/g

export class VerificationError extends CiError {
  constructor(message) {
    super(message)
    this.name = 'VerificationError'
  }
}

function fail(message) {
  throw new VerificationError(message)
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

// A repository state read entirely from the commit graph: one immutable commit
// supplies both "has", "isFile" and content access through git object ids.
// The same mechanism serves the classified head and the merge base, so no
// verification decision ever depends on a working tree.
function commitState(repoRoot, rev) {
  return {
    repoRoot,
    has: (path) =>
      spawnSync('git', ['cat-file', '-e', `${rev}:${toPosix(path, repoRoot)}`]).status === 0,
    isFile: (path) => {
      const result = gitSpawn(['cat-file', '-t', `${rev}:${toPosix(path, repoRoot)}`])
      return result === 'blob'
    },
    readMarkdown: (path) =>
      runGit(['show', `${rev}:${toPosix(path, repoRoot)}`]).toString('utf8'),
  }
}

function gitSpawn(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status === 0) return result.stdout.trim()
  return result.status
}

// Every markdown file of a commit, in commit-graph order.
function commitMarkdown(repoRoot, rev) {
  const raw = runGit(['ls-tree', '-r', '--name-only', '-z', rev]).toString('utf8')
  const files = []
  for (const entry of raw.split('\0')) {
    if (entry === '' || !entry.endsWith('.md')) continue
    if (entry === 'node_modules' || entry.startsWith('node_modules/')) continue
    files.push(entry)
  }
  return files
}

// Broken-link reason for one resolved target inside one repository state, or
// null when the target resolves.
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

export async function main() {
  try {
    return await runChecks()
  } catch (error) {
    console.error(`verify-documentation: ${error instanceof VerificationError ? error.message : `unexpected failure: ${error?.stack ?? error}`}`)
    return 1
  }
}

async function runChecks() {
  // Structured inputs arrive through environment variables, never command-line
  // interpolation, so payloads stay data even when they contain shell
  // metacharacters.
  const filesRaw = process.env.CI_FILES ?? ''
  if (filesRaw === '') {
    fail('missing required CI_FILES input (fail closed)')
  }
  const files = parseStringArrayEnv('CI_FILES', filesRaw)
  for (const file of files) {
    if (!ALLOWLIST.includes(file)) {
      fail(`CI_FILES entry ${JSON.stringify(file)} is not an allowlisted tracking document (fail closed)`)
    }
  }

  const headInput = process.env.CI_HEAD_SHA ?? ''
  if (headInput === '') {
    fail('missing required CI_HEAD_SHA input (fail closed)')
  }
  if (!isValidObjectSha(headInput)) {
    fail('CI_HEAD_SHA must be a full commit object id (fail closed)')
  }
  const baseRef = process.env.CI_BASE_REF ?? ''
  if (baseRef === '') {
    fail('missing required CI_BASE_REF input (fail closed)')
  }

  const baseTipResult = gitSpawn(['rev-parse', '--verify', `refs/remotes/origin/${baseRef}^{commit}`])
  if (typeof baseTipResult !== 'string' || baseTipResult === '') {
    fail(`missing ref: target base ${baseRef} could not be resolved (fail closed)`)
  }
  const baseTip = baseTipResult
  const mergeBaseResult = gitSpawn(['merge-base', baseTip, headInput])
  if (mergeBaseResult === 1) {
    fail(`failed comparison: no merge base between ${baseTip} and ${headInput} (fail closed)`)
  }
  if (typeof mergeBaseResult !== 'string' || mergeBaseResult === '') {
    fail(`failed comparison: git merge-base failed for ${baseTip} and ${headInput} (fail closed)`)
  }
  const mergeBase = mergeBaseResult

  const repoRoot = process.cwd()
  const headS = commitState(repoRoot, headInput)
  const baseS = commitState(repoRoot, mergeBase)

  console.log(`verify-documentation: checking ${files.length} changed tracking document(s) at classified head ${headInput.slice(0, 12)} against ${baseRef} merge base ${mergeBase.slice(0, 12)}`)

  let tolerated = 0
  let newlyBroken = 0

  // Outbound links of the changed documents, classified head versus base state.
  for (const file of files) {
    const posix = file.replaceAll('\\', '/')
    if (!headS.has(join(repoRoot, posix))) {
      fail(`changed file ${file} is missing from the classified head ${headInput} (fail closed)`)
    }
    if (!baseS.has(join(repoRoot, posix))) {
      fail(`changed file ${file} does not exist at the merge base ${mergeBase} (fail closed)`)
    }
    const headText = headS.readMarkdown(join(repoRoot, posix))
    const baseText = baseS.readMarkdown(join(repoRoot, posix))

    const headReasons = new Map()
    for (const raw of extractLinks(headText)) {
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
  for (const other of commitMarkdown(repoRoot, headInput)) {
    if (changedSet.has(other)) continue
    const text = headS.readMarkdown(join(repoRoot, other))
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
  const code = await main()
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code))
  })
}
