import type { z } from 'zod'
import { routes } from '@resume-studio/config/routes'
import { authError, authIngress, sessionResult, setupInput, verifiedAccount } from './auth.ts'
import { eligibilityError, eligibilityInput, eligibilityReceipt, eligibilityView } from './eligibility.ts'
import {
  policyAcceptanceInput, policyAcceptanceReceipt, policyError, policyQueryInput, policyView,
} from './policy.ts'
import { consentInput, consentReceipt, privacyError, privacyView } from './privacy.ts'
import {
  checkoutAdmissionRequest, checkoutAdmissionView, checkoutDispatchRequest, checkoutDispatchView,
  checkoutQuoteQuery, checkoutQuoteView, checkoutStatus, checkoutWriteError, checkoutWriteErrorHttpStatus,
  passStatus, passStatusError, passStatusErrorHttpStatus,
} from './commerce.ts'

export type GatewayRouteSpec = Readonly<{
  path: string
  method: 'GET' | 'POST'
  action?: string
  bodyLimit?: number
  query?: z.ZodType
  input?: z.ZodType
  successSchema: z.ZodType
  errorSchema: z.ZodType
  errorStatuses?: Readonly<Record<string, number>>
}>

export const gatewayRouteList: readonly GatewayRouteSpec[] = Object.freeze([
  Object.freeze({
    path: routes.authSession,
    method: 'GET',
    successSchema: sessionResult,
    errorSchema: authError,
  }),
  Object.freeze({
    path: routes.authAccount,
    method: 'POST',
    action: authIngress.setup,
    bodyLimit: authIngress.setupBodyLimit,
    input: setupInput,
    successSchema: verifiedAccount,
    errorSchema: authError,
  }),
  Object.freeze({
    path: routes.privacy,
    method: 'GET',
    successSchema: privacyView,
    errorSchema: privacyError,
  }),
  Object.freeze({
    path: routes.privacyConsent,
    method: 'POST',
    action: authIngress.privacy,
    bodyLimit: authIngress.privacyBodyLimit,
    input: consentInput,
    successSchema: consentReceipt,
    errorSchema: privacyError,
  }),
  Object.freeze({
    path: routes.eligibility,
    method: 'GET',
    successSchema: eligibilityView,
    errorSchema: eligibilityError,
  }),
  Object.freeze({
    path: routes.eligibilityAttestation,
    method: 'POST',
    action: authIngress.eligibility,
    bodyLimit: authIngress.eligibilityBodyLimit,
    input: eligibilityInput,
    successSchema: eligibilityReceipt,
    errorSchema: eligibilityError,
  }),
  Object.freeze({
    path: routes.policy,
    method: 'GET',
    query: policyQueryInput,
    successSchema: policyView,
    errorSchema: policyError,
  }),
  Object.freeze({
    path: routes.apiPassStatus,
    method: 'GET',
    successSchema: passStatus,
    errorSchema: passStatusError,
    errorStatuses: passStatusErrorHttpStatus,
  }),
  Object.freeze({
    path: routes.apiCheckoutStatus,
    method: 'GET',
    successSchema: checkoutStatus,
    errorSchema: passStatusError,
    errorStatuses: passStatusErrorHttpStatus,
  }),
  Object.freeze({
    path: routes.apiCheckoutQuote,
    method: 'GET',
    query: checkoutQuoteQuery,
    successSchema: checkoutQuoteView,
    errorSchema: checkoutWriteError,
    errorStatuses: checkoutWriteErrorHttpStatus,
  }),
  Object.freeze({
    path: routes.apiCheckoutAdmission,
    method: 'POST',
    action: authIngress.commerce,
    bodyLimit: authIngress.commerceBodyLimit,
    input: checkoutAdmissionRequest,
    successSchema: checkoutAdmissionView,
    errorSchema: checkoutWriteError,
    errorStatuses: checkoutWriteErrorHttpStatus,
  }),
  Object.freeze({
    path: routes.apiCheckoutDispatch,
    method: 'POST',
    action: authIngress.commerce,
    bodyLimit: authIngress.commerceBodyLimit,
    input: checkoutDispatchRequest,
    successSchema: checkoutDispatchView,
    errorSchema: checkoutWriteError,
    errorStatuses: checkoutWriteErrorHttpStatus,
  }),
  Object.freeze({
    path: routes.policyAcceptance,
    method: 'POST',
    action: authIngress.policy,
    bodyLimit: authIngress.policyBodyLimit,
    input: policyAcceptanceInput,
    successSchema: policyAcceptanceReceipt,
    errorSchema: policyError,
  }),
])

const routeIndex = new Map<string, GatewayRouteSpec>(gatewayRouteList.map((route) => [route.path, route]))

export const gatewayRoutes: Readonly<Record<string, GatewayRouteSpec>> = Object.freeze(
  Object.fromEntries(gatewayRouteList.map((route) => [route.path, route])),
)

export function matchGatewayRoute(pathname: string): GatewayRouteSpec | undefined {
  return routeIndex.get(pathname)
}
