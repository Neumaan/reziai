import { authIngress } from '@resume-studio/api-contract/auth'
import { checkoutStatus } from '@resume-studio/api-contract/commerce'
import { createClerkVerifier } from '@resume-studio/auth'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import type { AuthDependencies } from '../src/auth.ts'
import type { CommerceStore } from '@resume-studio/db/commerce'
import { createApi } from '../src/app.ts'

export function checkoutStatusFixture(commerce: CommerceStore, store: AuthDependencies['store'], subject: string) {
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async () => Response.json(providerSession({ user_id: subject }))),
    store,
    limiter: { reserve: async () => () => undefined },
    runtimeContext: verificationRuntimeContext(deployment),
    currentRuntime: () => verificationRuntimeFixture('test'),
  }, undefined, undefined, undefined, { commerce })

  return {
    close: () => app.close(),
    async read() {
      const response = await app.inject({
        method: 'GET',
        url: routes.apiCheckoutStatus,
        headers: {
          [authIngress.gateway]: deployment.gatewaySecret,
          [authIngress.clientIp]: '127.0.0.1',
          origin: deployment.origin,
          'sec-fetch-site': 'same-origin',
          cookie: `__session=${sessionToken({ sub: subject })}`,
        },
      })
      return { statusCode: response.statusCode, view: checkoutStatus.safeParse(response.json()) }
    },
  }
}
