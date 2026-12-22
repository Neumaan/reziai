import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize } from 'node:path'

const require = createRequire(import.meta.url)
const axe = require('axe-core')

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
}

function findBrowserBinary() {
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/brave-browser',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`No Chromium-based browser found in standard paths (${candidates.join(', ')})`)
}

function safeStaticPath(root, pathname) {
  const normalized = normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, '')
  const resolved = join(root, normalized === '/' ? 'index.html' : normalized)
  if (!resolved.startsWith(root)) return undefined
  return resolved
}

function startStaticServers() {
  const webDist = join(process.cwd(), 'apps/web/dist')
  const protoDist = join(process.cwd(), 'apps/web/prototype/dist')
  const marketingClient = join(process.cwd(), 'apps/marketing/dist/client')
  for (const dir of [webDist, protoDist, marketingClient]) {
    if (!existsSync(dir)) {
      throw new Error(`Missing built directory ${dir}. Run "pnpm build" first.`)
    }
  }
  const marketingCssFiles = readdirSync(join(marketingClient, '_astro')).filter((f) => f.endsWith('.css'))
  assert.ok(marketingCssFiles.length >= 1, 'Expected compiled marketing CSS asset in apps/marketing/dist/client/_astro')
  const marketingCss = marketingCssFiles[0]

  const livePresentation = {
    schemaVersion: 1,
    publicationVersion: 7,
    presentation: {
      schemaVersion: 1,
      version: 'presentation.7',
      brand: {
        '--rs-brand-canvas': '#FFFEFB',
        '--rs-brand-primary': '#002350',
        '--rs-brand-accent': '#DE3546',
        '--rs-brand-highlight': '#FFDF94',
      },
    },
  }

  let authConfigReads = 0
  const webServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/app/presentation') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(livePresentation))
      return
    }
    if (url.pathname === '/app/auth/config') {
      authConfigReads++
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ status: 'verification_disabled' }))
      return
    }
    if (url.pathname === '/' || url.pathname === '/marketing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Resume Studio</title>
    <link rel="stylesheet" href="/_astro/${marketingCss}" />
  </head>
  <body style="--rs-brand-canvas:#FFFEFB;--rs-brand-primary:#002350;--rs-brand-accent:#DE3546;--rs-brand-highlight:#FFDF94;--rs-text-muted:#5C687A"
    data-presentation-version="presentation.7" data-publication-version="7">
    <main class="min-h-dvh bg-canvas px-6 py-12 text-ink">
      <nav aria-label="Account"><a class="font-semibold text-primary underline" href="/app/sign-in">Sign in</a></nav>
      <h1 class="font-editorial text-4xl">Resume Studio</h1>
      <p class="mt-3 text-muted">The service is currently unavailable.</p>
    </main>
  </body>
</html>`)
      return
    }
    if (url.pathname.startsWith('/_astro/')) {
      const target = safeStaticPath(marketingClient, url.pathname)
      if (target && existsSync(target)) {
        res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'application/octet-stream' })
        res.end(readFileSync(target))
        return
      }
    }
    const assetPath = url.pathname.startsWith('/app/assets/')
      ? safeStaticPath(webDist, url.pathname.slice('/app'.length))
      : url.pathname.startsWith('/assets/')
        ? safeStaticPath(webDist, url.pathname)
        : join(webDist, 'index.html')
    if (!assetPath || !existsSync(assetPath)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'content-type': mimeTypes[extname(assetPath)] ?? 'text/html; charset=utf-8' })
    res.end(readFileSync(assetPath))
  })

  const protoServer = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    let target = safeStaticPath(protoDist, url.pathname)
    if (!target || !existsSync(target)) {
      target = join(protoDist, 'index.html')
    }
    res.writeHead(200, { 'content-type': mimeTypes[extname(target)] ?? 'text/html; charset=utf-8' })
    res.end(readFileSync(target))
  })

  return new Promise((resolve, reject) => {
    webServer.listen(0, '127.0.0.1', () => {
      protoServer.listen(0, '127.0.0.1', () => {
        const webAddr = webServer.address()
        const protoAddr = protoServer.address()
        if (!webAddr || typeof webAddr === 'string' || !protoAddr || typeof protoAddr === 'string') {
          reject(new Error('Failed to bind local verification HTTP servers'))
          return
        }
        resolve({
          webOrigin: `http://127.0.0.1:${webAddr.port}`,
          protoOrigin: `http://127.0.0.1:${protoAddr.port}`,
          getAuthConfigReads: () => authConfigReads,
          close: () => new Promise((done) => {
            webServer.closeAllConnections?.()
            protoServer.closeAllConnections?.()
            webServer.close(() => protoServer.close(() => done()))
          }),
        })
      })
    })
  })
}

async function launchBrowser() {
  const binary = findBrowserBinary()
  const profileDir = mkdtempSync(join(tmpdir(), 'rezi-browser-'))
  const child = spawn(binary, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })

  const port = await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for headless browser port: ${stderr}`)), 15_000)
    const onData = (chunk) => {
      stderr += chunk.toString()
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
      if (match) {
        clearTimeout(timer)
        child.stderr.off('data', onData)
        child.stderr.destroy()
        resolve(Number(match[1]))
      }
    }
    child.stderr.on('data', onData)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Headless browser exited early (${code}): ${stderr}`))
    })
  })

  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0]
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('No page target found in headless browser')
  }
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', (err) => reject(err), { once: true })
  })

  let nextId = 1
  const pending = new Map()
  const listeners = new Map()
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data))
    if (msg.id) {
      const entry = pending.get(msg.id)
      if (entry) {
        pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`))
        else entry.resolve(msg.result)
      }
    } else if (msg.method) {
      const callbacks = listeners.get(msg.method)
      if (callbacks) {
        for (const fn of callbacks) fn(msg.params)
      }
    }
  })

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { method, resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const on = (method, handler) => {
    const set = listeners.get(method) ?? new Set()
    set.add(handler)
    listeners.set(method, set)
  }

  const once = (method, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    const set = listeners.get(method) ?? new Set()
    const timer = setTimeout(() => {
      set.delete(wrapper)
      reject(new Error(`Timed out waiting for CDP event ${method}`))
    }, timeoutMs)
    const wrapper = (params) => {
      clearTimeout(timer)
      set.delete(wrapper)
      resolve(params)
    }
    set.add(wrapper)
    listeners.set(method, set)
  })

  return {
    send,
    on,
    once,
    async evalJs(expression) {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (res.exceptionDetails) {
        throw new Error(`Browser eval exception: ${res.exceptionDetails.text ?? JSON.stringify(res.exceptionDetails)}`)
      }
      return res.result?.value
    },
    async close() {
      child.stderr.destroy()
      try {
        ws.close()
      } catch {
        // ignore close failure
      }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((done) => child.once('exit', done))
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
        await Promise.race([exited, new Promise((done) => setTimeout(done, 1000))])
      }
      rmSync(profileDir, { recursive: true, force: true })
    },
  }
}

async function run() {
  const servers = await startStaticServers()
  const browser = await launchBrowser()
  const consoleErrors = []
  const exceptions = []

  try {
    await browser.send('Page.enable')
    await browser.send('Runtime.enable')
    await browser.send('Log.enable')
    browser.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') consoleErrors.push(JSON.stringify(params.args))
    })
    browser.on('Runtime.exceptionThrown', (params) => {
      exceptions.push(params.exceptionDetails?.text ?? JSON.stringify(params.exceptionDetails))
    })
    browser.on('Log.entryAdded', (params) => {
      if (params.entry?.level === 'error') consoleErrors.push(JSON.stringify(params.entry))
    })

    const targets = [
      { label: 'marketing-ssr', url: `${servers.webOrigin}/marketing` },
      { label: 'web-app', url: `${servers.webOrigin}/app`, checkWebProjection: true },
      { label: 'web-privacy-route', url: `${servers.webOrigin}/app/settings/privacy`, checkWebProjection: true },
      { label: 'prototype-studio', url: `${servers.protoOrigin}/`, checkPrototype: true },
    ]
    const viewports = [
      { name: 'desktop', width: 1440, height: 900, mobile: false },
      { name: 'mobile', width: 390, height: 844, mobile: true },
    ]

    for (const target of targets) {
      for (const viewport of viewports) {
        consoleErrors.length = 0
        exceptions.length = 0

        await browser.send('Emulation.setDeviceMetricsOverride', {
          width: viewport.width,
          height: viewport.height,
          deviceScaleFactor: viewport.mobile ? 2 : 1,
          mobile: viewport.mobile,
        })
        await browser.send('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
        })

        const loaded = browser.once('Page.loadEventFired')
        await browser.send('Page.navigate', { url: target.url })
        await loaded

        // Wait until app renders non-loading heading or interactive studio root and settle async fetches
        const ready = await browser.evalJs(`new Promise((resolve) => {
          const start = Date.now()
          const check = () => {
            const h1 = document.querySelector('h1')
            if (h1 && !h1.textContent?.includes('Opening account access')) {
              return resolve(h1.textContent?.trim() ?? '')
            }
            const studioInput = document.querySelector('main input[aria-label="Resume name"]')
            if (studioInput) {
              return resolve(studioInput.getAttribute('aria-label') ?? 'studio')
            }
            if (Date.now() - start > 5000) return resolve(h1?.textContent?.trim() ?? 'TIMEOUT')
            setTimeout(check, 25)
          }
          check()
        })`)
        assert.notEqual(ready, 'TIMEOUT', `${target.label} (${viewport.name}) timed out waiting for render`)
        assert.notEqual(ready, '', `${target.label} (${viewport.name}) missing h1`)

        if (target.checkWebProjection) {
          const readsBefore = servers.getAuthConfigReads()
          const webCheck = await browser.evalJs(`(() => {
            const wrapper = document.querySelector('[data-publication-version]')
            const style = wrapper ? getComputedStyle(wrapper) : undefined
            const btn = document.querySelector('button')
            const btnLabel = btn?.textContent?.trim()
            if (btn) btn.click()
            return {
              pubVersion: wrapper?.getAttribute('data-publication-version'),
              presVersion: wrapper?.getAttribute('data-presentation-version'),
              highlight: style?.getPropertyValue('--rs-brand-highlight').trim().toUpperCase(),
              btnLabel,
              overflow: document.documentElement.scrollWidth - window.innerWidth,
            }
          })()`)
          assert.equal(webCheck.pubVersion, '7', `${target.label} (${viewport.name}) live publicationVersion`)
          assert.equal(webCheck.presVersion, 'presentation.7')
          assert.equal(webCheck.highlight, '#FFDF94')
          assert.equal(webCheck.btnLabel, 'Try again')
          assert.ok(webCheck.overflow <= 0, `${target.label} (${viewport.name}) horizontal overflow: ${webCheck.overflow}px`)
          await new Promise((done) => setTimeout(done, 100))
          assert.ok(servers.getAuthConfigReads() > readsBefore, `${target.label} Try again button triggered config retry`)
        } else {
          const layout = await browser.evalJs(`({
            overflow: document.documentElement.scrollWidth - window.innerWidth,
            reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
          })`)
          assert.ok(layout.overflow <= 0, `${target.label} (${viewport.name}) horizontal overflow: ${layout.overflow}px`)
          assert.equal(layout.reducedMotion, true)
        }

        if (target.checkPrototype && viewport.name === 'desktop') {
          const interactive = await browser.evalJs(`(() => {
            const buttons = [...document.querySelectorAll('button')].filter((b) => !b.disabled)
            return buttons.length
          })()`)
          assert.ok(interactive >= 3, 'Expected interactive controls in prototype')
        }

        // Inject axe-core and enforce zero WCAG 2a / 2aa violations
        await browser.evalJs(`${axe.source}; true`)
        const violations = await browser.evalJs(`axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } })
          .then((r) => r.violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            nodes: v.nodes.length,
            targets: v.nodes.map((n) => n.html.slice(0, 120)),
            help: v.help,
          })))`)
        assert.deepEqual(
          violations,
          [],
          `${target.label} (${viewport.name}) WCAG 2a/2aa axe violations: ${JSON.stringify(violations)}`,
        )

        assert.deepEqual(consoleErrors, [], `${target.label} (${viewport.name}) console errors: ${consoleErrors.join('; ')}`)
        assert.deepEqual(exceptions, [], `${target.label} (${viewport.name}) uncaught exceptions: ${exceptions.join('; ')}`)
        console.log(`PASS ${target.label} [${viewport.name}] h1="${ready}" axe_violations=0 console_errors=0`)
      }
    }
  } finally {
    await browser.close()
    await servers.close()
  }
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
