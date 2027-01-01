import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ViteDevServer } from 'vite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Real-Chromium regression coverage for the RS-009 E1 remediation, executed
// through the application's normal entry points (the built page, the preview
// pipeline, the design controls and the history dialog). The suite runs in the
// default hosted verification path (the prototype's `test` script; CI provides
// a standard Chromium binary). Locally it requires BROWSER_BIN or a Chromium in
// the standard paths and is skipped loudly otherwise.

const storageKey = 'resume-studio.workspace.v1'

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
  close: () => Promise<void>
  consoleErrors: string[]
  exceptions: string[]
}

async function launchBrowser(binary: string): Promise<Cdp> {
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
  let pageTarget: { webSocketDebuggerUrl?: string } | undefined
  for (let attempt = 0; attempt < 100 && pageTarget === undefined; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; webSocketDebuggerUrl?: string }[]
      pageTarget = targets.find((target) => target.type === 'page')
    } catch { /* DevTools listener still binding */ }
    if (pageTarget === undefined) await new Promise((done) => setTimeout(done, 100))
  }
  if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No page target found in the headless browser')
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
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
  return {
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
    async close() {
      try { ws.close() } catch { /* already closed */ }
      try { process.kill(-child.pid!, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* already gone */ } }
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
  const vite: ViteDevServer = await createServer({ root, server: { host: '127.0.0.1', port: 4519, strictPort: true }, logLevel: 'error' })
  let browser: Cdp | undefined
  try {
    await vite.listen()
    const origin = `http://127.0.0.1:${(vite.config.server as { port: number }).port}`
    browser = await launchBrowser(binary)
    const page = browser
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

    const waitFor = async (expression: string, timeoutMs = 10_000) => {
      const start = Date.now()
      for (;;) {
        if (await page.evalJs<boolean>(expression)) return
        if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for: ${expression.slice(0, 100)}`)
        await sleep(120)
      }
    }

    // Wait until the freshly booted app has completed its mount autosave, so
    // a pending earlier write cannot clobber the next seeded value.
    const settle = async () => {
      await waitFor(`!!document.querySelector('input[aria-label="Resume name"]')`)
      for (let attempt = 0; attempt < 60; attempt++) {
        const first = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
        await sleep(200)
        const second = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
        if (first === second && first !== null) return
      }
    }
    const seed = async (stored: unknown) => {
      await page.evalJs(`localStorage.setItem('${storageKey}', ${JSON.stringify(JSON.stringify(stored))}); true`)
    }
    const openWith = async (stored: unknown) => {
      await page.navigate(origin)
      await settle()
      await seed(stored)
      await page.navigate(origin)
      await settle()
      await sleep(200)
    }
    const storedNow = async <T>() => page.evalJs<T>(`JSON.parse(localStorage.getItem('${storageKey}'))`)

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
      await openWith({ resume: seededDraft, versions: [namedVersion] })
      const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      const stored = await storedNow<{ resume: { basics: { name: string }; summary: string; metadata: unknown }; versions: { name: string }[] }>()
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
      await openWith({ resume: draft, versions: [snapshot] })
      const stored = await storedNow<{ resume: { basics: { name: string }; metadata: Record<string, unknown> }; versions: { resume: { metadata: Record<string, unknown> } }[] }>()
      assert.equal(stored.resume.basics.name, 'Prefs Probe', 'the draft content opens')
      assert.deepEqual(stored.resume.metadata, prefs, 'the saved preferences are untouched by reopen and autosave')
      assert.deepEqual(stored.versions[0].resume.metadata, snapshotPrefs, 'the named snapshot keeps its own saved preferences')
      // The design panel displays the effective fallbacks without writing them.
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Design')).click(); true`)
      await waitFor(`!!document.querySelector('input[aria-label="Font size"]')`)
      const fontSizeInput = await page.evalJs<string>(`document.querySelector('input[aria-label="Font size"]').value`)
      assert.equal(fontSizeInput, '15', 'the design control displays the effective clamped font size')
    })

    await t.test('explicit design edits write candidate choices; undo restores the saved preferences', async () => {
      const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Prefs Probe' }, metadata: prefs }
      await openWith({ resume: draft, versions: [] })
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Design')).click(); true`)
      await waitFor(`!!document.querySelector('input[aria-label="Font size"]')`)
      await page.evalJs(`(() => {
        const input = document.querySelector('input[aria-label="Font size"]')
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(input, '12.5')
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      await waitFor(`(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.fontSize === 12.5 } catch { return false } })()`)
      const afterEdit = await storedNow<{ resume: { metadata: Record<string, unknown> } }>()
      assert.equal(afterEdit.resume.metadata.fontSize, 12.5, 'the explicit choice is saved')
      assert.equal(afterEdit.resume.metadata.template, 'elegant', 'an explicit edit never rewrites unrelated invalid saved fields')
      await page.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); true`)
      await waitFor(`(() => { try { return JSON.parse(localStorage.getItem('${storageKey}')).resume.metadata.fontSize === 16 } catch { return false } })()`)
      const afterUndo = await storedNow<{ resume: { metadata: Record<string, unknown> } }>()
      assert.equal(afterUndo.resume.metadata.fontSize, 16, 'undo restores the previous saved preferences exactly')
    })

    await t.test('restoring a named snapshot is reversible and never rewrites the snapshot', async () => {
      await openWith({ resume: { ...seededDraft, metadata: { template: 'classic', font: 'Lato', fontSize: 11, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'experience', 'education', 'projects', 'skills', 'certifications'] } }, versions: [namedVersion] })
      const before = await storedNow<typeof namedVersion extends never ? never : { versions: unknown[] }>()
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'History').click(); true`)
      await waitFor(`!!document.querySelector('dialog[open] .versions .version button')`)
      await page.evalJs(`document.querySelector('dialog[open] .versions .version button').click(); true`)
      await waitFor(`document.querySelector('input[aria-label="Resume name"]').value.includes('Version Snapshot Title')`)
      const shownTitle = await page.evalJs<string>(`document.querySelector('input[aria-label="Resume name"]').value`)
      assert.equal(shownTitle, 'Version Snapshot Title', 'the snapshot content becomes the current draft')
      const after = await storedNow<{ resume: { basics: { name: string }; metadata: Record<string, unknown> }; versions: { resume: { basics: { name: string } } }[] }>()
      assert.equal(after.resume.basics.name, 'Version Snapshot Name')
      assert.deepEqual(after.resume.metadata, namedVersion.resume.metadata, 'the restored current draft carries the snapshot saved preferences verbatim')
      assert.equal(after.versions[0].resume.basics.name, 'Version Snapshot Name', 'the stored snapshot is untouched by the restore')
      await page.evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); true`)
      await waitFor(`document.querySelector('input[aria-label="Resume name"]').value.includes('Dana Kim')`)
      const undone = await storedNow<{ resume: { basics: { name: string } }; versions: unknown[] }>()
      assert.equal(undone.resume.basics.name, 'Dana Kim', 'undo reverses the restore')
      assert.equal(undone.versions.length, (before.versions as unknown[]).length)
    })

    await t.test('repeated reopening never mutates stored data', async () => {
      const prefs = { template: 'elegant', font: 'Lora', fontSize: 16, margins: 10, spacing: 0.5, pageSize: 'FOLIO', sectionOrder: ['summary', 'summary', 'skills'] }
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Stability Probe' }, metadata: prefs }
      const snapshot = { ...namedVersion, resume: { ...namedVersion.resume, metadata: { ...prefs, font: 'Lato' } } }
      await openWith({ resume: draft, versions: [snapshot] })
      const first = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.navigate(origin)
        await settle()
        await sleep(150)
      }
      const last = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      assert.equal(last, first, 'two additional open+autosave cycles leave the stored document byte-identical')
    })

    await t.test('deleting local resume data leaves a content-free cleared marker that survives reopening', async () => {
      await openWith({ resume: seededDraft, versions: [namedVersion] })
      await page.evalJs(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'History').click(); true`)
      await waitFor(`!!document.querySelector('dialog[open] .local-data .text-button')`)
      await page.evalJs(`document.querySelector('dialog[open] .local-data .text-button').click(); true`)
      await waitFor(`!!document.querySelector('dialog[open] .local-data .danger-button')`)
      await page.evalJs(`document.querySelector('dialog[open] .local-data .danger-button').click(); true`)
      await waitFor(`(() => { try { const parsed = JSON.parse(localStorage.getItem('${storageKey}')); return parsed?.cleared === true && typeof parsed.generation === 'string' && parsed.resume === undefined } catch { return false } })()`)
      const marker = await page.evalJs<string | null>(`localStorage.getItem('${storageKey}')`)
      const status = await page.evalJs<string>(`document.querySelector('.document-name small')?.textContent ?? ''`)
      assert.ok(status.includes('No local draft stored'), 'the app reports the cleared state')
      // Reopening neither resurrects the deleted draft nor overwrites the marker.
      for (let cycle = 0; cycle < 2; cycle++) {
        await page.navigate(origin)
        await settle()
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

    await t.test('P1-2: the app preview renders the recovered complete order through its normal entry', async () => {
      const draft = { ...seededDraft, basics: { ...seededDraft.basics, name: 'Alex Morgan' }, summary: 'Seeded professional overview for the extraction probe.', experience: [{ id: 'e1', title: 'Product Role', organization: 'Seeded co', dates: '2020 – 2021', url: '', bullets: [{ id: 'b1', text: 'Owned the redesign end to end.' }], evidence: [] }], skills: ['Prototyping'], metadata: { template: 'classic', font: 'Lato', fontSize: 20, margins: 47, spacing: 1, pageSize: 'LETTER', sectionOrder: ['summary', 'summary'] } }
      await openWith({ resume: draft, versions: [] })
      // Wait for the live preview to render the generated PDF.
      await waitFor(`!!document.querySelector('.paper-stack canvas')`, 15_000)
      await page.evalJs(`document.querySelector('button[aria-label="Extracted text"]').click(); true`)
      await waitFor(`!!document.querySelector('.inspection pre') && document.querySelector('.inspection pre').textContent.length > 0`, 15_000)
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
