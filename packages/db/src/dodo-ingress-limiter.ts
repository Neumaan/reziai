import { providerOperationCeilings, type ProviderOperations } from '@resume-studio/config/provider-operations'

type Limits = Pick<ProviderOperations, 'ingressSourcePerMinute' | 'ingressDeploymentPerMinute' | 'ingressConcurrent'>
type Lease = (() => Promise<void>) & { apply(limits: Limits): void }
export type DodoIngressLimiter = {
  reserve(source: string, deploymentId: string, limits: Limits, durationMs: number, signal: AbortSignal): Promise<Lease>
}

export class DodoIngressLimited extends Error {
  readonly retryAfterSeconds: number
  constructor(seconds: number) {
    super('Provider ingress limit reached')
    this.retryAfterSeconds = seconds
  }
}

type Admission = { at: number; source: string }
type Bucket = { starts: Admission[]; active: Set<Admission> }

// The same admission is counted once across both gates. A timed-out request
// continues occupying its slot until teardown. Source cardinality is bounded
// by the deployment window, including on rejected requests.
export function createLocalDodoIngressLimiter(now: () => number = () => performance.now()): DodoIngressLimiter {
  const deployments = new Map<string, Bucket>()
  return {
    async reserve(source, deploymentId, limits, durationMs, signal) {
      signal.throwIfAborted()
      if (durationMs <= 0) throw new Error('Expired ingress')
      const bucket: Bucket = deployments.get(deploymentId) ?? { starts: [], active: new Set() }
      deployments.set(deploymentId, bucket)
      const at = now()
      bucket.starts = bucket.starts.filter(start => at - start.at < 60_000)
      const entry = { at, source }
      // Earlier admissions keep their rank when a concurrent read finishes later.
      const previous = bucket.starts.slice()
      const active = [...bucket.active]
      function apply(policy: Limits) {
        for (const name of ['ingressSourcePerMinute', 'ingressDeploymentPerMinute', 'ingressConcurrent'] as const) {
          if (!Number.isInteger(policy[name]) || policy[name] < 1 || policy[name] > providerOperationCeilings[name]) {
            throw new Error('Invalid admission limits')
          }
        }
        const times = previous.filter(start => start.source === source)
        const oldest = Math.max(previous[previous.length - policy.ingressDeploymentPerMinute]?.at ?? -Infinity,
          times[times.length - policy.ingressSourcePerMinute]?.at ?? -Infinity)
        if (Number.isFinite(oldest)) throw new DodoIngressLimited(Math.ceil((60_000 - (at - oldest)) / 1000))
        if (active.filter(other => bucket.active.has(other)).length >= policy.ingressConcurrent) {
          throw new DodoIngressLimited(1)
        }
      }
      apply(limits)
      bucket.starts.push(entry)
      bucket.active.add(entry)
      return Object.assign(async () => { bucket.active.delete(entry) }, { apply })
    },
  }
}
