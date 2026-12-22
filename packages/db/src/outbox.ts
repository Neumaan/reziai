import { sql } from 'drizzle-orm'
import type { connectDatabase } from './client.ts'

type Database = ReturnType<typeof connectDatabase>['db']

export type OutboxEnvironment = 'development' | 'test' | 'staging' | 'production'
export type OutboxFailureCode = 'delivery_failed' | 'publication_unavailable'
export type OutboxState = 'pending' | 'leased' | 'delivered' | 'dead'

export type OutboxEvent = {
  id: string
  environment: OutboxEnvironment
  eventKind: 'configuration.published'
  aggregateId: string
  dedupeKey: string
  state: OutboxState
  availableAt: Date
  leaseUntil: Date | null
  attempts: number
  failureCode: OutboxFailureCode | null
  createdAt: Date
  deliveredAt: Date | null
}

export type ClaimedOutboxEvent = OutboxEvent & { state: 'leased'; leaseUntil: Date }

export class OutboxHandlerError extends Error {
  readonly code: OutboxFailureCode

  constructor(code: OutboxFailureCode) {
    super(code)
    this.name = 'OutboxHandlerError'
    this.code = code
  }
}

export type OutboxDeliveryOptions = {
  environment: OutboxEnvironment
  maxAttempts?: number
  leaseMs?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  now?: () => number
}

type Row = {
  id: string
  environment: OutboxEnvironment
  eventKind: 'configuration.published'
  aggregateId: string
  dedupeKey: string
  state: OutboxState
  availableAt: Date | string
  leaseUntil: Date | string | null
  attempts: number
  failureCode: OutboxFailureCode | null
  createdAt: Date | string
  deliveredAt: Date | string | null
}

const columns = sql`id, environment, event_kind as "eventKind", aggregate_id as "aggregateId",
  dedupe_key as "dedupeKey", state, available_at as "availableAt", lease_until as "leaseUntil",
  attempts, failure_code as "failureCode", created_at as "createdAt", delivered_at as "deliveredAt"`

function eventFromRow(row: Row): OutboxEvent {
  return {
    id: row.id,
    environment: row.environment,
    eventKind: row.eventKind,
    aggregateId: row.aggregateId,
    dedupeKey: row.dedupeKey,
    state: row.state,
    availableAt: new Date(row.availableAt),
    leaseUntil: row.leaseUntil === null ? null : new Date(row.leaseUntil),
    attempts: Number(row.attempts),
    failureCode: row.failureCode ?? null,
    createdAt: new Date(row.createdAt),
    deliveredAt: row.deliveredAt === null ? null : new Date(row.deliveredAt),
  }
}

function positiveInteger(name: string, value: number, max: number) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`Invalid outbox ${name}`)
}

export function createOutboxDelivery(db: Database, options: OutboxDeliveryOptions) {
  const { environment } = options
  const maxAttempts = options.maxAttempts ?? 5
  const leaseMs = options.leaseMs ?? 30_000
  const baseBackoffMs = options.baseBackoffMs ?? 1_000
  const maxBackoffMs = options.maxBackoffMs ?? 60_000
  const now = options.now ?? Date.now
  positiveInteger('maxAttempts', maxAttempts, 100)
  positiveInteger('leaseMs', leaseMs, 86_400_000)
  if (!Number.isInteger(baseBackoffMs) || baseBackoffMs < 0 || baseBackoffMs > maxBackoffMs ||
      !Number.isInteger(maxBackoffMs) || maxBackoffMs > 86_400_000) {
    throw new Error('Invalid outbox backoff bounds')
  }

  function at() {
    const value = now()
    if (!Number.isFinite(value)) throw new Error('Invalid outbox clock')
    return value
  }

  function backoff(attempts: number) {
    const exponent = Math.min(Math.max(0, attempts - 1), 30)
    return Math.min(maxBackoffMs, baseBackoffMs * 2 ** exponent)
  }

  async function currentEvent(id: string) {
    const { rows } = await db.execute<Row>(sql`
      select ${columns} from outbox_events where environment = ${environment} and id = ${id}
    `)
    return rows[0] ? eventFromRow(rows[0]) : undefined
  }

  async function claim(limit = 10) {
    positiveInteger('claim limit', limit, 100)
    const nowMs = at()
    const nowDate = new Date(nowMs)
    const leaseUntil = new Date(nowMs + leaseMs)
    return db.transaction(async (tx) => {
      // Leases that exhausted the attempt bound after a crash are dead-lettered, never retried past the bound.
      await tx.execute(sql`
        update outbox_events
        set state = 'dead', lease_until = null, failure_code = coalesce(failure_code, 'delivery_failed')
        where environment = ${environment} and (
          (state = 'pending' and attempts >= ${maxAttempts}) or
          (state = 'leased' and lease_until <= ${nowDate} and attempts >= ${maxAttempts})
        )
      `)
      const { rows } = await tx.execute<Row>(sql`
        with candidates as (
          select id from outbox_events
          where environment = ${environment} and attempts < ${maxAttempts} and (
            (state = 'pending' and available_at <= ${nowDate}) or
            (state = 'leased' and lease_until <= ${nowDate})
          )
          order by available_at asc, created_at asc, id asc
          limit ${limit}
          for update skip locked
        ),
        claimed as (
          update outbox_events as event
          set state = 'leased', lease_until = ${leaseUntil}, attempts = event.attempts + 1, failure_code = null
          from candidates
          where event.id = candidates.id
          returning event.id, event.environment, event.event_kind as "eventKind", event.aggregate_id as "aggregateId",
            event.dedupe_key as "dedupeKey", event.state, event.available_at as "availableAt",
            event.lease_until as "leaseUntil", event.attempts, event.failure_code as "failureCode",
            event.created_at as "createdAt", event.delivered_at as "deliveredAt"
        )
        select id, environment, "eventKind", "aggregateId", "dedupeKey", state, "availableAt", "leaseUntil",
          attempts, "failureCode", "createdAt", "deliveredAt"
        from claimed
        order by "availableAt" asc, "createdAt" asc, id asc
      `)
      return rows.map(eventFromRow) as ClaimedOutboxEvent[]
    })
  }

  async function complete(event: Pick<ClaimedOutboxEvent, 'id' | 'leaseUntil'>) {
    const nowDate = new Date(at())
    const { rows } = await db.execute<Row>(sql`
      update outbox_events
      set state = 'delivered', delivered_at = ${nowDate}, lease_until = null, failure_code = null
      where environment = ${environment} and id = ${event.id} and state = 'leased' and lease_until = ${event.leaseUntil}
      returning ${columns}
    `)
    if (rows[0]) return { status: 'delivered' as const, event: eventFromRow(rows[0]) }
    const current = await currentEvent(event.id)
    if (current?.state === 'delivered') return { status: 'duplicate' as const, event: current }
    return { status: 'lost' as const, event: current }
  }

  async function fail(event: Pick<ClaimedOutboxEvent, 'id' | 'leaseUntil' | 'attempts'>, code: OutboxFailureCode) {
    const nowMs = at()
    const dead = event.attempts >= maxAttempts
    const availableAt = new Date(nowMs + (dead ? 0 : backoff(event.attempts)))
    const { rows } = await db.execute<Row>(sql`
      update outbox_events
      set state = ${dead ? 'dead' : 'pending'}, lease_until = null, failure_code = ${code},
          available_at = case when ${dead} then available_at else ${availableAt} end
      where environment = ${environment} and id = ${event.id} and state = 'leased' and lease_until = ${event.leaseUntil}
      returning ${columns}
    `)
    if (rows[0]) return { status: dead ? 'dead' as const : 'retrying' as const, event: eventFromRow(rows[0]) }
    return { status: 'lost' as const, event: await currentEvent(event.id) }
  }

  type DeliveryResult<T> = {
    event: ClaimedOutboxEvent
    outcome: 'delivered' | 'duplicate' | 'retrying' | 'dead' | 'lost'
    value?: T
    failureCode?: OutboxFailureCode
  }

  async function deliver<T>(handler: (event: ClaimedOutboxEvent) => Promise<T>, limit = 10) {
    const claimed = await claim(limit)
    const results: DeliveryResult<T>[] = []
    const summary = { claimed: claimed.length, delivered: 0, duplicate: 0, retrying: 0, dead: 0, lost: 0 }
    for (const event of claimed) {
      let failure: OutboxFailureCode | undefined
      let value: T | undefined
      try {
        value = await handler(event)
      } catch (error) {
        failure = error instanceof OutboxHandlerError ? error.code : 'delivery_failed'
      }
      if (failure) {
        const failed = await fail(event, failure)
        summary[failed.status]++
        results.push({ event, outcome: failed.status, failureCode: failure })
      } else {
        const completed = await complete(event)
        summary[completed.status]++
        results.push({ event, outcome: completed.status, value })
      }
    }
    return { ...summary, results }
  }

  async function deadLetters(limit = 10) {
    positiveInteger('dead letter limit', limit, 100)
    const { rows } = await db.execute<Row>(sql`
      select ${columns} from outbox_events
      where environment = ${environment} and state = 'dead'
      order by created_at asc, id asc limit ${limit}
    `)
    return rows.map(eventFromRow)
  }

  async function status() {
    const { rows } = await db.execute<{
      state: OutboxState
      count: number
      maxAttempts: number
      nextAvailableAt: Date | string | null
      nextLeaseUntil: Date | string | null
    }>(sql`
      select state, count(*)::int as count, max(attempts)::int as "maxAttempts",
        min(available_at) filter (where state = 'pending') as "nextAvailableAt",
        min(lease_until) filter (where state = 'leased') as "nextLeaseUntil"
      from outbox_events where environment = ${environment} group by state
    `)
    const counts: Record<OutboxState, number> = { pending: 0, leased: 0, delivered: 0, dead: 0 }
    let highestAttempts = 0
    let nextAvailableAt: Date | null = null
    let nextLeaseUntil: Date | null = null
    for (const row of rows) {
      counts[row.state] = Number(row.count)
      highestAttempts = Math.max(highestAttempts, Number(row.maxAttempts ?? 0))
      if (row.nextAvailableAt !== null) nextAvailableAt = new Date(row.nextAvailableAt)
      if (row.nextLeaseUntil !== null) nextLeaseUntil = new Date(row.nextLeaseUntil)
    }
    return {
      environment,
      counts,
      total: Object.values(counts).reduce((sum, count) => sum + count, 0),
      maxAttempts: highestAttempts,
      nextAvailableAt,
      nextLeaseUntil,
      deadLetters: await deadLetters(),
    }
  }

  return { environment, claim, complete, fail, deliver, status, deadLetters }
}
