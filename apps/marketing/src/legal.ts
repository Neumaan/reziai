import { readPresentationSourceDeployment, readSiteDeployment } from '@resume-studio/config/deployment'
import {
  fetchLegalProjectionSnapshot, safeLegalProjection, seedLegalProjection,
} from '@resume-studio/config/projection'
import { routes } from '@resume-studio/config/routes'

export async function loadMarketingLegal(bindings: unknown, transport: typeof fetch = fetch) {
  let site: ReturnType<typeof readSiteDeployment>
  try {
    site = readSiteDeployment(bindings)
  } catch {
    return seedLegalProjection
  }
  const source = readPresentationSourceDeployment(bindings)
  if (!source || source.environment !== site.environment) {
    return seedLegalProjection
  }
  const snapshot = await fetchLegalProjectionSnapshot(
    source.apiOrigin,
    source.environment,
    source.timeoutMs,
    transport,
    routes.apiPublicLegal,
  )
  return safeLegalProjection(snapshot, source.environment)
}
