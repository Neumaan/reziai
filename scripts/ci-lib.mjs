// Shared fail-closed primitives for the V1.0 verification CI scripts.
//
// The scripts that import this library (ci-classify.mjs, verify-documentation.mjs,
// ci-gate.mjs) are part of the CI trust boundary: the workflow checks out the
// target base branch and runs these scripts from that trusted working tree, so
// pull-request content under verification can never swap the logic that decides
// whether verification is required. Keep this module dependency-free and free of
// any working-tree assumptions: every decision it helps make must be derived
// from commit-graph objects and refs, never from the checked-out files.

import { spawnSync } from 'node:child_process'

export const ALLOWLIST = [
  'AGENT-HANDOFF.md',
  'PROGRESS.md',
  'docs/v1.0/CONFIGURATION-COVERAGE.md',
  'docs/v1.0/IMPLEMENTATION-TICKETS.md',
]

export class CiError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CiError'
  }
}

// Git object identifiers are 40 hex (SHA-1) or 64 hex (SHA-256) characters.
// Anything else is malformed input, never a commit reference to act on.
export function isValidObjectSha(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
}

// Runs git with argv semantics only — arguments are never passed through a
// shell, so structured data flowing into git commands cannot be interpreted as
// code or option injection. Any execution error or non-zero exit is fatal.
export function runGit(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'buffer', ...options })
  if (result.error) {
    throw new CiError(`git ${args[0]} could not execute: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : ''
    throw new CiError(`git ${args.join(' ')} failed (${result.status}): ${stderr || 'no stderr'}`)
  }
  return result.stdout
}

export function gitOk(args, options = {}) {
  const result = spawnSync('git', args, { encoding: 'buffer', ...options })
  return result.status === 0 && !result.error
}

// Fail-closed GitHub API access: 4xx is fatal immediately, 5xx and network
// failures are retried a bounded number of times for transient faults and then
// fatal. There is no path that returns "unknown" instead of failing.
export async function apiFetch(url, token, path, { attempts = 3 } = {}) {
  const target = `${url.replace(/\/$/, '')}${path}`
  let lastError = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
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
        throw new CiError(`GitHub API ${path} returned ${response.status} (fail closed)`)
      }
      lastError = `HTTP ${response.status}`
    } catch (error) {
      if (error instanceof CiError) throw error
      lastError = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
  }
  throw new CiError(`GitHub API ${path} unreachable after retries: ${lastError} (fail closed)`)
}

// The complete pull-request file list as GitHub itself reports it, fully
// paginated with a hard upper bound. Malformed entries are fatal.
export async function pullFiles(url, token, repository, number) {
  const paths = []
  for (let page = 1; page <= 30; page += 1) {
    const batch = await apiFetch(
      url,
      token,
      `/repos/${repository}/pulls/${number}/files?per_page=100&page=${page}`,
    )
    if (!Array.isArray(batch)) {
      throw new CiError('GitHub API pull files response was malformed (fail closed)')
    }
    for (const entry of batch) {
      if (typeof entry.filename !== 'string' || entry.filename === '') {
        throw new CiError('GitHub API pull files response contained a malformed filename (fail closed)')
      }
      paths.push(entry.filename)
    }
    if (batch.length < 100) return paths
  }
  throw new CiError('GitHub API pull files pagination exceeded the verification limit (fail closed)')
}

// Parses a JSON-array-of-strings value that arrived through an environment
// variable (never a command line). Invalid JSON, non-arrays, empty arrays or
// non-string entries are rejected — including shell-metacharacter payloads,
// which are treated strictly as data and never executed.
export function parseStringArrayEnv(name, raw, { allowEmpty = false } = {}) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new CiError(`${name} is not valid JSON: ${error.message} (fail closed)`)
  }
  if (!Array.isArray(parsed) || (!allowEmpty && parsed.length === 0)) {
    throw new CiError(`${name} must be a ${allowEmpty ? '' : 'non-empty '}JSON array of strings (fail closed)`)
  }
  for (const entry of parsed) {
    if (typeof entry !== 'string') {
      throw new CiError(`${name} must contain only strings (fail closed)`)
    }
  }
  return parsed
}
