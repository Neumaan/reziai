import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { test } from 'node:test'

function parseOverrides(text, sectionPattern = /^overrides:\n((?:  [^\n]*\n?)*)/m) {
  const match = text.match(sectionPattern)
  assert.ok(match, 'overrides block is present')
  const entries = {}
  for (const line of match[1].split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const parsed = line.match(/^  ['"]?([^'":]+)['"]?:\s*(.+)$/)
    assert.ok(parsed, `parse override line: ${line}`)
    const [, key, rawValue] = parsed
    entries[key] = rawValue.trim().replace(/^['"]|['"]$/g, '')
  }
  return entries
}

function parseSnapshotDependencies(lockfile, packageKey) {
  const escaped = packageKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const sections = [...lockfile.matchAll(
    new RegExp(`^  '?${escaped}'?:\\n((?:    .*\\n|      .*\\n)*)`, 'gm'),
  )].map((match) => match[1])
  const withDependencies = sections.find((section) => /^    dependencies:/m.test(section))
  assert.ok(withDependencies, `snapshot for ${packageKey} has dependencies`)
  const dependencyBlock = withDependencies.split('    dependencies:\n')[1]
  const dependencies = {}
  for (const line of dependencyBlock.split('\n')) {
    if (!line.startsWith('      ')) break
    const parsed = line.trim().match(/^['"]?([^'":]+)['"]?:\s*(.+)$/)
    assert.ok(parsed, `parse dependency line: ${line}`)
    dependencies[parsed[1]] = parsed[2].trim()
  }
  return dependencies
}

test('dependency overrides use one canonical source and resolve scoped transitives', () => {
  const rootPackage = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(rootPackage.pnpm, undefined, 'root package.json must not duplicate pnpm.overrides')
  assert.equal(rootPackage.pnpm?.overrides, undefined)

  const workspace = parseOverrides(readFileSync('pnpm-workspace.yaml', 'utf8'))
  const expectedOverrides = {
    'svgo>css-select': '^7.0.0',
    'svgo>css-what': '^8.1.0',
    '@esbuild-kit/core-utils>esbuild': '0.28.2',
    '@cloudflare/vite-plugin>ws': '^8.23.2',
    'miniflare>ws': '^8.23.2',
  }
  assert.deepEqual(workspace, expectedOverrides)
  for (const key of Object.keys(workspace)) {
    assert.match(key, />/, `override ${key} must be scoped to a parent package`)
  }

  const lockfile = readFileSync('pnpm-lock.yaml', 'utf8')
  assert.deepEqual(parseOverrides(lockfile), expectedOverrides)
  assert.doesNotMatch(lockfile, /^\s*['"]?css-what@7\.0\.0['"]?:/m, 'legacy version-pinned override removed')
  assert.doesNotMatch(lockfile, /^  esbuild@0\.18\.20:/m, 'vulnerable dev-only esbuild removed from resolution')
  assert.match(lockfile, /^  esbuild@0\.25\.12:/m)
  assert.match(lockfile, /^  esbuild@0\.28\.2:/m)

  assert.deepEqual(parseSnapshotDependencies(lockfile, 'svgo@4.1.0'), {
    commander: '11.1.0',
    'css-select': '7.0.0',
    'css-tree': '3.2.1',
    'css-what': '8.1.0',
    csso: '5.0.5',
    picocolors: '1.1.1',
    sax: '1.6.1',
  })
  assert.deepEqual(parseSnapshotDependencies(lockfile, 'css-select@7.0.0'), {
    boolbase: '2.0.0',
    'css-what': '8.1.0',
    domhandler: '6.0.1',
    domutils: '4.1.2',
    'nth-check': '3.0.1',
  })
  assert.deepEqual(parseSnapshotDependencies(lockfile, 'domutils@4.1.2'), {
    'dom-serializer': '3.2.0',
    domelementtype: '3.0.0',
    domhandler: '6.0.1',
  })
  assert.deepEqual(parseSnapshotDependencies(lockfile, '@esbuild-kit/core-utils@3.3.2'), {
    esbuild: '0.28.2',
    'source-map-support': '0.5.21',
  })
})

test('installed dependency graph matches scoped overrides without stale resolutions', () => {
  const resolved = (path) => realpathSync(`node_modules/.pnpm/${path}`)
  assert.match(
    resolved('svgo@4.1.0/node_modules/css-select'),
    /\/css-select@7\.0\.0\/node_modules\/css-select$/,
  )
  assert.match(
    resolved('css-select@7.0.0/node_modules/css-what'),
    /\/css-what@8\.1\.0\/node_modules\/css-what$/,
  )
  assert.match(
    resolved('svgo@4.1.0/node_modules/css-what'),
    /\/css-what@8\.1\.0\/node_modules\/css-what$/,
  )
  assert.match(
    resolved('@esbuild-kit+core-utils@3.3.2/node_modules/esbuild'),
    /\/esbuild@0\.28\.2\/node_modules\/esbuild$/,
  )
  assert.match(
    resolved('drizzle-kit@0.31.11/node_modules/esbuild'),
    /\/esbuild@0\.25\.12\/node_modules\/esbuild$/,
  )
  // The ws override (^8.23.2) covers every relevant store entry of both
  // overridden parents, not just the first match. The version check is a
  // numeric semantic-version comparison, so any compatible future patch or
  // minor resolution inside the declared range passes while any vulnerable
  // resolution below 8.23.2 (or a different major, or a prerelease outside
  // the range) is rejected. Entries without a ws dependency are not relevant
  // to the override; each parent must still have at least one relevant entry.
  const wsStoreVersion = (storeEntry) => {
    if (!existsSync(`node_modules/.pnpm/${storeEntry}/node_modules/ws`)) return undefined
    const wsPath = resolved(`${storeEntry}/node_modules/ws`)
    const version = /\/ws@([^/]+)\/node_modules\/ws$/.exec(wsPath)?.[1]
    assert.ok(version, `resolved ws version under ${storeEntry}: ${wsPath}`)
    return version
  }
  const satisfiesCaret = (version, [major, minor, patch]) => {
    const parts = version.split(/[+-]/)
    if (parts.length !== 1) return false // no prerelease/build resolutions from this range
    const core = parts[0].split('.').map(Number)
    assert.ok(core.length === 3 && core.every(Number.isInteger),
      `semantic-version core in ${version}`)
    return core[0] === major &&
      (core[1] > minor || (core[1] === minor && core[2] >= patch))
  }
  const floor = [8, 23, 2]
  for (const parent of ['@cloudflare+vite-plugin', 'miniflare']) {
    const relevant = readdirSync('node_modules/.pnpm')
      .filter(entry => entry.startsWith(`${parent}@`))
      .flatMap(entry => {
        const version = wsStoreVersion(entry)
        return version ? [{ entry, version }] : []
      })
    assert.ok(relevant.length >= 1, `resolved ${parent} store entries carrying ws`)
    for (const { entry, version } of relevant) {
      assert.ok(satisfiesCaret(version, floor),
        `ws under ${entry} resolves to ${version}, inside ^8.23.2 (GHSA-rx28-c24h-x234)`)
    }
  }
})
