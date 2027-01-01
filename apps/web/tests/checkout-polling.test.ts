import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCheckoutPolling, createCheckoutPollingVisit } from '../src/checkout-polling.ts'
import { checkoutVisitFor, createCheckoutVisit, restoreCheckoutVisit } from '../src/checkout-visit.ts'
import type { CheckoutStatus, CheckoutStatusPolling } from '@resume-studio/api-contract/commerce'

// P1-1 (checkpoint #255 independent review): the deterministic regression matrix for the
// checkout-status polling schedule. The fake clock makes every timer decision —
// pending-timer counts, fire times, visit budgets, delay caps and stop deadlines —
// exact, so a duplicated timer or a duplicated scheduled read is observed directly
// instead of inferred from wall-clock timing.

class FakeClock {
  private seq = 0
  private timers = new Map<number, { handler: () => void, fireAt: number }>()
  nowMs = 0
  wallOffsetMs = 0

  now() {
    return this.nowMs + this.wallOffsetMs
  }

  elapsed = () => this.nowMs

  setTimer = (handler: () => void, delayMs: number): number => {
    const id = ++this.seq
    this.timers.set(id, { handler, fireAt: this.nowMs + delayMs })
    return id
  }

  clearTimer = (handle: number): void => {
    this.timers.delete(handle)
  }

  pendingCount(): number {
    return this.timers.size
  }

  // Fire due timers in schedule order, re-reading the queue after each fire so a
  // handler that (re)schedules is honored within the same advance window.
  advance(ms: number): void {
    const target = this.nowMs + ms
    for (;;) {
      let due: { id: number, fireAt: number } | undefined
      for (const [id, timer] of this.timers) {
        if (timer.fireAt <= target && (!due || timer.fireAt < due.fireAt)) due = { id, fireAt: timer.fireAt }
      }
      if (!due) break
      const timer = this.timers.get(due.id)!
      this.timers.delete(due.id)
      this.nowMs = Math.max(this.nowMs, due.fireAt)
      timer.handler()
    }
    this.nowMs = target
  }
}

const polling: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 2000, maxDurationMs: 30000 }

// The view's quote expiry is expressed on the fake clock's own timeline (the schedule
// compares it with the clock's now), so expiry decisions are exact, never wall-clock.
const farFutureMs = 1_000_000_000_000

function view(options: {
  polling?: CheckoutStatusPolling | null
  selection?: 'unresolved' | 'latest_closed'
  expiresAtMs?: number
} = {}): CheckoutStatus {
  return {
    status: 'selected',
    selection: options.selection ?? 'unresolved',
    polling: options.polling === undefined ? polling : (options.polling ?? undefined),
    expiresAt: new Date(options.expiresAtMs ?? farFutureMs).toISOString(),
  } as CheckoutStatus
}

function terminalView(): CheckoutStatus {
  return { status: 'no_checkout' } as CheckoutStatus
}

test('a manual recheck while an automatic timeout is pending leaves exactly one live timer', () => {
  const clock = new FakeClock()
  let generation = 1
  const fired: number[] = []
  const controller = createCheckoutPolling(
    (gen) => fired.push(gen),
    (gen) => gen === generation,
    clock,
  )
  // The first response starts the visit: one automatic recheck at +1000ms.
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1, 'the initial schedule leaves one live timer')

  // The manual recheck's response arrives while the +1000ms timer is still pending.
  clock.advance(100)
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1,
    'manual recheck while an automatic timeout is pending must leave exactly one live timer')

  // The replaced timer must never fire: advancing past its original 1000ms fire time
  // yields no read. The replacement fires at 100 + 2000 (the doubled, capped delay).
  clock.advance(901)
  assert.deepEqual(fired, [], 'the replaced pending timer must never fire')
  clock.advance(1099)
  assert.deepEqual(fired, [1], 'the replacement timer fires exactly one read')
  assert.equal(clock.pendingCount(), 0)
})

test('repeated manual rechecks keep at most one live timer and one read per interval', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  controller.schedule(1, view())
  for (const step of [50, 50, 50]) {
    clock.advance(step)
    controller.schedule(1, view())
    assert.equal(clock.pendingCount(), 1, 'each repeated manual recheck leaves exactly one live timer')
  }
  clock.advance(5000)
  // Only the last schedule's timer remains: exactly one read, at its own fire time.
  assert.deepEqual(fired, [1], 'repeated manual rechecks schedule exactly one next read')
})

test('an automatic read racing a manual one yields one schedule, never two', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  controller.schedule(1, view())
  // The automatic timer fires at +1000 and its read is in flight.
  clock.advance(1000)
  assert.deepEqual(fired, [1])
  // The manual response completes first and schedules the next recheck...
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1)
  // ...then the automatic response arrives late and reschedules on the same state.
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1, 'overlapping automatic and manual responses leave one live timer')
  clock.advance(3000)
  assert.deepEqual(fired, [1, 1], 'exactly one read fires from the overlapping pair')
})

test('a stale response cannot recreate a cancelled schedule nor disturb the live one', () => {
  const clock = new FakeClock()
  let generation = 1
  const fired: number[] = []
  const controller = createCheckoutPolling(
    (gen) => fired.push(gen),
    (gen) => gen === generation,
    clock,
  )
  // Unmount semantics: the previous generation's schedule was stopped and the
  // generation advanced; a late response from that generation must not reschedule.
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1)
  controller.stop()
  generation = 2
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 0, 'a stale response cannot recreate a cancelled schedule')
  clock.advance(60000)
  assert.deepEqual(fired, [], 'a cancelled schedule never fires')

  // A fresh visit has its own budget and old responses cannot affect it.
  const nextVisit = createCheckoutPolling((gen) => fired.push(gen), (gen) => gen === generation, clock)
  nextVisit.schedule(2, view())
  assert.equal(clock.pendingCount(), 1)
  nextVisit.schedule(1, terminalView())
  assert.equal(clock.pendingCount(), 1, 'a stale response does not disturb the live schedule')
  clock.advance(1000)
  assert.deepEqual(fired, [2], 'only the live generation fires')
})

test('terminal responses and unmount stop the schedule with no further reads', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  controller.schedule(1, view())
  assert.ok(controller.active())
  // A terminal (no-checkout) response stops the schedule outright.
  controller.schedule(1, terminalView())
  assert.ok(!controller.active())
  assert.equal(clock.pendingCount(), 0, 'a terminal response leaves no pending timer')
  // A latest_closed selection is equally terminal for polling.
  controller.schedule(1, view({ selection: 'latest_closed' }))
  assert.ok(!controller.active(), 'a terminal selection stops the schedule')
  clock.advance(60000)
  assert.deepEqual(fired, [], 'no read fires after terminal responses')

  // Unmount stops the schedule mid-visit: the new visit's pending timer is cancelled.
  const nextVisit = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  nextVisit.schedule(1, view())
  assert.equal(clock.pendingCount(), 1)
  nextVisit.cancel()
  assert.ok(!nextVisit.active())
  clock.advance(60000)
  assert.deepEqual(fired, [], 'unmount leaves no pending timer and no read')
})

test('visit budget, delay cap and stop deadlines keep the approved limits', () => {
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 4000, maxDurationMs: 5000 }
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  // Fire times with the doubling capped at 4000ms: 1000, 3000, then the visit budget
  // (5000ms) stops the third timer when it fires at 7000 — before its read.
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(1000)
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(2000)
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(4000)
  assert.deepEqual(fired, [1, 1], 'the visit budget stops the automatic recheck')
  assert.ok(!controller.active())

  // A later response may only shorten the visit budget; it can never renew it.
  const shortened = new FakeClock()
  const firedShort: number[] = []
  const shortening = createCheckoutPolling((gen) => firedShort.push(gen), undefined, shortened)
  shortening.schedule(1, view({ polling: bounded }))
  shortened.advance(1000)
  shortening.schedule(1, view({ polling: { ...bounded, maxDurationMs: 3000 } }))
  shortened.advance(2000)
  assert.deepEqual(firedShort, [1], 'the shortened budget stops at its own deadline')
  assert.ok(!shortening.active(), 'a shortened budget cannot be renewed')

  // A quote window that has already closed stops the schedule immediately.
  const expired = new FakeClock()
  const expiredController = createCheckoutPolling(() => assert.fail('no read'), undefined, expired)
  expiredController.schedule(1, view({ polling: bounded, expiresAtMs: -1 }))
  assert.ok(!expiredController.active(), 'a closed quote window stops the schedule immediately')
  expired.advance(60000)
})

test('a quote that expires while a timer is pending stops the automatic read', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling(() => fired.push(clock.now()), undefined, clock)
  controller.schedule(1, view({ expiresAtMs: 500 }))
  clock.advance(500)
  assert.deepEqual(fired, [], 'an expiry wake does not initiate a read')
  assert.equal(clock.pendingCount(), 0)

  // The original timer fit the quote when armed. A wall-clock advance places
  // its actual execution exactly at quote expiry while the visit is still live.
  controller.schedule(1, view({ expiresAtMs: 2500 }))
  clock.wallOffsetMs = 1000
  clock.advance(1000)
  assert.deepEqual(fired, [], 'a pending timer must not read at or after quote expiry')
  assert.equal(clock.pendingCount(), 0)
})

test('a manual response cannot renew the exhausted budget on the same visit', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling(() => fired.push(clock.now()), undefined, clock)
  const short = { ...polling, maxDurationMs: 1500 }
  controller.schedule(1, view({ polling: short }))
  // This timeout was due at 1000 ms, but the browser ran it at the exact deadline.
  clock.nowMs = 1500
  clock.advance(0)
  assert.deepEqual(fired, [], 'automatic reads stop at exact visit deadline equality')
  assert.equal(clock.pendingCount(), 0)
  clock.advance(200)
  controller.schedule(1, view())
  clock.advance(5500)
  assert.deepEqual(fired, [], 'a manual response cannot renew an already exhausted visit')
  assert.equal(clock.pendingCount(), 0)
})

test('manual reads have priority over a pending or in-flight automatic read', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock)
  controller.schedule(1, view())
  clock.advance(999)
  const manual = controller.beginRead(1, 'manual')!
  assert.ok(manual)
  assert.equal(controller.beginRead(1, 'automatic'), undefined,
    'an automatic read must not start while a manual GET is in flight')
  clock.advance(1001)
  assert.deepEqual(fired, [], 'a pending automatic timer must yield to a slow manual GET')
  assert.equal(manual.aborted, false)
  assert.ok(controller.finishRead(manual))
  controller.schedule(1, view())
  assert.equal(clock.pendingCount(), 1)

  const automatic = controller.beginRead(1, 'automatic')!
  assert.ok(automatic)
  const latestManual = controller.beginRead(1, 'manual')!
  assert.equal(automatic.aborted, true)
  assert.equal(controller.finishRead(automatic), false, 'a stale completion does not release the current GET')
  assert.equal(controller.beginRead(1, 'automatic'), undefined)
  controller.cancel()
  assert.equal(latestManual.aborted, true)
  assert.equal(clock.pendingCount(), 0)
})

test('a tighter visit deadline survives a missing policy and repeated manual reads', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const controller = createCheckoutPolling(() => fired.push(clock.now()), undefined, clock)
  controller.schedule(1, view())
  clock.advance(100)
  controller.schedule(1, view({ polling: { ...polling, maxDurationMs: 3000 } }))
  controller.schedule(1, view({ polling: null }))
  assert.equal(clock.pendingCount(), 0)
  clock.advance(1900)
  for (let index = 0; index < 3; index++) {
    const manual = controller.beginRead(1, 'manual')!
    assert.ok(manual)
    assert.ok(controller.finishRead(manual))
    controller.schedule(1, view())
    assert.equal(clock.pendingCount(), 1)
  }
  clock.advance(5000)
  assert.deepEqual(fired, [], 'a restored policy may not extend a tighter visit deadline')
})

test('a delayed timer honors the armed quote deadline after a backward wall-clock adjustment', () => {
  const clock = new FakeClock()
  const reads: number[] = []
  const controller = createCheckoutPolling(() => reads.push(clock.elapsed()), undefined, clock)
  controller.schedule(1, view({ expiresAtMs: 1500 }))

  // The callback was due inside the quote but runs after its monotonic deadline.
  clock.nowMs = 1600
  clock.wallOffsetMs = -1000
  clock.advance(0)
  assert.deepEqual(reads, [], 'wall-clock rollback does not permit a late automatic read')
  assert.equal(clock.pendingCount(), 0)
})

test('automatic reads stop at exact monotonic quote equality', () => {
  const clock = new FakeClock()
  const reads: number[] = []
  const controller = createCheckoutPolling(() => reads.push(clock.elapsed()), undefined, clock)
  controller.schedule(1, view({ expiresAtMs: 1500 }))
  clock.nowMs = 1500
  clock.wallOffsetMs = -1000
  clock.advance(0)
  assert.deepEqual(reads, [], 'automatic reads stop at exact monotonic quote equality')
})

test('a delayed timer honors an expired wall-clock quote with no clock adjustment', () => {
  const clock = new FakeClock()
  const controller = createCheckoutPolling(() => assert.fail('a delayed callback must not recheck an expired quote'), undefined, clock)
  controller.schedule(1, view({ expiresAtMs: 1500 }))
  clock.nowMs = 1600
  clock.advance(0)
  assert.equal(clock.pendingCount(), 0)
})

test('a manual refresh after visibility loss cannot move the same quote deadline', () => {
  const clock = new FakeClock()
  const reads: number[] = []
  const controller = createCheckoutPolling(() => reads.push(clock.elapsed()), undefined, clock)
  const pending = view({ expiresAtMs: 1800 })
  controller.schedule(1, pending)
  clock.advance(400)
  controller.stop()
  controller.cancel()

  // A fresh manual result for the same quote arrives after the clock moved back.
  clock.wallOffsetMs = -1000
  const manual = controller.beginRead(1, 'manual')!
  assert.ok(controller.finishRead(manual))
  controller.schedule(1, pending)
  clock.nowMs = 1900
  clock.advance(0)
  assert.deepEqual(reads, [], 'a manual response does not extend the original monotonic quote deadline')
  assert.equal(clock.pendingCount(), 0)
})

test('a forward expiry observation survives a later clock rollback and manual refresh', () => {
  const clock = new FakeClock()
  const reads: number[] = []
  const controller = createCheckoutPolling(() => reads.push(clock.elapsed()), undefined, clock)
  const pending = view({ expiresAtMs: 5000 })
  controller.schedule(1, pending)
  clock.wallOffsetMs = 4000
  clock.advance(1000)
  assert.deepEqual(reads, [], 'the observed wall-clock expiry stops automatic polling')
  assert.equal(clock.pendingCount(), 0)

  clock.wallOffsetMs = 0
  const manual = controller.beginRead(1, 'manual')!
  assert.ok(controller.finishRead(manual))
  controller.schedule(1, pending)
  clock.advance(1000)
  assert.deepEqual(reads, [], 'an already observed quote expiry cannot be undone by a manual refresh')
})

// Checkpoint 12.3.1 P1 remediation: a same-session authentication revalidation
// recreates the screen and polling controller. The session-owned visit must retain
// the original deadlines, backoff and terminal automatic-polling stop state without
// inheriting across a session or account change.

test('same-session controller recreation resumes the original schedule without renewing deadlines', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const generation = { value: 1 }
  const controller = createCheckoutPolling(
    (gen) => fired.push(gen),
    (gen) => gen === generation.value,
    clock,
    visit,
  )
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 2000, maxDurationMs: 3000 }
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(900)
  // Authentication revalidation unmounts/cancels the controller and recreates it
  // over the same session-owned visit.
  controller.cancel()
  generation.value = 2
  const recreated = createCheckoutPolling(
    (gen) => fired.push(gen),
    (gen) => gen === generation.value,
    clock,
    visit,
  )
  const record = { kind: 'view' as const, view: view({ polling: bounded }) }
  assert.equal(visit.stopped, false)
  const restored = restoreCheckoutVisit(recreated, 2, {
    sessionId: 'sess-a', accountId: 'acct-a', polling: visit, state: record,
  })
  assert.equal(restored, 'resume')
  assert.equal(clock.pendingCount(), 1, 'the recreated controller leaves one live timer')
  assert.equal(recreated.active(), true)
  // The timer remains due at the original +1000ms time, not +1900ms after remount.
  clock.advance(100)
  assert.deepEqual(fired, [2], 'the original automatic schedule is preserved across revalidation')
  // A fresh response for the same visit may only tighten or retain the deadline,
  // never renew the original 3000ms visit budget.
  recreated.schedule(2, view({ polling: { ...polling, maxDurationMs: 30000 } }))
  clock.advance(2100)
  assert.deepEqual(fired, [2], 'revalidation does not renew the visit deadline')
  assert.equal(recreated.active(), false)
  assert.equal(clock.pendingCount(), 0)
})

test('same-session revalidation cannot discard the original monotonic quote deadline after rollback', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  const quote = view({ expiresAtMs: 2000 })
  controller.schedule(1, quote)
  // The monotonic deadline passed while the wall clock moved backwards.
  clock.nowMs = 2100
  clock.wallOffsetMs = -5000
  controller.cancel()
  const recreated = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  assert.equal(restoreCheckoutVisit(recreated, 2, {
    sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view', view: quote },
  }), 'resume')
  clock.advance(0)
  clock.advance(10000)
  assert.deepEqual(fired, [], 'wall-clock rollback and revalidation cannot extend the monotonic quote deadline')
  assert.equal(recreated.active(), false)
  assert.equal(clock.pendingCount(), 0)
})

test('a terminal automatic-polling stop is preserved across same-session revalidation', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  const terminal = terminalView()
  controller.schedule(1, terminal)
  assert.equal(controller.active(), false)
  assert.equal(visit.stopped, true)
  controller.cancel()
  const recreated = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  const restored = restoreCheckoutVisit(recreated, 2, {
    sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view', view: terminal },
  })
  assert.equal(restored, 'resume', 'a retained terminal view must not trigger an automatic load')
  assert.equal(recreated.active(), false)
  assert.equal(clock.pendingCount(), 0)
  clock.advance(60000)
  assert.deepEqual(fired, [], 'revalidation does not restart polling after a terminal response')
})

test('an expired same quote manual refresh cannot be rearmed after revalidation', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const quote = view({ expiresAtMs: 1500 })
  const controller = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  controller.schedule(1, quote)
  clock.advance(1000)
  controller.schedule(1, quote)
  clock.advance(1000)
  assert.equal(controller.active(), false)
  controller.cancel()
  const recreated = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  restoreCheckoutVisit(recreated, 2, {
    sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view', view: quote },
  })
  // A manual refresh after automatic polling stopped observes the same quote again.
  const manual = recreated.beginRead(2, 'manual')!
  assert.ok(recreated.finishRead(manual))
  recreated.schedule(2, quote)
  assert.equal(recreated.active(), false, 'manual refresh cannot rearm an expired same quote')
  assert.equal(clock.pendingCount(), 0)
  clock.advance(10000)
  assert.deepEqual(fired, [1], 'no automatic read follows the stopped expired quote')
})

test('a genuinely new quote replaces its own deadline within the original visit', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), () => true, clock, visit)
  controller.schedule(1, view({ expiresAtMs: 1500 }))
  clock.advance(1000)
  controller.schedule(1, view({ expiresAtMs: 1500 }))
  clock.advance(1000)
  assert.equal(controller.active(), false)
  const fresh = view({ expiresAtMs: 100000, polling: { initialMs: 500, maxDelayMs: 1000, maxDurationMs: 5000 } })
  const manual = controller.beginRead(1, 'manual')!
  assert.ok(controller.finishRead(manual))
  controller.schedule(1, fresh)
  assert.equal(controller.active(), true, 'a genuinely new quote establishes new deadlines')
  clock.advance(500)
  assert.deepEqual(fired, [1, 1], 'the new quote schedules its own automatic read')
})

test('session or account replacement creates a fresh visit with no inherited polling state', () => {
  const original = createCheckoutVisit('sess-a', 'acct-a')
  original.state = { kind: 'view', view: terminalView() }
  original.polling = createCheckoutPollingVisit()
  original.polling.stopped = true
  original.polling.stopAt = 123
  original.polling.startedAt = 1
  assert.equal(checkoutVisitFor(original, 'sess-a', 'acct-a'), original,
    'same session and account retain the bounded visit')
  const replacedSession = checkoutVisitFor(original, 'sess-b', 'acct-a')
  assert.notEqual(replacedSession, original)
  assert.equal(replacedSession.state, undefined)
  assert.equal(replacedSession.polling.stopped, false)
  assert.equal(replacedSession.polling.stopAt, Infinity)
  const replacedAccount = checkoutVisitFor(original, 'sess-a', 'acct-b')
  assert.notEqual(replacedAccount, original)
  assert.equal(replacedAccount.state, undefined)
  assert.equal(replacedAccount.polling.stopAt, Infinity)
})
