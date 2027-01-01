import { authIngress } from '@resume-studio/api-contract/auth'
import { checkoutStatus } from '@resume-studio/api-contract/commerce'
import { governanceContract } from '@resume-studio/api-contract/governance'
import { createClerkVerifier } from '@resume-studio/auth'
import { routes } from '@resume-studio/config/routes'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment, fixtureBindings, providerSession, sessionToken } from '../../../packages/auth/tests/fixtures.ts'
import type { AuthDependencies } from '../src/auth.ts'
import type { CommerceStore } from '@resume-studio/db/commerce'
import type { createGovernance } from '@resume-studio/db/governance'
import { createApi } from '../src/app.ts'

export function checkoutStatusFixture(commerce: CommerceStore, store: AuthDependencies['store'], subject: string,
  operator?: { governance: ReturnType<typeof createGovernance>; subject: string }) {
  const operatorSession = 'sess_settingsBoundary'
  const gatewayHeaders = {
    [authIngress.gateway]: deployment.gatewaySecret,
    [authIngress.clientIp]: '127.0.0.1',
    origin: deployment.origin,
    'sec-fetch-site': 'same-origin',
  }
  const { app } = createApi(fixtureBindings, async () => {}, {
    deployment,
    clerk: createClerkVerifier(deployment, async (url) => {
      const id = new URL(String(url)).pathname.split('/').at(-1)
      return Response.json(providerSession({ id, user_id: id === operatorSession ? operator?.subject : subject }))
    }),
    store,
    limiter: { reserve: async () => () => undefined },
    runtimeContext: verificationRuntimeContext(deployment),
    currentRuntime: () => verificationRuntimeFixture('test'),
  }, operator?.governance, undefined, undefined, { commerce })

  return {
    close: () => app.close(),
    settings(action: 'validate' | 'publish', payload: string) {
      if (!operator) throw new Error('A governance actor is required')
      return app.inject({
        method: 'POST',
        url: governanceContract[action]['~orpc'].route.path!,
        headers: {
          ...gatewayHeaders,
          [authIngress.action]: authIngress.governance,
          'content-type': 'application/json',
          cookie: `__session=${sessionToken({ sub: operator.subject, sid: operatorSession })}`,
        },
        payload,
      })
    },
    async read() {
      const response = await app.inject({
        method: 'GET',
        url: routes.apiCheckoutStatus,
        headers: {
          ...gatewayHeaders,
          cookie: `__session=${sessionToken({ sub: subject })}`,
        },
      })
      return { statusCode: response.statusCode, view: checkoutStatus.safeParse(response.json()) }
    },
  }
}
