// The isolated verifier child process for the S1/S2 fixtures. It runs as a
// separate process under the host's non-root service user, receives only the
// verifier's own environment (its restricted database login), serves the
// deployment-specific private socket and exits cleanly on termination. This
// file is a test helper entry point, not a test module.
import { randomUUID } from 'node:crypto'
import { createDodoPrivateServer, type PrivateResponse } from '../src/dodo-private-invocation.ts'
import { openVerifierConnection, readVerifierScope, verifierSigningCandidates } from '../src/dodo-verifier.ts'

const deployment = {
  environment: (process.env.VERIFIER_ENVIRONMENT ?? 'test') as 'test' | 'development',
  deploymentId: process.env.VERIFIER_DEPLOYMENT_ID ?? '',
}
const databaseUrl = process.env.VERIFIER_DATABASE_URL ?? ''
const socketDirectory = process.env.VERIFIER_SOCKET_DIR ?? ''
const credentials = {
  resolve() {
    return { apiKey: 'fixture-only', webhookSecret: process.env.VERIFIER_WEBHOOK_SECRET ?? '' }
  },
}

const server = createDodoPrivateServer({
  socketDirectory,
  deployment,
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
      const connection = await openVerifierConnection({ connectionUrl: databaseUrl, timeoutMs: 5_000 },
        { deadlineMs: request.deadlineMs })
      try {
        const scope = await readVerifierScope(connection.db)
        const signing = verifierSigningCandidates(scope, credentials)
        const response: PrivateResponse = {
          version: 1, operation: request.operation, invocationId: request.invocationId,
          localId: request.localId,
          status: signing.length > 0 ? 'evidence_only' : 'provider_unavailable',
          observationId: signing.length > 0 ? request.localId : undefined,
        }
        return response
      } finally {
        await connection.close()
      }
    },
  },
})

const exit = () => {
  void server.close().finally(() => process.exit(0))
}
process.on('SIGTERM', exit)
process.on('SIGINT', exit)
process.on('message', (message) => {
  if (message === 'shutdown') exit()
})

server.listen().then((socketPath) => {
  process.send?.(JSON.stringify({
    event: 'listening', socketPath, uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1,
    environmentKeys: Object.keys(process.env).filter((key) => key.startsWith('VERIFIER_')).sort(),
    commerceKeys: Object.keys(process.env).filter((key) => key.startsWith('COMMERCE_')).sort(),
    pid: process.pid,
  }))
  // Hold the process open for the parent; terminate on stdin close too.
  process.stdin.on('end', exit)
}, (error) => {
  process.send?.(JSON.stringify({ event: 'error', message: String(error) }))
  process.exit(1)
})

void randomUUID
