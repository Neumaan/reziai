import assert from 'node:assert/strict'
import { sql } from 'drizzle-orm'
import type { connectDatabase } from '../src/client.ts'

type Database = ReturnType<typeof connectDatabase>['db']

// Checkpoint 12.1.5 audit remediation (Topic 12.1 §4 F4 "exact expiry semantics"): the
// half-open boundary instant `now_ts = ends_at` cannot be observed deterministically from
// the wall clock, so the boundary verification installs a disposable, owner-controlled
// database clock seam over the three shipped predicate carriers. The seam bodies are
// DERIVED AT RUNTIME from the live `pg_get_functiondef` output by mechanically redirecting
// every `clock_timestamp()` read to `commerce_fixture.test_clock()`, which returns the
// fixture-pinned instant from a transaction-local GUC — or falls back to `clock_timestamp()`
// when no instant is pinned. The derivation is proven by a round-trip assertion, so the
// pinned boundary checks exercise the shipped predicates themselves (an inclusive
// end-boundary mutation in migration 0012 fails them), and no shipped migration text, no
// production clock override, no caller-controlled timestamp and no authorization bypass is
// introduced: the seam exists only in the disposable fixture database and is restored
// before the harness returns.
export const COMMERCE_TEST_CLOCK_GUC = 'resume_studio.test_clock'

const clockCall = 'clock_timestamp()'
const seamCall = 'commerce_fixture.test_clock()'

const seamTargets = [
  'commerce_access.effective_pass(public.governance_environment, text, text, text, uuid)',
  'commerce_access.admit_checkout(public.governance_environment, text, text, bigint, boolean, bigint, text, text, text, uuid, uuid, uuid, uuid, bigint, char, timestamptz)',
  'commerce_access.activate_pass(public.governance_environment, uuid)',
] as const

export async function installCommerceClockSeam(db: Database): Promise<() => Promise<void>> {
  assert.equal(
    (await db.execute<{ present: boolean }>(sql`
      select to_regclass('commerce_fixture.settlement_witnesses') is not null as present
    `)).rows[0].present,
    true,
    'installCommerceSettlementFixture must run before the clock seam (the fixture schema is required)',
  )
  await db.execute(sql.raw(`
    create or replace function commerce_fixture.test_clock() returns timestamptz
    language sql volatile as $fixture$
      select coalesce(nullif(current_setting('${COMMERCE_TEST_CLOCK_GUC}', true), '')::timestamptz, clock_timestamp())
    $fixture$
  `))
  const originals: string[] = []
  for (const target of seamTargets) {
    const { rows } = await db.execute<{ definition: string }>(sql`
      select pg_get_functiondef(${target}::regprocedure) as definition
    `)
    const definition = rows[0].definition
    assert.ok(definition.includes(clockCall), `${target} must read the database clock`)
    // Narrowly scoped derivation: the seam body differs from the shipped body ONLY in the
    // clock source, and the round trip proves the substitution is mechanical.
    const seamDefinition = definition.split(clockCall).join(seamCall)
    assert.equal(seamDefinition.split(seamCall).join(clockCall), definition,
      `${target}: the clock seam must be a reversible derivation of the shipped body`)
    originals.push(definition)
    await db.execute(sql.raw(seamDefinition))
  }
  return async () => {
    for (const original of originals) await db.execute(sql.raw(original))
  }
}
