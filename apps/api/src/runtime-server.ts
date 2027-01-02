import {
  DeploymentConfigError,
  readServerAuthDeployment,
  readServerDatabaseDeployments,
  readVerifierSocketDirectory,
} from '@resume-studio/config/deployment'
import { readIdentityPolicy } from '@resume-studio/config/auth-policy'
import { readOrdinaryCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import type { PublicOffersProjection } from '@resume-studio/config/commerce-offers'
import { seedLegalProjectionSnapshot, seedProjectionSnapshot } from '@resume-studio/config/projection'
import { readRuntime, verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { connectDatabase } from '@resume-studio/db'
import { createCommerceStore } from '@resume-studio/db/commerce'
import { createExpirySweep } from '@resume-studio/db/commerce-expiry-sweep'
import { createDodoPrivateClient } from '@resume-studio/db/dodo-private-invocation'
import { createEligibilityStore } from '@resume-studio/db/eligibility'
import { createGovernanceAuthorityConnection, createPublicationGovernance } from '@resume-studio/db/governance'
import { createIdentityStore } from '@resume-studio/db/identity'
import { createOutboxDelivery } from '@resume-studio/db/outbox'
import { createPolicyStore } from '@resume-studio/db/policy'
import { createPrivacyStore } from '@resume-studio/db/privacy'
import { createPublicationPresentationRefresh } from '@resume-studio/db/refresh'
import { createClerkVerifier } from '@resume-studio/auth'
import { createAuthLimiter } from '@resume-studio/rate-limit'
import type { AuthLimiter } from '@resume-studio/rate-limit'
import { createApi } from './app.ts'
import type { AuthDependencies, PublishedRuntimeReader } from './auth.ts'

export type ServerStartOptions = {
  host?: string
  port?: number
  listen?: boolean
  transport?: typeof fetch
  limiter?: AuthLimiter
  skipProviderBindingCheck?: boolean
  report?: AuthDependencies['report']
  /**
   * Topic 12.3 (checkpoint 12.3.2): the commerce credential matcher for a composed
   * provider runtime (the Dodo fixture/world composition). The deployed composition
   * derives its own ordinary credentials from the bindings; this seam never changes
   * the deployment contract.
   */
  commerceCredentials?: { matches(provider: string, apiRef: string, webhookRef: string): boolean }
}

export async function createConfiguredApiServer(bindings: unknown, options: ServerStartOptions = {}) {
  const databases = readServerDatabaseDeployments(bindings)
  const identityDeployment = readServerAuthDeployment(bindings)
  const hasCapabilityDb = Boolean(databases.governance || databases.privacy || databases.eligibility || databases.policy || databases.commerce)
  if (hasCapabilityDb && !identityDeployment) {
    throw new DeploymentConfigError(['AUTH_MODE'])
  }
  const commerceCredentials = databases.commerce
    ? options.commerceCredentials ?? readOrdinaryCommerceCredentials(bindings)
    : undefined

  const pools: ReturnType<typeof connectDatabase>[] = []
  const identityPool = connectDatabase(databases.identity)
  pools.push(identityPool)
  const governancePool = databases.governance ? connectDatabase(databases.governance) : undefined
  const governanceAuthority = databases.authority
    ? createGovernanceAuthorityConnection(databases.authority, databases.authorityBudget)
    : undefined
  if (governancePool) pools.push(governancePool)
  const privacyPool = databases.privacy ? connectDatabase(databases.privacy) : undefined
  if (privacyPool) pools.push(privacyPool)
  const eligibilityPool = databases.eligibility ? connectDatabase(databases.eligibility) : undefined
  if (eligibilityPool) pools.push(eligibilityPool)
  const policyPool = databases.policy ? connectDatabase(databases.policy) : undefined
  if (policyPool) pools.push(policyPool)
  const commercePool = databases.commerce ? connectDatabase(databases.commerce) : undefined
  if (commercePool) pools.push(commercePool)

  let outboxTimer: ReturnType<typeof setInterval> | undefined
  let inFlightDrain: Promise<void> | undefined
  let expirySweep: ReturnType<typeof createExpirySweep> | undefined

  async function closeAll() {
    if (outboxTimer) {
      clearInterval(outboxTimer)
      outboxTimer = undefined
    }
    if (inFlightDrain) {
      await inFlightDrain.catch(() => undefined)
    }
    // The bounded expiry pass stops with this runtime: cancel outstanding work and
    // await confirmed cleanup before the pools close (Topic 12.3 §2.7).
    await expirySweep?.stop()
    await Promise.allSettled([...pools.map((pool) => pool.close()), governanceAuthority?.close()])
  }

  try {
    let auth: AuthDependencies | undefined
    let readiness = identityPool.checkReadiness
    let governance: ReturnType<typeof createPublicationGovernance> | undefined
    let privacy: ReturnType<typeof createPrivacyStore> | undefined
    let eligibility: ReturnType<typeof createEligibilityStore> | undefined
    let policyStore: ReturnType<typeof createPolicyStore> | undefined
    let commerce: ReturnType<typeof createCommerceStore> | undefined
    let checkoutDispatchClient: ReturnType<typeof createDodoPrivateClient> | undefined
    let publishedRuntime: PublishedRuntimeReader | undefined
    let readPresentationSnapshot: (() => ReturnType<typeof seedProjectionSnapshot>) | undefined
    let readLegalSnapshot:
      | (() => ReturnType<typeof seedLegalProjectionSnapshot> | Promise<ReturnType<typeof seedLegalProjectionSnapshot>>)
      | undefined
    let readPublicOffers: (() => Promise<PublicOffersProjection | undefined>) | undefined
    let drainOutbox: (() => Promise<void>) | undefined

    if (identityDeployment) {
      const env = identityDeployment.environment
      const store = createIdentityStore(identityPool.db)
      const clerk = createClerkVerifier(identityDeployment, options.transport)
      const runtimeContext = verificationRuntimeContext(identityDeployment)
      const readinessChecks: Array<() => Promise<void>> = [store.checkReadiness]

      if (governancePool) {
        const publicationConfig = {
          environment: env as 'development' | 'test',
          issuer: identityDeployment.issuer,
          deploymentId: databases.deploymentId!,
          runtimeContext: commercePool ? {
            ...runtimeContext,
            supportedCapabilities: [...runtimeContext.supportedCapabilities,
              'commerce.seller-routes' as const, 'commerce.offers' as const],
          } : runtimeContext,
          commerceCredentials,
        }
        const governanceStore = createPublicationGovernance(governancePool.db, publicationConfig, governanceAuthority)
        readinessChecks.push(governanceStore.checkReadiness)
        if (env === 'test') {
          governance = governanceStore
        }
        // Topic 12.1 §5 12.1.4: the offers projection endpoint reads the publication store's
        // sole authoritative readPublicOffers (no caller input) exactly as the runtime reader
        // and legal snapshot expose their dedicated projections.
        readPublicOffers = governanceStore.readPublicOffers
        const delivery = createOutboxDelivery(governancePool.db, {
          environment: publicationConfig.environment,
          maxAttempts: 5,
          leaseMs: 5_000,
          baseBackoffMs: 100,
          maxBackoffMs: 2_000,
        })
        const presentation = createPublicationPresentationRefresh(governancePool.db, publicationConfig)
        let drainRequested = false
        drainOutbox = async () => {
          if (inFlightDrain) {
            drainRequested = true
            await inFlightDrain
            return
          }
          inFlightDrain = (async () => {
            try {
              do {
                drainRequested = false
                for (let batch = 0; batch < 10; batch++) {
                  const result = await delivery.deliver(presentation.refresh, databases.outboxBatchSize)
                  if (result.claimed < databases.outboxBatchSize) break
                }
              } while (drainRequested)
            } catch {
              console.error('Outbox presentation refresh failed')
            } finally {
              inFlightDrain = undefined
            }
          })()
          await inFlightDrain
        }
        readPresentationSnapshot = () => presentation.cache.read()
        readLegalSnapshot = () => presentation.readLiveLegalSnapshot()
        publishedRuntime = governanceStore.readPublishedRuntime

        if (privacyPool) {
          privacy = createPrivacyStore(privacyPool.db, publicationConfig)
          readinessChecks.push(privacy.checkReadiness)
        }
        if (eligibilityPool) {
          eligibility = createEligibilityStore(eligibilityPool.db, publicationConfig)
          readinessChecks.push(eligibility.checkReadiness)
        }
        if (policyPool) {
          policyStore = createPolicyStore(policyPool.db, publicationConfig)
          readinessChecks.push(policyStore.checkReadiness)
        }
        if (commercePool) {
          commerce = createCommerceStore(commercePool.db, publicationConfig, commerceCredentials)
          readinessChecks.push(commerce.checkReadiness)
          // Topic 12.3 §§1.3/5.3 (checkpoint 12.3.2): the first-dispatch private client
          // toward the isolated provider-verifier socket. The composition is the local
          // fixture identity (the verifier of this environment runs as this service user);
          // the hardened distinct-uid production composition stays behind the closed
          // external qualification gates. Without the socket binding the dispatch route
          // answers with the deterministic pre-start checkout_unavailable refusal — the
          // expiry pass and every read stay available.
          const socketDirectory = readVerifierSocketDirectory({
            COMMERCE_VERIFIER_SOCKET_DIR: (bindings as Record<string, unknown> | null)?.COMMERCE_VERIFIER_SOCKET_DIR,
          })
          if (socketDirectory) {
            checkoutDispatchClient = createDodoPrivateClient({
              socketDirectory,
              deployment: { environment: env as 'test' | 'development', deploymentId: databases.deploymentId! },
              expectedVerifierUid: process.getuid!(),
              callerGid: process.getgid!(),
              launcherUid: process.getuid!(),
            })
          }
        }

        await Promise.all(readinessChecks.map((check) => check()))

        // Topic 12.3 §2.7 (checkpoint 12.3.2): the bounded expiry pass starts after the
        // sixth-pool readiness check and stops with this runtime. It runs wherever this
        // slice admits checkouts, including with no verifier configured, and reads the
        // effective typed `commerce.checkoutExpirySweep` slice from the published
        // runtime before every pass; the bounded max(10s, outbox poll) fallback with one
        // candidate per pass covers a missing, invalid or unreadable policy.
        if (commerce) {
          const runtimeReader = publishedRuntime
          expirySweep = createExpirySweep(commerce, {
            readPolicy: runtimeReader
              ? async () => (await runtimeReader()).commerce?.checkoutExpirySweep
              : () => undefined,
            fallbackIntervalMs: databases.outboxPollIntervalMs,
            report: (event) => console.info(JSON.stringify(event)),
          })
          expirySweep.start()
        }

        const initialSnapshot = await presentation.hydrate()
        await drainOutbox()
        const bootstrapFixture = verificationRuntimeFixture(env)
        const startupPolicy = readIdentityPolicy(
          initialSnapshot?.policies.identity?.policy ?? bootstrapFixture.policies.identity.policy,
          identityDeployment,
        )
        if (!options.skipProviderBindingCheck) {
          await clerk.verifyBinding(startupPolicy)
        }
        outboxTimer = setInterval(() => {
          void drainOutbox?.()
        }, databases.outboxPollIntervalMs)
        outboxTimer.unref()
      } else {
        const fixture = verificationRuntimeFixture(env)
        const policy = readIdentityPolicy(fixture.policies.identity.policy, identityDeployment)
        readRuntime(fixture, runtimeContext)
        await store.checkReadiness()
        if (!options.skipProviderBindingCheck) {
          await clerk.verifyBinding(policy)
        }
        readPresentationSnapshot = () => seedProjectionSnapshot(env)
        readLegalSnapshot = () => seedLegalProjectionSnapshot(env)
      }

      readiness = async () => {
        await Promise.all(readinessChecks.map((check) => check()))
      }

      auth = {
        deployment: identityDeployment,
        clerk,
        store,
        limiter: options.limiter ?? createAuthLimiter(identityDeployment, options.transport),
        runtimeContext,
        currentRuntime: publishedRuntime
          ? () => { throw new Error('Published runtime is authoritative when governance DB is configured') }
          : () => verificationRuntimeFixture(identityDeployment.environment),
        report: options.report ?? ((event) => console.info(JSON.stringify(event))),
      }
    }

    const { app, deployment } = createApi(
      bindings,
      readiness,
      auth,
      governance,
      privacy,
      eligibility,
      { publishedRuntime, readPresentationSnapshot, readLegalSnapshot, readPublicOffers, policy: policyStore, commerce,
        checkoutDispatchClient },
    )
    app.addHook('onClose', async () => {
      await closeAll()
    })

    if (options.listen !== false) {
      await app.listen({ host: options.host ?? '0.0.0.0', port: options.port ?? deployment.port })
    } else {
      await app.ready()
    }

    return {
      app,
      deployment,
      drainOutbox,
      readPresentationSnapshot,
      readLegalSnapshot,
      close: () => app.close(),
    }
  } catch (error) {
    await closeAll()
    // Driver errors may contain connection details. Deployment validation errors contain field names only.
    if (error instanceof Error && error.name === 'DeploymentConfigError') throw error
    throw new Error('API startup failed while initializing the database or identity service')
  }
}
