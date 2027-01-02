import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { createServer, type ViteDevServer } from 'vite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Real-Chromium regression coverage for the RS-009 E1 remediations, executed
// through the application's normal entry points (the built page, the preview
// pipeline, the design controls, the history dialog and the recovery banner).
// The suite runs in the default hosted verification path (the prototype's
// `test` script; CI provides a standard Chromium binary). Locally it requires
// BROWSER_BIN or a Chromium in the standard paths and is skipped loudly
// otherwise.
//
// Second-remediation coverage (multi-tab where needed):
//   - storage read failures never overwrite intact data (blocked + retry)
//   - unrecoverable data: blocked, quarantined, explicit replacement/deletion
//   - malformed content recovers field by field without sample fabrication
//   - deletion is authoritative across stale pre-deletion writers (the
//     reviewed deferred-write interleaving, delete-before-save, competing
//     tabs, undo from stale state, consecutive deletion generations)
//   - adaptive-fit worker lifecycle: no cumulative worker growth
//   - no-op design actions never persist recovered settings

const storageKey = 'resume-studio.workspace.v1'
const recoveryKeyOf = () => 'resume-studio.workspace.v1.recovery'
const tombstonesKeyOf = () => 'resume-studio.workspace.v1.tombstones'

function findBrowserBinary(): string | undefined {
  const override = process.env.BROWSER_BIN
  if (override) return existsSync(override) ? override : undefined
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/brave-browser']) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

type Cdp = {
  send: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown> & { result?: unknown }>
  evalJs: <T = unknown>(expression: string) => Promise<T>
  navigate: (url: string) => Promise<void>
  preinstall: (script: string) => Promise<number>
  removePreinstall: (identifier: number) => Promise<void>
  close: () => Promise<void>
  consoleErrors: string[]
  exceptions: string[]
}

async function connectTarget(wsUrl: string) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let nextId = 1
  const pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>()
  const listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()
  const consoleErrors: string[] = []
  const exceptions: string[] = []
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string }; method?: string; params?: Record<string, unknown> }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id)!
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result as never)
    } else if (message.method === 'Log.entryAdded' && (message.params?.entry as { level?: string } | undefined)?.level === 'error') {
      consoleErrors.push(JSON.stringify(message.params?.entry))
    } else if (message.method === 'Runtime.exceptionThrown') {
      exceptions.push(JSON.stringify(message.params?.exceptionDetails ?? message.params))
    } else if (message.method) {
      const set = listeners.get(message.method)
      if (set) for (const handler of set) handler(message.params ?? {})
    }
  })
  const send = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve: resolve as never, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const onceEvent = (method: string, timeoutMs = 20_000) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const set = listeners.get(method) ?? new Set()
    const timer = setTimeout(() => { set.delete(wrapper); reject(new Error(`Timed out waiting for CDP event ${method}`)) }, timeoutMs)
    const wrapper = (params: Record<string, unknown>) => { clearTimeout(timer); set.delete(wrapper); resolve(params) }
    set.add(wrapper)
    listeners.set(method, set)
  })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Log.enable')
  const page: Cdp = {
    send,
    consoleErrors,
    exceptions,
    async evalJs<T = unknown>(expression: string): Promise<T> {
      const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as { result?: { value?: T }; exceptionDetails?: { text?: string } }
      if (response.exceptionDetails) throw new Error(`Browser eval exception: ${response.exceptionDetails.text ?? JSON.stringify(response.exceptionDetails)}`)
      return response.result?.value as T
    },
    async navigate(url: string) {
      const loaded = onceEvent('Page.loadEventFired')
      await send('Page.navigate', { url })
      await loaded
    },
    async preinstall(script: string) {
      const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: script }) as { identifier: number }
      return identifier
    },
    async removePreinstall(identifier: number) {
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    },
    close: () => { ws.close() },
  }
  return page
}

async function launchBrowser(binary: string) {
  const profileDir = mkdtempSync(join(tmpdir(), 'rezi-prototype-test-'))
  const child = spawn(binary, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--metrics-recording-only', '--no-service-autorun', '--password-store=basic',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  let port: number | undefined
  for (let attempt = 0; attempt < 200 && port === undefined; attempt++) {
    const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
    if (match) port = Number(match[1])
    else await new Promise((done) => setTimeout(done, 100))
  }
  if (port === undefined) {
    try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
    rmSync(profileDir, { recursive: true, force: true })
    throw new Error(`Timed out waiting for the headless browser DevTools port: ${stderr.slice(0, 500)}`)
  }
  async function attach(predicate: (target: { type: string; id?: string }) => boolean): Promise<Cdp> {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; id?: string; webSocketDebuggerUrl?: string }[]
        const target = targets.find(predicate)
        if (target?.webSocketDebuggerUrl) return await connectTarget(target.webSocketDebuggerUrl) as Cdp
      } catch { /* DevTools listener still binding */ }
      await new Promise((done) => setTimeout(done, 100))
    }
    throw new Error('No attachable page target found in the headless browser')
  }
  const first = await attach((target) => target.type === 'page')
  async function newPage(): Promise<Cdp> {
    const { targetId } = await first.send('Target.createTarget', { url: 'about:blank' }) as { targetId: string }
    return attach((target) => target.type === 'page' && target.id === targetId)
  }
  return {
    first,
    newPage,
    consoleErrors: first.consoleErrors,
    exceptions: first.exceptions,
    close() {
      try { process.kill(-child.pid!, 'SIGKILL') } catch { /* already gone */ }
      rmSync(profileDir, { recursive: true, force: true })
    },
  }
}

test('prototype browser regressions through the real application', async (t) => {
  const binary = findBrowserBinary()
  if (!binary) {
    t.skip('No Chromium binary found (set BROWSER_BIN); the hosted CI environment runs this suite with its standard browser')
    return
  }
  const root = new URL('..', import.meta.url).pathname
  // The dev server also allows the REAL path of the linked workspace
  // dependencies so the suite works from disposable worktrees (and any linked
  // checkout) whose node_modules resolves outside the served root.
  const realDependenciesRoot = (() => {
    for (const candidate of [join(root, '..', '..', '..', 'node_modules'), join(root, 'node_modules')]) {
      try {
        return realpathSync(candidate)
      } catch { /* try the next candidate */ }
    }
    return root
  })()
  const vite: ViteDevServer = await createServer({ root, server: { host: '127.0.0.1', port: 4519, strictPort: true, fs: { allow: [root, realDependenciesRoot] } }, logLevel: 'error' })
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
  try {
    await vite.listen()
    const origin = `http://127.0.0.1:${(vite.config.server as { port: number }).port}`
    browser = await launchBrowser(binary)
    const page = browser.first
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

    const waitFor = async (pageToUse: Cdp, expression: string, timeoutMs = 10_000) => {
      const start = Date.now()
      for (;;) {
        if (await pageToUse.evalJs<boolean>(expression)) return
        if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${expression.slice(0, 100)}`)
        await sleep(120)
      }
    }

    // Wait until the freshly booted app has completed its mount autosave, so
    // a pending earlier write cannot clobber the next seeded value.
    const settle = async (pageToUse: Cdp) => {
      await waitFor(pageToUse, `!!document.querySelector('input[aria-label="Resume name"]')`)
      for (let attempt = 0; attempt < 60; attempt++) {
        const first = await pageToUse.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
        await sleep(200)
        const second = await pageToUse.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
        if (first === second && first !== null) return
      }
    }
    const seed = async (pageToUse: Cdp, stored: unknown) => {
      await pageToUse.evalJs(`localStorage.setItem('${storageKey}', ${JSON.stringify(JSON.stringify(stored))}); true`)
    }
    const openWith = async (pageToUse: Cdp, stored: unknown) => {
      await pageToUse.navigate(origin)
      // Scenario hygiene: a fresh scenario starts from a clean fence (each
      // deletion scenario builds and asserts its own fence in-test).
      await pageToUse.evalJs(`localStorage.removeItem('${tombstonesKeyOf()}'); localStorage.removeItem('${recoveryKeyOf()}'); true`)
      await settle(pageToUse)
      await seed(pageToUse, stored)
      await pageToUse.navigate(origin)
      await settle(pageToUse)
      await sleep(200)
    }
    const storedNow = async <T>(pageToUse: Cdp) => pageToUse.evalJs<T>(`JSON.parse(localStorage.getItem('${storageKey}'))`)
    const deleteThroughUi = async (pageToUse: Cdp) => {
      await pageToUse.evalJs(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'History').click(); true`)
      await waitFor(pageToUse, `!!document.querySelector('dialog[open] .local-data .text-button')`)
      await pageToUse.evalJs(`document.querySelector('dialog[open] .local-data .text-button').click(); true`)
      await waitFor(pageToUse, `!!document.querySelector('dialog[open] .local-data .danger-button')`)
      await pageToUse.evalJs(`document.querySelector('dialog[open] .local-data .danger-button').click(); true`)
      await waitFor(pageToUse, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}'))?.cleared === true } catch { return false } })()`)
    }

    const seededDraft = {
      id: 'draft-1', title: 'Dana Kim — Recovery Probe',
      basics: { name: 'Dana Kim', headline: 'Recovery Probe', email: 'dana@example.com', phone: '', location: '', website: '' },
      summary: 'Intact seeded summary.',
      experience: [{ id: 'e1', title: 'Seeded role', organization: 'Seeded co', dates: '2020 – 2021', url: '', bullets: [{ id: 'b1', text: 'Seeded bullet.' }], evidence: [] }],
      education: [], projects: [], certifications: [], skills: ['Seeded skill'],
      metadata: null,
    }
    const namedVersion = {
      id: 'v1', name: 'Offer draft', date: '2026-12-01T00:00:00.000Z',
      resume: {
        ...seededDraft, id: 'version-resume-1', title: 'Version Snapshot Title',
        basics: { ...seededDraft.basics, name: 'Version Snapshot Name' },
        metadata: { template: 'modern', font: 'Lora', fontSize: 12, margins: 40, spacing: 1, pageSize: 'A4', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] },
      },
    }

    await t.test('P1-1: null metadata never destroys the candidate document or the named version', async () => {
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      const stored = await storedNow<{ resume: { basics: { name: string }; summary: string; metadata: unknown }; versions: { name: string }[] }>(page)
      assert.equal(shownTitle, 'Dana Kim — Recovery Probe', 'the candidate document opens, not the sample')
      assert.equal(stored.resume.basics.name, 'Dana Kim')
      assert.equal(stored.resume.summary, 'Intact seeded summary.')
      assert.equal(stored.resume.metadata, null, 'the null saved preferences stay verbatim after autosave')
      assert.equal(stored.versions.length, 1)
      assert.equal(stored.versions[0].name, 'Offer draft')
    })

    await t.test('P1-1b: reopen and autosave never overwrite saved choices or the named snapshot', async () => {
      const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
      const snapshotPrefs = { ...prefs, font: 'Lato' }
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Prefs Probe' }, metadata: prefs }
      const snapshot = { ...namedVersion, id: 'v2', name: 'Snapshot', resume: { ...namedVersion.resume, metadata: snapshotPrefs } }
      await openWith(page, { resume: draft, versions: [snapshot] })
      const stored = await storedNow<{ resume: { basics: { name: string }; metadata: Record<string, unknown> }; versions: { resume: { metadata: Record<string, unknown> } }[] }>(page)
      assert.equal(stored.resume.basics.name, 'Prefs Probe', 'the draft content opens')
      assert.deepEqual(stored.resume.metadata, prefs, 'the saved preferences are untouched by reopen and autosave')
      assert.deepEqual(stored.versions[0].resume.metadata, snapshotPrefs, 'the named snapshot keeps its own saved preferences')
      // The design panel displays the effective fallbacks without writing them.
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Design')).click(); true`)
      await waitFor(page, `!!document.querySelector('input[aria-label="Font size"]')`)
      const fontSizeInput = await page.evalJs<string>(`document.querySelector('input[aria-label="Font size"]').value`)
      assert.equal(fontSizeInput, '15', 'the design control displays the effective clamped font size')
    })

    await t.test('P2-3: scalar and array saved metadata survive mount autosave verbatim', async () => {
      for (const metadata of ['prefs-string', 42, [1, 2]]) {
        const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Scalar Probe' }, metadata }
        await openWith(page, { resume: draft, versions: [] })
        const stored = await storedNow<{ resume: { basics: { name: string }; metadata: unknown } }>(page)
        assert.equal(stored.resume.basics.name, 'Scalar Probe', 'the draft opens')
        assert.deepEqual(stored.resume.metadata, metadata, `metadata ${JSON.stringify(metadata)} survives reopen and autosave verbatim`)
      }
    })

    await t.test('P1-1: a malformed summary recovers field by field without sample replacement', async () => {
      const damaged = { ...seededDraft, summary: 42 }
      const before = JSON.stringify({ resume: damaged, versions: [namedVersion] })
      await page.navigate(origin)
      await settle(page)
      await page.evalJs(`localStorage.setItem('${storageKey}', ${JSON.stringify(before)}); true`)
      await page.navigate(origin)
      await settle(page)
      await sleep(250)
      const shownName = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      assert.equal(shownName, 'Dana Kim — Recovery Probe', 'the draft opens; the sample is never fabricated over existing data')
      const summaryField = await page.evalJs<string>(`document.querySelector('textarea[aria-label="Professional summary"]')?.value ?? ''`)
      assert.equal(summaryField, '', 'the malformed summary is recovered as empty')
      const stored = await storedNow<{ resume: { basics: { name: string }; summary: string }; versions: { name: string }[] }>(page)
      assert.equal(stored.resume.basics.name, 'Dana Kim', 'valid basics survive the malformed field')
      assert.equal(stored.resume.summary, '', 'the malformed field resets to empty, never to sample text')
      assert.equal(stored.versions.length, 1, 'the named version survives')
      // The original lossy bytes are preserved in the safe-recovery slot.
      const quarantined = await page.evalJs<string | null>(`localStorage.getItem('${recoveryKeyOf()}')`)
      assert.ok(quarantined !== null, 'the original raw record is quarantined before autosave rewrites the main key')
      const parsedQuarantine = JSON.parse(quarantined!) as { raw: string }
      assert.equal(parsedQuarantine.raw, before, 'the recovery slot holds the exact original bytes')
      // A second reopen is a clean fixed point (nothing quarantined twice,
      // nothing further rewritten).
      const storedString = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      await page.navigate(origin)
      await settle(page)
      await sleep(200)
      const afterReopen = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      assert.equal(afterReopen, storedString, 'reopening the recovered workspace is byte-identical')
    })

    await t.test('P1-1: a transient storage read failure never overwrites the intact draft', async () => {
      // The exact second-review scenario: the first read of the mounted app
      // fails transiently. The blocked workspace must leave the stored data
      // untouched (at the blocked head it was replaced by the sample).
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const intact = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      const script = await page.preinstall(`
        let thrown = false
        const originalGetItem = Storage.prototype.getItem
        Storage.prototype.getItem = function (key) {
          if (key === '${storageKey}' && !thrown) { thrown = true; throw new Error('QuotaExceededError: transient') }
          return originalGetItem.call(this, key)
        }
        window.__readFailureInjected = () => thrown
      `)
      await page.navigate(origin)
      await waitFor(page, `!!document.querySelector('.storage-banner[role="alert"]')`)
      await sleep(300)
      assert.equal(await page.evalJs<boolean>(`window.__readFailureInjected()`), true, 'the read failure was injected')
      const bannerText = await page.evalJs<string>(`document.querySelector('.storage-banner').textContent`)
      assert.ok(bannerText.includes('blocked access'), 'the banner explains the blocked access')
      const storedAfterBlockedBoot = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      assert.equal(storedAfterBlockedBoot, intact, 'the intact draft and named version are untouched by the blocked workspace')
      const statusText = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
      assert.ok(statusText.includes('needs attention'), 'the status reports the blocked state')
      // Retry: the transient failure is gone, the intact draft opens.
      await page.evalJs(`[...document.querySelectorAll('.storage-banner button')].find((b) => b.textContent?.includes('Try again')).click(); true`)
      await waitFor(page, `document.querySelector('input[aria-label="Resume name"]').value.includes('Dana Kim')`)
      await waitFor(page, `!document.querySelector('.storage-banner')`)
      const afterRetry = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      assert.equal(JSON.parse(afterRetry!).resume.basics.name, 'Dana Kim', 'the retry recovers the intact draft')
      assert.equal(JSON.parse(afterRetry!).versions.length, 1, 'the named version survives the blocked boot and retry')
      await page.removePreinstall(script)
    })

    await t.test('P1-1: unrecoverable data blocks the workspace, quarantines the bytes, and follows explicit decisions', async () => {
      await page.navigate(origin)
      await settle(page)
      await page.evalJs(`localStorage.setItem('${storageKey}', '{corrupt-not-json'); true`)
      await page.navigate(origin)
      await waitFor(page, `!!document.querySelector('.storage-banner[role="alert"]')`)
      await sleep(300)
      const bannerText = await page.evalJs<string>(`document.querySelector('.storage-banner').textContent`)
      assert.ok(bannerText.includes('could not be read'), 'the banner explains the unreadable draft')
      assert.ok(bannerText.includes('preserved for recovery'), 'the banner explains the safe-recovery slot')
      assert.equal(await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`), '{corrupt-not-json',
        'the unrecoverable bytes are untouched: no automatic write ever happened')
      const quarantined = await page.evalJs<string | null>(`localStorage.getItem('${recoveryKeyOf()}')`)
      assert.ok(quarantined !== null, 'the raw bytes were preserved in the recovery slot at initialization')
      assert.equal(JSON.parse(quarantined!).raw, '{corrupt-not-json')
      const shownName = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      assert.equal(shownName, 'Untitled resume', 'the blocked workspace is empty, never the sample')
      // Explicit replacement: the only authorized sample initialization.
      await page.evalJs(`[...document.querySelectorAll('.storage-banner button')].find((b) => b.textContent?.includes('Start a new resume')).click(); true`)
      await waitFor(page, `document.querySelector('input[aria-label="Resume name"]').value.includes('Alex Morgan')`)
      await waitFor(page, `!document.querySelector('.storage-banner')`)
      const afterReplace = await storedNow<{ resume: { basics: { name: string } } }>(page)
      assert.equal(afterReplace.resume.basics.name, 'Alex Morgan', 'the explicit replacement adopts the sample')
      assert.equal(JSON.parse(await page.evalJs<string | null>(`localStorage.getItem('${recoveryKeyOf()}')`)!).raw, '{corrupt-not-json',
        'the original bytes stay in the recovery slot after the explicit replacement')
      // Explicit deletion removes the main record, the recovery slot and
      // fences the lineage.
      await deleteThroughUi(page)
      assert.equal(await page.evalJs<string | null>(`localStorage.getItem('${recoveryKeyOf()}')`), null,
        'the authorized deletion clears the safe-recovery slot too')
      const tombstones = JSON.parse(await page.evalJs<string | null>(`localStorage.getItem('${tombstonesKeyOf()}')`)!) as { deletions: { lineage?: string }[] }
      assert.ok(tombstones.deletions.length >= 1, 'the deletion fence is recorded')
      assert.ok(tombstones.deletions.every((deletion) => typeof deletion.generation === 'string'), 'every fence record carries a deletion generation')
    })

    await t.test('P1-1: an unwritable safe-recovery slot blocks persistence at mount AND on retry', async () => {
      // The adversarial-review finding: a lossy draft whose recovery slot
      // cannot be written must never be autosaved over — at mount, and also
      // when the candidate clicks "Try again" (the retry path previously
      // unblocked persistence and destroyed the only copy of the malformed
      // field's original value).
      const damaged = { ...seededDraft, summary: 42 }
      const lossy = JSON.stringify({ resume: damaged, versions: [namedVersion] })
      const script = await page.preinstall(`
        const nativeSetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem').value
        Storage.prototype.setItem = function (key, value) {
          if (key === '${recoveryKeyOf()}') throw new Error('QuotaExceededError: recovery slot unwritable')
          return nativeSetItem.call(this, key, value)
        }
      `)
      try {
        await page.navigate(origin)
        await settle(page)
        await page.evalJs(`localStorage.setItem('${storageKey}', ${JSON.stringify(lossy)}); true`)
        await page.navigate(origin)
        await waitFor(page, `!!document.querySelector('.storage-banner[role="alert"]')`)
        await sleep(300)
        const storedAfterBoot = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
        assert.equal(storedAfterBoot, lossy, 'mount with an unwritable recovery slot leaves the lossy bytes untouched')
        const bannerAfterBoot = await page.evalJs<string>(`document.querySelector('.storage-banner').textContent`)
        assert.ok(bannerAfterBoot.length > 0, 'the blocked banner explains the state')
        // Retry: the read succeeds (the data is lossy-restorable) but the
        // recovery slot is STILL unwritable — persistence must stay blocked.
        await page.evalJs(`[...document.querySelectorAll('.storage-banner button')].find((b) => b.textContent?.includes('Try again')).click(); true`)
        await sleep(700)
        assert.equal(await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`), lossy,
          'the retry with an unwritable recovery slot never lets autosave destroy the lossy bytes')
        assert.ok(await page.evalJs<boolean>(`!!document.querySelector('.storage-banner[role="alert"]')`),
          'the workspace stays blocked after the failed retry (no destructive unblock)')
        const status = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
        assert.ok(status.includes('needs attention'), 'the status still reports the blocked state')
      } finally {
        await page.removePreinstall(script)
      }
    })

    await t.test('explicit design edits write candidate choices; undo restores the saved preferences', async () => {
      const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Prefs Probe' }, metadata: prefs }
      await openWith(page, { resume: draft, versions: [] })
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Design')).click(); true`)
      await waitFor(page, `!!document.querySelector('input[aria-label="Font size"]')`)
      await page.evalJs(`(() => {
        const input = document.querySelector('input[aria-label="Font size"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '12.5')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await waitFor(page, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.fontSize === 12.5 } catch { return false } })()`)
      const afterEdit = await storedNow<{ resume: { metadata: Record<string, unknown> } }>(page)
      assert.equal(afterEdit.resume.metadata.fontSize, 12.5, 'the explicit choice is saved')
      assert.equal(afterEdit.resume.metadata.template, 'elegant', 'an explicit edit never rewrites unrelated invalid saved fields')
      await page.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); true`)
      await waitFor(page, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.fontSize === 16 } catch { return false } })()`)
      const afterUndo = await storedNow<{ resume: { metadata: Record<string, unknown> } }>(page)
      assert.equal(afterUndo.resume.metadata.fontSize, 16, 'undo restores the previous saved preferences exactly')
    })

    await t.test('P2-3: no-op design actions never persist recovered settings', async () => {
      const draft = {
        ...seededDraft, summary: 'Alt key probe summary.',
        metadata: { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'summary'] },
      }
      await openWith(page, { resume: draft, versions: [] })
      const orderBefore = await page.evalJs<string>(`JSON.stringify(JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.sectionOrder)`)
      assert.equal(orderBefore, '["summary","summary"]', 'the invalid saved order is preserved by mount autosave')
      // Alt+Up on the FIRST section: a boundary no-op.
      await page.evalJs(`(() => {
        const handle = document.querySelector('button[aria-label="Reorder Summary"]')
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))
        return true
      })()`)
      await sleep(700)
      assert.equal(await page.evalJs<string>(`JSON.stringify(JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.sectionOrder)`), orderBefore,
        'Alt+Up on the first section persists nothing despite no movement')
      // Alt+Down on the LAST section: also a boundary no-op.
      await page.evalJs(`(() => {
        const handles = [...document.querySelectorAll('button[aria-label^="Reorder"]')]
        handles.at(-1).dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
        return true
      })()`)
      await sleep(700)
      assert.equal(await page.evalJs<string>(`JSON.stringify(JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.sectionOrder)`), orderBefore,
        'Alt+Down on the last section persists nothing despite no movement')
      // Re-selecting the effective template value: also a no-op — the saved
      // preferences stay exactly as the candidate stored them.
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Design')).click(); true`)
      await waitFor(page, `!!document.querySelector('input[aria-label="Font size"]')`)
      await page.evalJs(`[...document.querySelectorAll('.template-button')].find((b) => b.className.includes('active')).click(); true`)
      await sleep(700)
      const afterNoOps = await storedNow<{ resume: { metadata: Record<string, unknown> } }>(page)
      assert.deepEqual(afterNoOps.resume.metadata, {
        template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'summary'],
      }, 'no-op design actions leave the saved preferences exactly as stored — no recovered fallback leaked into them')
      // A REAL move persists the complete explicit order (back on the Content tab).
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Content').click(); true`)
      await waitFor(page, `!!document.querySelector('button[aria-label="Reorder Summary"]')`)
      await page.evalJs(`(() => {
        const handle = document.querySelector('button[aria-label="Reorder Summary"]')
        handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))
        return true
      })()`)
      await waitFor(page, `(() => { try { const order = JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.sectionOrder; return Array.isArray(order) && order[0] === 'experience' && order.length === 6 } catch { return false } })()`)
      const afterMove = await storedNow<{ resume: { metadata: { sectionOrder: string[] } } }>(page)
      assert.deepEqual(afterMove.resume.metadata.sectionOrder, ['experience', 'summary', 'education', 'projects', 'skills', 'certifications'],
        'a real move persists the complete, unique, explicit order')
    })

    await t.test('restoring a named snapshot is reversible and never rewrites the snapshot', async () => {
      await openWith(page, { resume: { ...seededDraft, metadata: { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] } }, versions: [namedVersion] })
      const before = await storedNow<{ versions: unknown[] }>(page)
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'History').click(); true`)
      await waitFor(page, `!!document.querySelector('dialog[open] .versions .version button')`)
      await page.evalJs(`document.querySelector('dialog[open] .versions .version button').click(); true`)
      await waitFor(page, `document.querySelector('input[aria-label="Resume name"]').value.includes('Version Snapshot Title')`)
      const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      assert.equal(shownTitle, 'Version Snapshot Title', 'the snapshot content becomes the current draft')
      const after = await storedNow<{ resume: { basics: { name: string }; metadata: Record<string, unknown> }; versions: { resume: { basics: { name: string } } }[] }>(page)
      assert.equal(after.resume.basics.name, 'Version Snapshot Name')
      assert.deepEqual(after.resume.metadata, namedVersion.resume.metadata, 'the restored current draft carries the snapshot saved preferences verbatim')
      assert.equal(after.versions[0].resume.basics.name, 'Version Snapshot Name', 'the stored snapshot is untouched by the restore')
      await page.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); true`)
      await waitFor(page, `document.querySelector('input[aria-label="Resume name"]').value.includes('Dana Kim')`)
      const undone = await storedNow<{ resume: { basics: { name: string } }; versions: unknown[] }>(page)
      assert.equal(undone.resume.basics.name, 'Dana Kim', 'undo reverses the restore')
      assert.equal(undone.versions.length, before.versions.length)
    })

    await t.test('repeated reopening never mutates stored data', async () => {
      const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Stability Probe' }, metadata: prefs }
      const snapshot = { ...namedVersion, resume: { ...namedVersion.resume, metadata: { ...prefs, font: 'Lato' } } }
      await openWith(page, { resume: draft, versions: [snapshot] })
      const first = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.navigate(origin)
        await settle(page)
        await sleep(150)
      }
      const last = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      assert.equal(last, first, 'two additional open+autosave cycles leave the stored document byte-identical')
    })

    await t.test('deleting local resume data is authoritative and survives reopening', async () => {
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const fenceBefore = JSON.parse(await page.evalJs<string | null>(`localStorage.getItem('${tombstonesKeyOf()}')`) ?? '{"deletions":[]}') as { deletions: unknown[] }
      await deleteThroughUi(page)
      const marker = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      const status = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
      assert.ok(status.includes('No local draft stored'), 'the app reports the cleared state')
      const tombstones = JSON.parse(await page.evalJs<string | null>(`localStorage.getItem('${tombstonesKeyOf()}')`)!) as { deletions: { lineage?: string; generation: string }[] }
      assert.equal(tombstones.deletions.length, fenceBefore.deletions.length + 1, 'exactly one new fence record exists for this deletion')
      assert.ok(tombstones.deletions.every((deletion) => typeof deletion.generation === 'string'), 'every fence record carries a deletion generation')
      // Reopening neither resurrects the deleted draft nor overwrites the marker.
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.navigate(origin)
        await settle(page)
        await sleep(150)
      }
      const after = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      const markerBefore = JSON.parse(marker ?? '{}') as { generation?: string }
      const afterMarker = JSON.parse(after ?? '{}') as { generation?: string }
      assert.equal(after, marker, 'the cleared marker is byte-identical after two reopening cycles')
      assert.equal(afterMarker.cleared, true, 'the cleared marker survives reopening')
      assert.equal(afterMarker.generation, markerBefore.generation, 'the deletion generation is untouched by the reopened tabs')
      assert.equal(afterMarker.resume, undefined, 'no deleted content is resurrected')
      const finalStatus = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
      assert.ok(finalStatus.includes('No local draft stored'), 'the reopened app stays cleared')
    })

    await t.test('P1-2: a stale pre-deletion autosave cannot resurrect deleted content (reviewed interleaving)', async () => {
      // Two real editor tabs. Tab B's autosave read happens before the
      // deletion; its write completes after the deletion marker landed (the
      // exact interleaving the independent review reproduced). The deletion
      // fence must keep the deleted draft and named version unrestorable.
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const tabB = await browser.newPage()
      try {
        await tabB.navigate(origin)
        await settle(tabB)
        // Defer tab B's workspace writes: capture the payload instead of
        // committing, exactly like a writer whose read phase already passed.
        await tabB.evalJs(`(() => {
          window.__nativeSetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem').value
          window.__deferredWrites = []
          Storage.prototype.setItem = function (key, value) {
            if (key === '${storageKey}') { window.__deferredWrites.push(value); return }
            return window.__nativeSetItem.call(this, key, value)
          }
          return true
        })()`)
        // A real explicit edit in tab B triggers its autosave (captured).
        await tabB.evalJs(`(() => {
          const input = document.querySelector('input[aria-label="Resume name"]')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, 'Dana Kim — Edited In Tab B')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        await waitFor(tabB, `window.__deferredWrites.length >= 1`)
        // Tab A deletes while tab B's write is in flight.
        await deleteThroughUi(page)
        // Tab B's stale write completes AFTER the deletion.
        await tabB.evalJs(`(() => {
          const payload = window.__deferredWrites.at(-1)
          window.__nativeSetItem.call(localStorage, '${storageKey}', payload)
          return true
        })()`)
        await sleep(400)
        // Reopening must show the CLEARED state, and the stale bytes must be
        // replaced by the marker (the deletion already authorized removal).
        await page.navigate(origin)
        await settle(page)
        await sleep(300)
        const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
        assert.equal(shownTitle, 'Untitled resume', 'the deleted draft is not resurrected by the stale write')
        const stored = await storedNow<{ resume?: unknown; versions?: unknown; cleared?: boolean }>(page)
        assert.equal(stored.cleared, true, 'the fenced stale bytes were replaced by the cleared marker')
        assert.equal(stored.resume, undefined, 'the deleted draft never comes back')
        assert.equal(stored.versions, undefined, 'the deleted named version never comes back')
        const status = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
        assert.ok(status.includes('No local draft stored'), 'the reopened app reports the cleared state')
      } finally {
        await tabB.close()
      }
    })

    await t.test('P1-2: an autosave that begins after the deletion is fenced at write time', async () => {
      // Delete first, then let a pre-deletion tab edit and save: the
      // write-time fence must refuse the write and adopt the cleared state.
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const tabB = await browser.newPage()
      try {
        // Simulate a background or suspended tab: no storage-event handler,
        // so the stale tab only learns about the deletion through the fence.
        await tabB.preinstall(`
          const nativeAddEventListener = EventTarget.prototype.addEventListener
          EventTarget.prototype.addEventListener = function (type, listener, options) {
            if (type === 'storage' && this === window) return
            return nativeAddEventListener.call(this, type, listener, options)
          }
        `)
        await tabB.navigate(origin)
        await settle(tabB)
        // Tab A deletes while tab B keeps the pre-deletion workspace open.
        await deleteThroughUi(page)
        await sleep(300)
        assert.equal(await tabB.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`), 'Dana Kim — Recovery Probe',
          'the suspended tab still shows its pre-deletion state')
        // Tab B (unaware) now edits and autosaves through the REAL protocol.
        await tabB.evalJs(`(() => {
          const input = document.querySelector('input[aria-label="Resume name"]')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, 'Dana Kim — Stale Save Attempt')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        await sleep(900)
        const stored = await storedNow<{ cleared?: boolean; resume?: { basics?: { name?: string } } }>(page)
        assert.equal(stored.cleared, true, 'the deletion marker is untouched by the stale tab\'s save attempt')
        assert.equal(stored.resume, undefined, 'the stale save wrote nothing: its lineage is dead')
        const tabBStatus = await tabB.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
        assert.ok(tabBStatus.includes('No local draft stored'), 'the stale tab adopted the cleared state through the write-time fence')
        const tabBTitle = await tabB.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
        assert.equal(tabBTitle, 'Untitled resume', 'the stale tab no longer shows the deleted draft')
      } finally {
        await tabB.close()
      }
    })

    await t.test('P1-2: undo from a stale pre-deletion state cannot resurrect content (missing storage events)', async () => {
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const tabB = await browser.newPage()
      try {
        // Simulate delayed or missing storage events: tab B never learns
        // about other tabs' writes and must rely on the write-time fence.
        await tabB.preinstall(`
          const nativeAddEventListener = EventTarget.prototype.addEventListener
          EventTarget.prototype.addEventListener = function (type, listener, options) {
            if (type === 'storage' && this === window) return
            return nativeAddEventListener.call(this, type, listener, options)
          }
        `)
        await tabB.navigate(origin)
        await settle(tabB)
        // Tab B builds an undo entry, then tab A deletes.
        await tabB.evalJs(`(() => {
          const input = document.querySelector('input[aria-label="Resume name"]')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, 'Dana Kim — Undo Probe')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        // Wait for the edit's autosave to COMMIT before deleting, so the
        // deletion fences the exact stored payload deterministically.
        await waitFor(tabB, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.title.includes('Undo Probe') } catch { return false } })()`)
        await deleteThroughUi(page)
        await sleep(300)
        assert.equal(await tabB.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`), 'Dana Kim — Undo Probe',
          'without storage events the stale tab still shows its pre-deletion state')
        // Tab B presses undo: the pre-deletion state returns in memory, and
        // its next autosave must be fenced like every other stale writer.
        await tabB.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); true`)
        await sleep(900)
        const stored = await storedNow<{ cleared?: boolean; resume?: unknown }>(page)
        assert.equal(stored.cleared, true, 'undo from the stale tab did not resurrect the deleted draft')
        assert.equal(stored.resume, undefined)
        const tabBTitle = await tabB.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
        assert.equal(tabBTitle, 'Untitled resume', 'the stale tab adopted the cleared state through the write-time fence')
      } finally {
        await tabB.close()
      }
    })

    await t.test('P1-2: consecutive deletion generations fence every prior lineage', async () => {
      await openWith(page, { resume: seededDraft, versions: [namedVersion] })
      const tabB = await browser.newPage()
      try {
        await tabB.navigate(origin)
        await settle(tabB)
        // Deletion #1.
        await deleteThroughUi(page)
        // Genuinely new work after deletion #1.
        await page.evalJs(`(() => {
          const input = document.querySelector('input[aria-label="Resume name"]')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, 'New Resume After Deletion')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        await waitFor(page, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.title.includes('New Resume') } catch { return false } })()`)
        // Capture the pre-first-deletion-era payload tab B could still write
        // (rebuilt from its in-memory draft: the exact stale bytes).
        const stalePayload = JSON.stringify({ resume: seededDraft, versions: [namedVersion] })
        // Deletion #2 of the new draft.
        await deleteThroughUi(page)
        // Replay the era-1 stale payload after deletion #2: every prior
        // lineage is dead, so it must never restore.
        await tabB.evalJs(`(() => {
          const nativeSetItem = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem').value
          nativeSetItem.call(localStorage, '${storageKey}', ${JSON.stringify(stalePayload)})
          return true
        })()`)
        await sleep(400)
        await page.navigate(origin)
        await settle(page)
        await sleep(300)
        const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
        assert.equal(shownTitle, 'Untitled resume', 'an era-1 payload replayed after two deletions never restores')
        const stored = await storedNow<{ cleared?: boolean; resume?: unknown }>(page)
        assert.equal(stored.cleared, true)
        assert.equal(stored.resume, undefined)
        const tombstones = JSON.parse(await page.evalJs<string | null>(`localStorage.getItem('${tombstonesKeyOf()}')`)!) as { deletions: { lineage?: string }[] }
        assert.ok(tombstones.deletions.length >= 2, 'both deletion generations are recorded in the bounded fence')
      } finally {
        await tabB.close()
      }
    })

    await t.test('P1-3: adaptive fitting releases every rejected PDF.js worker (no cumulative growth)', async () => {
      const workerScript = await page.preinstall(`
        (() => {
          const NativeWorker = window.Worker
          let created = 0, terminated = 0
          window.Worker = class extends NativeWorker {
            constructor(...args) { super(...args); created += 1; this.__terminated = false }
            terminate() {
              if (!this.__terminated) { this.__terminated = true; terminated += 1 }
              return super.terminate()
            }
          }
          window.__workerStats = () => ({ created, terminated, live: created - terminated })
        })()
      `)
      try {
        const longDraft = {
          ...seededDraft, id: 'draft-long', title: 'Taylor Longform — Leak Probe',
          basics: { ...seededDraft.basics, name: 'Taylor Longform' },
          summary: 'Comprehensive summary. '.repeat(30),
          experience: Array.from({ length: 12 }, (_, index) => ({
            id: `e${index}`, title: `Senior Role ${index}`, organization: `Company ${index}`, dates: '2010 – 2012', url: '',
            bullets: Array.from({ length: 6 }, (_, b) => ({ id: `b${index}-${b}`, text: `Delivered measurable outcome ${index}.${b} by leading a cross-functional initiative with clear owners and measurable results.` })),
            evidence: [],
          })),
          metadata: null,
        }
        await page.navigate(origin)
        await settle(page)
        // Scenario hygiene: this scenario asserts rendering lifecycle only;
        // start from a clean fence and recovery slot like every scenario.
        await page.evalJs(`localStorage.removeItem('${tombstonesKeyOf()}'); localStorage.removeItem('${recoveryKeyOf()}'); true`)
        await seed(page, { resume: longDraft, versions: [] })
        await page.navigate(origin)
        await settle(page)
        await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Fit to one page')).click(); true`)
        await waitFor(page, `!!document.querySelector('.paper-stack canvas')`, 30_000)
        // Wait for a stable worker population: the exhausted ladder takes
        // several seconds, and a sample taken mid-render undercounts.
        const stableWorkerStats = async (minimumCreated: number, timeoutMs = 90_000) => {
          const start = Date.now()
          let last: { created: number; terminated: number; live: number } | undefined
          for (;;) {
            const sample = await page.evalJs<{ created: number; terminated: number; live: number }>('window.__workerStats()')
            const settled = last && last.created === sample.created && last.terminated === sample.terminated
            if (settled && sample.created >= minimumCreated && sample.live === 1 && sample.terminated === sample.created - 1) return sample
            last = sample
            if (Date.now() - start > timeoutMs) return sample
            await sleep(500)
          }
        }
        const afterFirst = await stableWorkerStats(7)
        assert.equal(afterFirst.live, 1,
          `mutation target: after an exhausted fit ladder only the selected document's worker stays live (created=${afterFirst.created}, terminated=${afterFirst.terminated})`)
        // A second render must not accumulate orphans. Wait until the worker
        // population is stable and only the selected document's worker is
        // live (the fit ladder of the second render takes several seconds).
        await page.evalJs(`(() => {
          const input = document.querySelector('input[aria-label="Resume name"]')
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
          setter.call(input, 'Taylor Longform — Second Render')
          input.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
        await waitFor(page, `(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.title.includes('Second Render') } catch { return false } })()`)
        const afterSecond = await stableWorkerStats(afterFirst.created + 6)
        assert.equal(afterSecond.live, 1,
          `repeated renders never accumulate live workers (created=${afterSecond.created}, terminated=${afterSecond.terminated})`)
        assert.equal(afterSecond.created - afterFirst.created >= 5, true, 'the second render really exercised the fit ladder again')
        assert.equal(afterSecond.terminated - afterFirst.terminated >= 5, true, 'the second render released its rejected attempts')
      } finally {
        await page.removePreinstall(workerScript)
      }
    })

    await t.test('P1-2: the app preview renders the recovered complete order through its normal entry', async () => {
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Alex Morgan' }, summary: 'Seeded professional overview for the extraction probe.', experience: [{ id: 'e1', title: 'Product Role', organization: 'Seeded co', dates: '2020 – 2021', url: '', bullets: [{ id: 'b1', text: 'Owned the redesign end to end.' }], evidence: [] }], skills: ['Prototyping'], metadata: { template: 'classic', font: 'Lato', fontSize: 20, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'summary'] } }
      await openWith(page, { resume: draft, versions: [] })
      // Wait for the live preview to render the generated PDF, ending in an
      // explicit assertion on the invariant under test: a preview that never
      // renders (for example because generation consumed unvalidated raw
      // saved preferences and failed) must fail this scenario loudly.
      let rendered = false
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        rendered = await page.evalJs<boolean>(`!!document.querySelector('.paper-stack canvas')`)
        if (rendered) break
        await sleep(120)
      }
      assert.ok(rendered, 'the preview must render through its normal entry so each recovered section must appear exactly once as a rendered section heading')
      await page.evalJs(`document.querySelector('button[aria-label="Extracted text"]').click(); true`)
      await waitFor(page, `!!document.querySelector('.inspection pre') && document.querySelector('.inspection pre').textContent.length > 0`, 15_000)
      const extracted = await page.evalJs<string>(`document.querySelector('.inspection pre').textContent`)
      const headingLines = extracted.split('\n').map((line) => line.trim().toUpperCase())
      for (const heading of ['SUMMARY', 'EXPERIENCE', 'SKILLS']) {
        assert.equal(headingLines.filter((line) => line === heading).length, 1, `${heading} must appear exactly once as a rendered section heading (recovered complete order, no dropped content)`)
      }
      assert.ok(extracted.includes('Owned the redesign end to end.'), 'the experience content survived the duplicated saved order')
      assert.ok(extracted.includes('Seeded professional overview'), 'the summary content renders once')
    })

    assert.deepEqual(browser.exceptions, [], `uncaught exceptions: ${browser.exceptions.join('; ')}`)
    assert.deepEqual(browser.consoleErrors, [], `console errors: ${browser.consoleErrors.join('; ')}`)
  } finally {
    await browser?.close()
    await vite.close()
  }
})
