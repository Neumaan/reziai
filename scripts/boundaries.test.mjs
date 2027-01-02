import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

function sourceFiles(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', 'prototype', 'dist'].includes(entry.name)) {
      return sourceFiles(path)
    }
    return entry.isFile() && /\.(?:[cm]?[jt]sx?|astro)$/.test(path) ? [path] : []
  })
}

const allowedBrowserConfigSubmodules = new Set([
  'auth-presentation',
  'eligibility',
  'presentation',
  'privacy',
  'projection',
  'routes',
  'versions',
])

function assertBrowserSurface(content, label) {
  assert.doesNotMatch(
    content,
    /@resume-studio\/(?:auth|db|rate-limit|document-render|api-contract\/(?:auth-routes|governance))|@clerk\/backend|cloudflare:workers|(?:\.\.\/)+.*\bprototype\b|(?:\.\.\/)+.*packages\/document-render/,
    label,
  )
  for (const match of content.matchAll(/@resume-studio\/config\/([A-Za-z0-9_-]+)/g)) {
    assert.ok(allowedBrowserConfigSubmodules.has(match[1]), `${label}: disallowed config submodule @resume-studio/config/${match[1]}`)
  }
  for (const match of content.matchAll(/packages\/config\/(?:src\/)?([A-Za-z0-9_-]+)/g)) {
    assert.ok(allowedBrowserConfigSubmodules.has(match[1]), `${label}: disallowed config path packages/config/${match[1]}`)
  }
}

test('production feature modules read deployment settings through the startup adapter', () => {
  const allowedEnvironmentReaders = new Set([
    'apps/api/src/server.ts',
    'apps/api/scripts/migrate.ts',
    'packages/db/tests/settings.ts',
  ])
  for (const file of [...sourceFiles('apps'), ...sourceFiles('packages')]) {
    if (!allowedEnvironmentReaders.has(file)) {
      assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(?:process|import\.meta)\.env\b/, file)
    }
  }
})

test('browser entry points only import allowlisted public config and exclude server/prototype internals', () => {
  for (const file of sourceFiles('apps/web/src')) {
    assertBrowserSurface(readFileSync(file, 'utf8'), file)
  }
  assert.doesNotMatch(readFileSync('apps/web/index.html', 'utf8'), /prototype/, 'apps/web/index.html')
  assert.doesNotMatch(readFileSync('apps/web/worker.ts', 'utf8'), /from ['"][^'"]*prototype/, 'apps/web/worker.ts')

  const allowedMarketingServerModules = new Set([
    'apps/marketing/src/auth-gateway.ts',
    'apps/marketing/src/legal.ts',
    'apps/marketing/src/middleware.ts',
    'apps/marketing/src/presentation.ts',
    'apps/marketing/src/pages/[...path].ts',
  ])
  for (const file of sourceFiles('apps/marketing/src')) {
    const content = readFileSync(file, 'utf8')
    if (file.endsWith('.astro')) {
      const clientMarkup = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
      assertBrowserSurface(clientMarkup, `${file} (client template)`)
      for (const script of content.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
        assertBrowserSurface(script[1] ?? '', `${file} (<script>)`)
      }
      continue
    }
    if (!allowedMarketingServerModules.has(file)) {
      assertBrowserSurface(content, file)
    }
  }
})

// The production scan above deliberately excludes the editor prototype (it is
// not part of the production browser bundle), so the prototype gets its own
// scoped boundary: it may consume the shared typed config contract through the
// editor-policy submodule only, and must not reach server-only packages, the
// production application, the worker or deployment internals. This closes the
// prototype's exclusion from the production import scan without weakening the
// production checks (RS-009 E1 remediation). RS-009 E5 adds the shared
// document/render package to the prototype's allowlist (the prototype now
// consumes the render core from there) while the PRODUCTION surface keeps
// excluding that package entirely: production backend document generation and
// delivery remain gated behind RS-017 and are not activated by E5.
test('the editor prototype stays inside its scoped boundary: editor-policy config only, no server or production app internals', () => {
  const allowedPrototypeConfigSubmodules = new Set(['editor-policy'])
  const allowedPrototypeDocumentRenderSubmodules = new Set(['content', 'docx', 'pdf', 'pipeline'])
  for (const file of sourceFiles('apps/web/prototype/src')) {
    const content = readFileSync(file, 'utf8')
    assert.doesNotMatch(
      content,
      /@resume-studio\/(?:auth|db|rate-limit|api-contract)|@clerk\/backend|cloudflare:workers/,
      `${file}: the prototype must not import server-only packages`,
    )
    assert.doesNotMatch(
      content,
      /(?:\.\.\/)+src\/|apps\/web\/src|\.\.\/\.\.\/worker/,
      `${file}: the prototype must not import the production application or worker`,
    )
    for (const match of content.matchAll(/@resume-studio\/config\/([A-Za-z0-9_-]+)/g)) {
      assert.ok(allowedPrototypeConfigSubmodules.has(match[1]), `${file}: disallowed config submodule @resume-studio/config/${match[1]}`)
    }
    for (const match of content.matchAll(/packages\/config\/(?:src\/)?([A-Za-z0-9_-]+)/g)) {
      assert.ok(allowedPrototypeConfigSubmodules.has(match[1]), `${file}: disallowed config path packages/config/${match[1]}`)
    }
    for (const match of content.matchAll(/@resume-studio\/document-render(?:\/([A-Za-z0-9_-]+))?/g)) {
      assert.ok(allowedPrototypeDocumentRenderSubmodules.has(match[1] ?? ''), `${file}: disallowed document-render submodule import`)
    }
    // The package must be reached by its workspace specifier, never by a
    // relative path that would bypass the submodule allowlist above.
    assert.doesNotMatch(content, /(?:\.\.\/)+.*packages\/(?:document-render|config|ats-engine|db|api-contract)/,
      `${file}: the prototype must import workspace packages by specifier, not by relative path`)
  }
  // The production side of the boundary keeps excluding the prototype.
  for (const file of sourceFiles('apps/web/src')) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:\.\.\/)+.*\bprototype\b/, `${file}: production must not import the prototype`)
  }
})

// RS-009 E5: the document/render core lives in ONE place. The prototype must
// consume the shared package (no local pipeline or PDF component files, no
// direct docx engine dependency), and the shared package itself must stay
// inside the editor-policy config submodule and never reach app, server or
// prototype territory — one engine, one policy interpretation.
test('the render core lives only in the shared document-render package', () => {
  assert.ok(!existsSync('apps/web/prototype/src/render-pipeline.ts'), 'the adaptive-fit pipeline moved to the shared package; the prototype must not keep a local copy')
  assert.ok(!existsSync('apps/web/prototype/src/pdf-document.ts'), 'the PDF document component moved to the shared package; the prototype must not keep a local copy')
  for (const file of sourceFiles('apps/web/prototype/src')) {
    assert.doesNotMatch(
      readFileSync(file, 'utf8'),
      /from ['"]docx['"]|\bPacker\.toBlob\b|\bPacker\.toBuffer\b/,
      `${file}: the Word generation engine is owned by the shared document-render package`,
    )
  }
  for (const file of sourceFiles('packages/document-render/src')) {
    const content = readFileSync(file, 'utf8')
    assert.doesNotMatch(
      content,
      /@resume-studio\/(?:auth|db|rate-limit|api-contract)|@clerk\/backend|cloudflare:workers|apps\/web/,
      `${file}: the shared render package must not reach server or app territory`,
    )
    for (const match of content.matchAll(/@resume-studio\/config\/([A-Za-z0-9_-]+)/g)) {
      assert.ok(match[1] === 'editor-policy', `${file}: the shared render package may consume the editor-policy config submodule only`)
    }
  }
})
