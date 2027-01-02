import { routes } from './routes.ts'

export const settingsSections = ['identity', 'presentation', 'privacy', 'eligibility', 'legal', 'commerce'] as const
export type PolicySection = typeof settingsSections[number]

export const capabilityRegistry = {
  'public.presentation': {
    owner: 'RS-006', policy: 'presentation', scope: 'public', dependencies: [],
    entryPoints: [routes.home, routes.workspacePresentation],
    deployment: 'workspace-presentation', qualification: 'theme-contrast',
  },
  'identity.session': {
    owner: 'RS-002', policy: 'identity', scope: 'server', dependencies: [],
    entryPoints: [routes.authSession, routes.signIn, routes.authPresentation],
    deployment: 'identity-verification', qualification: 'identity-verification',
  },
  'identity.restricted-enrollment': {
    owner: 'RS-002', policy: 'identity', scope: 'server', dependencies: ['identity.session'],
    entryPoints: [routes.authAccount],
    deployment: 'identity-verification', qualification: 'identity-verification',
  },
  'privacy.controls': {
    owner: 'RS-004', policy: 'privacy', scope: 'server', dependencies: ['identity.session'],
    entryPoints: [routes.privacy, routes.privacyConsent, routes.privacySettings],
    deployment: 'privacy-controls', qualification: 'privacy-controls.1',
  },
  'eligibility.adult-market': {
    owner: 'RS-002', policy: 'eligibility', scope: 'server', dependencies: ['identity.session'],
    entryPoints: [routes.eligibility, routes.eligibilityAttestation, routes.workspace],
    deployment: 'market-adult-eligibility', qualification: 'market-adult-eligibility',
  },
  'policy.acceptance': {
    owner: 'RS-004', policy: 'legal', scope: 'server', dependencies: ['identity.session'],
    entryPoints: [routes.terms, routes.privacyPage, routes.policy, routes.policyAcceptance],
    deployment: 'legal-policy-acceptance', qualification: 'legal-policy-acceptance',
  },
  'commerce.seller-routes': {
    owner: 'RS-005', policy: 'commerce', scope: 'server',
    dependencies: ['identity.session', 'eligibility.adult-market', 'policy.acceptance'],
    entryPoints: [routes.apiPublicCommerce], deployment: 'commerce-routes', qualification: 'commerce-seller-route',
  },
  'commerce.offers': {
    owner: 'RS-005', policy: 'commerce', scope: 'server',
    dependencies: ['identity.session', 'eligibility.adult-market', 'policy.acceptance', 'commerce.seller-routes'],
    entryPoints: [routes.apiPublicOffers, routes.apiPassStatus, routes.apiCheckoutStatus], deployment: 'commerce-offers',
    qualification: 'commerce-seller-route',
  },
} as const satisfies Record<string, {
  owner: string
  policy: PolicySection
  scope: 'public' | 'server'
  dependencies: readonly string[]
  entryPoints: readonly string[]
  deployment: string
  qualification: string
}>

export type CapabilityId = keyof typeof capabilityRegistry
export const capabilityIds: readonly CapabilityId[] = Object.freeze(Object.keys(capabilityRegistry) as CapabilityId[])

export function orderCapabilities(registry: Record<CapabilityId, { dependencies: readonly CapabilityId[] }>) {
  const visiting = new Set<CapabilityId>()
  const visited = new Set<CapabilityId>()
  const ordered: CapabilityId[] = []
  function visit(id: CapabilityId) {
    if (visiting.has(id)) throw new Error('Capability dependency cycle')
    if (visited.has(id)) return
    if (!Object.hasOwn(registry, id)) throw new Error('Unknown capability dependency')
    visiting.add(id)
    for (const dependency of registry[id].dependencies) visit(dependency)
    visiting.delete(id)
    visited.add(id)
    ordered.push(id)
  }
  for (const id of capabilityIds) visit(id)
  return ordered
}
