import { randomUUID } from 'node:crypto'

// Topic 7.8 §2.1 (pre-auth ingress): an isolated provider bucket on the
// established trusted-ingress throttle pattern. Admission is derived from the
// trusted source address and the bound deployment; untrusted forwarding claims
// are stripped by the transport before this point. The immutable ceilings cap
// the limiter itself, and the published (stricter, or equal) policy is applied
// after the scoped policy read.
export const ingressImmutableCeilings = {
  ingressSourcePerMinute: 60,
  ingressDeploymentPerMinute: 120,
  ingressConcurrent: 4,
} as const

export type DodoIngressLimits = {
  ingressSourcePerMinute: number
  ingressDeploymentPerMinute: number
  ingressConcurrent: number
}

export type DodoIngressLimiter = {
  reserve(source: string, deploymentId: string, limits: DodoIngressLimits,
    durationMs: number, signal: AbortSignal): Promise<() => Promise<void>>
}

type Window = { requests: number[]; concurrent: number[] }

// The in-process isolated provider bucket. A single verifier process is the
// sole admitted caller for its deployment's private ingress, so the
// fixed-window composition inside one process enforces the per-source and
// per-deployment ceilings without an external limiter. Every admission is
// bounded by the request deadline; missing authority fails closed.
export function createLocalDodoIngressLimiter(now: () => number = Date.now): DodoIngressLimiter {
  const windows = new Map<string, Window>()
  const sweep = (window: Window, at: number) => {
    window.requests = window.requests.filter((stamp) => at - stamp < 60_000)
    window.concurrent = window.concurrent.filter((lease) => lease > at)
  }
  const bucket = (key: string) => {
    let window = windows.get(key)
    if (!window) {
      window = { requests: [], concurrent: [] }
      windows.set(key, window)
    }
    return window
  }
  return {
    async reserve(source, deploymentId, limits, durationMs, signal) {
      signal.throwIfAborted()
      if (!Number.isInteger(limits.ingressSourcePerMinute) || !Number.isInteger(limits.ingressDeploymentPerMinute) ||
          !Number.isInteger(limits.ingressConcurrent) ||
          limits.ingressSourcePerMinute < 1 || limits.ingressDeploymentPerMinute < 1 || limits.ingressConcurrent < 1 ||
          limits.ingressSourcePerMinute > ingressImmutableCeilings.ingressSourcePerMinute ||
          limits.ingressDeploymentPerMinute > ingressImmutableCeilings.ingressDeploymentPerMinute ||
          limits.ingressConcurrent > ingressImmutableCeilings.ingressConcurrent) {
        throw new Error('Provider ingress limiter unavailable')
      }
      const at = now()
      const sourceWindow = bucket(`source:{${source}}`)
      const deploymentWindow = bucket(`deployment:{${deploymentId}}`)
      sweep(sourceWindow, at)
      sweep(deploymentWindow, at)
      const sourceNext = sourceWindow.requests[0] !== undefined ? at - sourceWindow.requests[0] : 60_000
      const deploymentNext = deploymentWindow.requests[0] !== undefined ? at - deploymentWindow.requests[0] : 60_000
      const sourceFull = sourceWindow.requests.length >= limits.ingressSourcePerMinute
      const deploymentFull = deploymentWindow.requests.length >= limits.ingressDeploymentPerMinute
      // The concurrency ceiling is per deployment (§2.1: at most four admitted
      // requests concurrently per deployment).
      const concurrentFull = deploymentWindow.concurrent.length >= limits.ingressConcurrent
      if (sourceFull || deploymentFull || concurrentFull) {
        const waitMs = sourceFull || deploymentFull
          ? Math.max(1, 60_000 - Math.max(sourceNext, deploymentNext))
          : 1
        throw new DodoIngressLimited(Math.ceil(waitMs / 1000))
      }
      const admission = randomUUID()
      const leaseUntil = at + durationMs
      sourceWindow.requests.push(at)
      deploymentWindow.requests.push(at)
      deploymentWindow.concurrent.push(leaseUntil)
      let released = false
      return async () => {
        if (released) return
        released = true
        deploymentWindow.concurrent = deploymentWindow.concurrent.filter((lease) => lease !== leaseUntil)
      }
    },
  }
}

export class DodoIngressLimited extends Error {
  readonly retryAfterSeconds: number

  constructor(retryAfterSeconds: number) {
    super('Provider ingress limit reached')
    this.retryAfterSeconds = retryAfterSeconds
  }
}
