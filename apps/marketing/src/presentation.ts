import { readPresentationSourceDeployment, readSiteDeployment } from '@resume-studio/config/deployment'
import {
  fetchPresentationSnapshot,
  safePresentationProjection,
  seedPresentationProjection,
} from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'

export async function loadMarketingPresentation(bindings: unknown, transport: typeof fetch = fetch) {
  try {
    const site = readSiteDeployment(bindings)
    const source = readPresentationSourceDeployment(bindings)
    if (!source) return seedPresentationProjection
    const snapshot = await fetchPresentationSnapshot(
      source.apiOrigin,
      site.environment,
      source.timeoutMs,
      transport,
      routes.apiPresentation,
    )
    return safePresentationProjection(snapshot, site.environment)
  } catch {
    return seedPresentationProjection
  }
}
