export const routes = Object.freeze({
  home: '/',
  workspace: '/app',
  operations: '/ops',
  signIn: '/app/sign-in',
  signUp: '/app/sign-up',
  account: '/app/settings/account',
  workspacePresentation: '/app/presentation',
  apiPresentation: '/api/presentation',
  authPresentation: '/app/auth/config',
  authSession: '/api/auth/session',
  authAccount: '/api/auth/account',
  privacy: '/api/privacy',
  privacyConsent: '/api/privacy/consent',
  privacySettings: '/app/settings/privacy',
  eligibility: '/api/eligibility',
  eligibilityAttestation: '/api/eligibility/attestation',
  terms: '/terms',
  privacyPage: '/privacy',
  apiPublicLegal: '/api/legal',
  apiPublicCommerce: '/api/commerce/routes',
  apiApproveCommerce: '/api/ops/commerce/approve',
  commerceOffers: '/api/commerce/offer',
  commercePassStatus: '/api/commerce/pass',
  workspaceLegal: '/app/legal',
  policy: '/api/policy',
  policyAcceptance: '/api/policy/acceptance',
  policySettings: '/app/settings/policy',
} as const)

function under(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

export function isWorkspacePath(pathname: string) {
  return under(pathname, routes.workspace) || under(pathname, routes.operations)
}

export function isAuthApiPath(pathname: string) {
  return pathname === routes.authSession || pathname === routes.authAccount ||
    pathname === routes.privacy || pathname === routes.privacyConsent ||
    pathname === routes.eligibility || pathname === routes.eligibilityAttestation ||
    pathname === routes.policy || pathname === routes.policyAcceptance ||
    pathname === routes.commerceOffers || pathname === routes.commercePassStatus
}

export function isAuthShellPath(pathname: string) {
  return pathname === routes.workspace || pathname === routes.account ||
    pathname === routes.signUp || pathname === routes.signIn ||
    pathname === routes.privacySettings || pathname === routes.policySettings
}

export function authContinuation(search: string) {
  return new URLSearchParams(search).get('continue') === 'import' ? '?continue=import' : ''
}
