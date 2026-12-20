import { defineMiddleware } from 'astro:middleware'
import { env } from 'cloudflare:workers'
import { readSiteDeployment } from '@resume-studio/config/deployment'
import { isAuthApiPath, isWorkspacePath } from '@resume-studio/config/routes'

import { forwardAuth } from './auth-gateway.ts'

export const onRequest = defineMiddleware(({ request, url }, next) => {
  let origin: string
  try {
    origin = readSiteDeployment(env).origin
  } catch {
    return new Response('Resume Studio unavailable', { status: 503, headers: { 'Cache-Control': 'no-store' } })
  }

  if (url.origin !== origin) {
    return new Response('Not found', { status: 404 })
  }
  if (isAuthApiPath(url.pathname)) return forwardAuth(request, env)
  if (isWorkspacePath(url.pathname)) {
    return env.WORKSPACE?.fetch(request) ??
      new Response('Workspace unavailable', {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
      })
  }

  return next()
})
