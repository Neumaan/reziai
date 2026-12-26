import { sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Client, type Pool, type PoolClient } from 'pg'
import type { Socket } from 'node:net'
import type { DatabaseDeployment } from '@resume-studio/config/deployment'
import type { IdentityContext, IdentityTransaction } from './identity.ts'
import * as schema from './schema.ts'

async function commandTransaction<T>(db: NodePgDatabase<typeof schema>, context: IdentityContext,
  run: (tx: IdentityTransaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    context.signal.throwIfAborted()
    const remaining = context.deadline - Date.now()
    if (remaining <= 0) throw new Error('Governance command deadline expired')
    await tx.execute(sql`select set_config('statement_timeout', ${String(remaining)}, true),
      set_config('lock_timeout', ${String(remaining)}, true)`)
    const result = await run(tx)
    context.signal.throwIfAborted()
    return result
  }, { isolationLevel: 'read committed' })
}

export async function runSettingsCommand<T>(pool: Pool, context: IdentityContext, run: (tx: IdentityTransaction) => Promise<T>) {
  context.signal.throwIfAborted()
  const remaining = context.deadline - Date.now()
  if (remaining <= 0) throw new Error('Settings acquisition deadline expired')
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(remaining)])
  const client = await new Promise<PoolClient>((resolve, reject) => {
    const aborted = () => reject(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    pool.connect().then((connection) => {
      signal.removeEventListener('abort', aborted)
      if (signal.aborted) connection.release()
      else resolve(connection)
    }, (error: unknown) => {
      signal.removeEventListener('abort', aborted)
      reject(error)
    })
  })
  try {
    return await commandTransaction(drizzle(client, { schema }), context, run)
  } finally {
    client.release()
  }
}

export function createGovernanceAuthorityConnection(settings: DatabaseDeployment,
  budget?: { connectionLimit: number; reservedConnections: number }) {
  const shutdown = new AbortController()
  let occupied = false
  let awaiting: (() => void) | undefined
  let operation: Promise<unknown> | undefined

  function release() {
    occupied = false
    awaiting?.()
  }

  async function acquire(signal: AbortSignal) {
    signal.throwIfAborted()
    if (occupied) {
      if (awaiting) throw new Error('Authority connection busy')
      await new Promise<void>((resolve, reject) => {
        function clear() {
          awaiting = undefined
          signal.removeEventListener('abort', abort)
        }
        function abort() {
          clear()
          reject(signal.reason)
        }
        awaiting = () => {
          clear()
          if (signal.aborted) reject(signal.reason)
          else {
            occupied = true
            resolve()
          }
        }
        signal.addEventListener('abort', abort, { once: true })
      })
    } else occupied = true
  }

  async function withClient<T>(
    context: IdentityContext,
    run: (db: NodePgDatabase<typeof schema>) => Promise<T>,
  ) {
    const started = Date.now()
    const acquisition = Math.min(context.deadline, started + settings.timeoutMs)
    const connectSignal = AbortSignal.any([context.signal, shutdown.signal,
      AbortSignal.timeout(Math.max(0, acquisition - started))])
    await acquire(connectSignal)
    if (connectSignal.aborted || Date.now() >= acquisition) {
      release()
      throw new Error('Authority connection deadline expired')
    }
    const client = new Client({
      connectionString: settings.connectionUrl,
      connectionTimeoutMillis: Math.max(1, acquisition - Date.now()),
    })
    // pg exposes the underlying connection on Client but its type does not list the stream.
    const stream = (client as Client & { connection: { stream: Socket } }).connection.stream
    let connected = false
    let remoteEnded = false
    stream.once('connect', () => { connected = true })
    stream.once('end', () => { remoteEnded = true })
    // A transport failure is reported through the awaited operations.
    client.on('error', () => {})
    const interrupt = () => stream.destroy()
    const commandSignal = AbortSignal.any([context.signal, shutdown.signal,
      AbortSignal.timeout(Math.max(0, context.deadline - Date.now()))])
    const task = (async () => {
      try {
        connectSignal.addEventListener('abort', interrupt, { once: true })
        await client.connect()
        connectSignal.removeEventListener('abort', interrupt)
        commandSignal.throwIfAborted()
        commandSignal.addEventListener('abort', interrupt, { once: true })
        return await run(drizzle(client, { schema }))
      } finally {
        connectSignal.removeEventListener('abort', interrupt)
        const closeBudget = Math.min(settings.timeoutMs, context.deadline - Date.now())
        const hardClose = setTimeout(interrupt, Math.max(0, closeBudget))
        try {
          await client.end()
        } finally {
          clearTimeout(hardClose)
          commandSignal.removeEventListener('abort', interrupt)
          // Losing the transport does not prove the backend ended. Keep the slot out of
          // service until operator-confirmed teardown and process replacement.
          if (!connected || remoteEnded) release()
        }
      }
    })()
    operation = task
    try {
      return await task
    } finally {
      if (operation === task) operation = undefined
    }
  }

  return {
    probe: <T>(run: (tx: Pick<IdentityTransaction, 'execute'>) => Promise<T>) =>
      withClient({ deadline: Date.now() + settings.timeoutMs, signal: shutdown.signal }, async (db) => {
        const expected = decodeURIComponent(new URL(settings.connectionUrl).username)
        const { rows } = await db.execute<{ login: string; limit: number; reserved: number }>(sql`
          select session_user as login, current_setting('max_connections')::int as limit,
            current_setting('superuser_reserved_connections')::int + current_setting('reserved_connections')::int as reserved
        `)
        const server = rows[0]
        if (!server || server.login !== expected || (budget &&
          (server.limit < budget.connectionLimit || server.reserved > budget.reservedConnections))) {
          throw new Error('Authority database provisioning unavailable')
        }
        return run(db)
      }),
    run: <T>(context: IdentityContext, run: (tx: IdentityTransaction) => Promise<T>) =>
      withClient(context, (db) => commandTransaction(db, context, run)),
    close: async () => {
      shutdown.abort()
      await operation?.catch(() => undefined)
    },
  }
}
