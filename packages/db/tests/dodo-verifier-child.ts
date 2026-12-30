const localIdentity = { expectedVerifierUid: process.getuid!(), callerGid: process.getgid!(), launcherUid: process.getuid!() }
// The isolated verifier child process for the S1/S2 fixtures. It runs as a
// separate process under the host's non-root service user, receives only the
// verifier's own environment (its restricted database login) plus its
// configuration over the fork IPC channel, serves the deployment-specific
// private socket and exits cleanly on termination. The child itself reads no
// environment variable: the configuration arrives as an IPC message and the
// process-identity facts are reported from the runtime. This file is a test
// helper entry point, not a test module.
import { createDodoPrivateServer, type PrivateResponse } from '../src/dodo-private-invocation.ts'
import { createVerifierCommands, readVerifierScope, verifierSigningCandidates } from '../src/dodo-verifier.ts'

type ChildConfiguration = {
  environment: 'test' | 'development'
  deploymentId: string
  databaseUrl: string
  socketDirectory: string
  webhookSecret: string
}

let shutdown = () => {}

process.on('message', function start(message) {
  if (typeof message !== 'string') return
  let parsed: { configuration?: ChildConfiguration }
  try {
    parsed = JSON.parse(message)
  } catch {
    return
  }
  if (!parsed.configuration) return
  process.removeListener('message', start)

  const { configuration } = parsed
  const credentials = {
    resolve() {
      return { read: 'fixture-only', checkout: undefined, slot: () => configuration.webhookSecret }
    },
  }

  const server = createDodoPrivateServer({ ...localIdentity,
    socketDirectory: configuration.socketDirectory,
    deployment: { environment: configuration.environment, deploymentId: configuration.deploymentId },
    handlers: {
      async handleOperation(request) {
        if (request.operation !== 'reconcile_checkout' && request.operation !== 'reconcile_receipt' &&
            request.operation !== 'reconcile_observation') {
          return { version: 1, operation: request.operation, invocationId: request.invocationId,
            localId: request.localId, status: 'invalid_request' }
        }
        // The real restricted-authority read: a short-lived connection per
        // command, closed before any provider I/O (§2). The process identity
        // and the credential boundary never cross the socket.
        const commands = createVerifierCommands({ connectionUrl: configuration.databaseUrl, timeoutMs: 5_000 })
        try {
          const scope = await commands.run(request, readVerifierScope)
          const signing = verifierSigningCandidates(scope, credentials)
          const response: PrivateResponse = {
            version: 1, operation: request.operation, invocationId: request.invocationId,
            localId: request.localId,
            status: signing.length > 0 ? 'evidence_only' : 'provider_unavailable',
            observationId: signing.length > 0 ? request.localId : undefined,
          }
          return response
        } finally {
          await commands.close()
        }
      },
    },
  })

  shutdown = () => {
    void server.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  server.listen().then((socketPath) => {
    process.send?.(JSON.stringify({
      event: 'listening', socketPath, uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1, pid: process.pid,
    }))
    // Hold the process open for the parent; terminate on stdin close too.
    process.stdin.on('end', shutdown)
  }, (error) => {
    process.send?.(JSON.stringify({ event: 'error', message: String(error) }))
    process.exit(1)
  })
})
