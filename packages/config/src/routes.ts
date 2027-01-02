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
  apiPublicOffers: '/api/commerce/offers',
  apiPassStatus: '/api/commerce/pass',
  apiCheckoutStatus: '/api/commerce/checkout-status',
  apiCheckoutQuote: '/api/commerce/checkout/quote',
  apiCheckoutAdmission: '/api/commerce/checkout',
  apiCheckoutDispatch: '/api/commerce/checkout/dispatch',
  checkoutStatus: '/app/checkout/status',
  apiApproveCommerce: '/api/ops/commerce/approve',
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
    pathname === routes.apiPassStatus || pathname === routes.apiCheckoutStatus ||
    pathname === routes.apiCheckoutQuote || pathname === routes.apiCheckoutAdmission ||
    pathname === routes.apiCheckoutDispatch
}

export function isAuthShellPath(pathname: string) {
  return pathname === routes.workspace || pathname === routes.account ||
    pathname === routes.signUp || pathname === routes.signIn ||
    pathname === routes.privacySettings || pathname === routes.policySettings ||
    pathname === routes.checkoutStatus
}

// Topic 12.3 §6 (checkpoint 12.3.1): the hosted-checkout return destinations are
// navigation only. The buyer follows a provider redirect back to one of these paths,
// and the browser strips the checkout UUID, callback outcome and any query data before
// redirecting to the canonical account-status page — no return signal carries authority.
const checkoutReturnPath = /^\/app\/checkout\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:success|cancel)$/

export function isCheckoutReturnPath(pathname: string) {
  return checkoutReturnPath.test(pathname)
}

export function authContinuation(search: string) {
  return new URLSearchParams(search).get('continue') === 'import' ? '?continue=import' : ''
}
