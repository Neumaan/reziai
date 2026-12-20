import { z } from 'zod'

export const authPresentationSchema = z.strictObject({
  version: z.literal('auth-presentation.1'),
  publishableKey: z.string().regex(/^pk_test_[A-Za-z0-9_-]+$/).max(512),
  issuer: z.url(),
  publicSignup: z.literal(false),
  copy: z.strictObject({
    signIn: z.string().min(1).max(80),
    signupClosed: z.string().min(1).max(80),
    existingAccount: z.string().min(1).max(80),
  }),
})

export function authPresentation(deployment: { publishableKey: string; issuer: string }) {
  return authPresentationSchema.parse({
    version: 'auth-presentation.1',
    publishableKey: deployment.publishableKey,
    issuer: deployment.issuer,
    publicSignup: false,
    copy: {
      signIn: 'Sign in to Resume Studio',
      signupClosed: 'Signup is closed',
      existingAccount: 'Sign in to an existing account',
    },
  })
}
