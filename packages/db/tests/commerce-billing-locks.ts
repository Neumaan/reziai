import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import type { BillingTx, BillingWorld } from './commerce-billing-fixture.ts'

type Database = BillingWorld['admin']['db']

function latch() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

export async function backendPid(db: Pick<Database, 'execute'>) {
  const { rows: [row] } = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
  return row.pid
}

export async function holdBillingTransaction<T>(db: Database, run: (tx: BillingTx) => Promise<T>) {
  const ready = latch()
  const release = latch()
  let pid!: number
  let result!: T
  const committed = db.transaction(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '10s'`)
    pid = await backendPid(tx)
    result = await run(tx)
    ready.resolve()
    await release.promise
    return result
  })
  try {
    await Promise.race([ready.promise, committed])
  } catch (error) {
    release.resolve()
    throw error
  }
  return { pid, result, release: () => { release.resolve(); return committed } }
}

export async function untilDatabase(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 8_000
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(description)
    await delay(10)
  }
}

export async function waitForBlocker(observer: Database, waiter: number, blocker: number) {
  await untilDatabase(async () => {
    const { rows: [row] } = await observer.execute<{ blocked: boolean }>(sql`
      select ${blocker}::int = any(pg_blocking_pids(${waiter}::int)) as blocked
    `)
    return row.blocked
  }, `Expected backend ${waiter} to be blocked by backend ${blocker}`)
}
