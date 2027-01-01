import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCheckoutPolling, createCheckoutPollingVisit } from '../src/checkout-polling.ts'
import { checkoutVisitFor, createCheckoutVisit, discardCheckoutVisitSchedule, restoreCheckoutVisit } from '../src/checkout-visit.ts'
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
  }, true)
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
  }, true), 'resume')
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
  }, true)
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
  }, true)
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

// P1 (third-round): authentication completing while the page is hidden must not
// strand the visit in loading. The reconcile decision suspends while hidden and,
// once visible, a visit with no completed read is eligible for exactly one initial
// read — repeated restores cannot duplicate it while the read is in flight.
test('a hidden-mounted visit restores to exactly one eligible initial read when visible', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit }

  // The screen mounts while hidden: suspend, no read, no timer.
  assert.equal(restoreCheckoutVisit(controller, 1, record, false), 'discard')
  assert.equal(controller.active(), false)
  clock.advance(5000)
  assert.deepEqual(fired, [], 'no automatic read while the page is hidden')

  // Becoming visible triggers the eligible initial read.
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load',
    'becoming visible triggers the eligible initial read')
  // The read is in flight: repeated visible restores do not duplicate it.
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  const signal = controller.beginRead(1, 'automatic')!
  assert.equal(controller.beginRead(1, 'automatic'), undefined, 'the initial read is single-flight')
  controller.finishRead(signal)
  // An aborted initial read cannot strand the visit: the eligibility remains.
  const aborted = controller.beginRead(1, 'automatic')!
  controller.cancel()
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load',
    'an aborted initial read stays eligible for recovery')
  controller.finishRead(aborted)

  // A completed read ends the initial-read eligibility for the visit.
  const completed = controller.beginRead(1, 'automatic')!
  controller.finishRead(completed)
  controller.schedule(1, view({ polling }))
  const withView = { ...record, state: { kind: 'view' as const, view: view({ polling }) } }
  assert.equal(restoreCheckoutVisit(controller, 1, withView, true), 'resume')
  clock.advance(0)
  assert.deepEqual(fired, [], 'a completed visit no longer performs initial reads')

  // A failure state leaves the visit to its approved recovery controls: the failed
  // read stops the schedule, restore returns none, and no automatic read restarts.
  controller.stop()
  const failed = { ...record, state: { kind: 'error' as const } }
  assert.equal(restoreCheckoutVisit(controller, 1, failed, true), 'none')
  clock.advance(10000)
  assert.deepEqual(fired, [], 'a failure state never restarts an automatic read')
})

// P2 (third-round): an in-flight automatic read interrupted by a revalidation
// unmount must leave a recoverable continuation. The recreated controller re-arms
// at the retained backoff cursor, and arm() bounds the recheck by the ORIGINAL
// visit deadline, so the interruption can never renew either budget.
test('an interrupted in-flight automatic read re-arms within the original visit deadline', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 2000, maxDurationMs: 5000 }
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(1000)
  assert.deepEqual(fired, [1])
  // The automatic read is in flight when the revalidation unmounts the screen.
  const signal = controller.beginRead(1, 'automatic')!
  assert.ok(signal)
  assert.equal(controller.active(), true, 'an in-flight automatic read is a live continuation')
  controller.cancel()
  assert.equal(controller.active(), false)

  // The recreated controller over the same visit: no continuation is live yet, and
  // the reported status is truthful — the retained cursor alone is not a continuation.
  const recreated = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  assert.equal(recreated.active(), false, 'no live continuation immediately after remount')

  // The visible restore re-arms the interrupted read at the retained cursor.
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view' as const, view: view({ polling: bounded }) } }
  assert.equal(restoreCheckoutVisit(recreated, 2, record, true), 'resume')
  assert.equal(clock.pendingCount(), 1, 'the interrupted read re-arms one continuation')
  assert.equal(recreated.active(), true)
  // The re-armed timer is due at the interrupt instant plus the retained cursor
  // (1000ms elapsed + 2000ms cursor), never later than the original visit budget.
  clock.advance(1999)
  assert.deepEqual(fired, [1], 'the re-armed read has not fired early')
  clock.advance(1)
  assert.deepEqual(fired, [1, 2], 'the interrupted continuation recovered')
  // The original 5000ms visit budget still bounds the recovered schedule: the next
  // recheck cannot be scheduled past it.
  const recovered = recreated.beginRead(2, 'automatic')!
  recreated.finishRead(recovered)
  recreated.schedule(2, view({ polling: { ...bounded, maxDurationMs: 30000 } }))
  clock.advance(10000)
  assert.deepEqual(fired, [1, 2], 'the re-armed read respects the original visit deadline')
  assert.equal(recreated.active(), false)
  assert.equal(clock.pendingCount(), 0)
})

// P2 (third-round): the reported polling status must reflect a live continuation
// only — a scheduled timer or an in-flight automatic read — never the retained
// backoff cursor, a suspended schedule, or a terminal stop.
test('the reported polling status reflects only a live continuation', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)

  // Before any schedule the cursor is absent: inactive.
  assert.equal(controller.active(), false)
  controller.schedule(1, view({ polling }))
  assert.equal(controller.active(), true, 'a scheduled timer is a live continuation')

  // The timer fires and the automatic read runs in flight: still live.
  clock.advance(1000)
  assert.deepEqual(fired, [1])
  const signal = controller.beginRead(1, 'automatic')!
  assert.equal(controller.active(), true, 'an in-flight automatic read is live')

  // A manual read in flight with no timer is not an automatic continuation.
  controller.cancel()
  const manualSignal = controller.beginRead(1, 'manual')!
  assert.equal(controller.active(), false, 'a manual read alone does not claim automatic rechecks')
  controller.finishRead(manualSignal)

  // A suspended schedule (hidden or unmount) reports inactive even though the
  // cursor and the pending recheck remain retained.
  controller.schedule(1, view({ polling }))
  controller.cancel()
  assert.equal(controller.active(), false, 'a suspended schedule is not a live continuation')

  // A terminal stop reports inactive even with a stale cursor value present.
  const stopped = createCheckoutPollingVisit()
  stopped.nextDelayMs = 2000
  const terminal = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, stopped)
  assert.equal(terminal.active(), false, 'a terminal stop is never a live continuation')
})

// P2 (third-round): repeated revalidations around an interrupted read cannot
// create duplicate continuations — one timer, one read at a time.
test('repeated revalidation around an interrupted read stays single-continuation', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 2000, maxDurationMs: 10000 }
  const first = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  first.schedule(1, view({ polling: bounded }))
  clock.advance(1000)
  const signal = first.beginRead(1, 'automatic')!
  first.cancel()

  // A second revalidation before the remount completes: the recreated controller
  // is itself cancelled, and a third recreation still leaves exactly one timer.
  const second = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  second.resume(2)
  assert.equal(clock.pendingCount(), 1)
  second.cancel()
  const third = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  third.resume(3)
  assert.equal(clock.pendingCount(), 1, 'only one continuation survives repeated revalidation')
  clock.advance(2000)
  assert.deepEqual(fired, [1, 3], 'exactly one read recovers the interrupted continuation')
})

// P1 (follow-up): rapid visibility restoration before the canceled initial GET
// settles must re-acquire the eligible initial read. The synchronous hide→show pair
// below mirrors the browser ordering where the aborted fetch's settlement cannot run
// between the two handlers — an aborted-but-unsettled request is not a live request.
test('a rapid restore before the canceled initial read settles re-acquires it', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit }
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  // The initial GET is in flight when the page hides: the request is aborted but
  // has not settled (the fetch rejection is still queued behind this task).
  const canceled = controller.beginRead(1, 'automatic')!
  assert.equal(restoreCheckoutVisit(controller, 1, record, false), 'discard')
  // Rapid restoration in the same task, before the canceled GET settles.
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  const reacquired = controller.beginRead(1, 'automatic')
  assert.ok(reacquired, 'a rapid restore re-acquires the initial read before the canceled one settles')
  // The discarded recheck schedule reports inactive while the re-acquired INITIAL
  // read runs — the initial read is not a recheck continuation. Its response will
  // schedule a fresh recheck (schedule resets the discarded stop) within the
  // original visit budget.
  assert.equal(controller.active(), false, 'the discarded schedule stays inactive while the re-acquired initial read runs')
  // The canceled GET settles afterwards: it cannot release or disturb the re-acquired
  // request, and its settlement restarts nothing on its own.
  assert.equal(controller.finishRead(canceled), false, 'a canceled settlement cannot release the re-acquired read')
  // Repeated rapid flips around the re-acquired read stay single-flight.
  assert.equal(restoreCheckoutVisit(controller, 1, record, false), 'discard')
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  const again = controller.beginRead(1, 'automatic')
  assert.ok(again, 'repeated rapid restoration keeps re-acquiring single-flight')
  assert.equal(controller.finishRead(reacquired!), false, 'only the newest request is releasable')
  assert.ok(controller.finishRead(again!))
  // The recovered visit settles into exactly one scheduled continuation.
  controller.schedule(1, view({ polling }))
  const withView = { ...record, state: { kind: 'view' as const, view: view({ polling }) } }
  assert.equal(restoreCheckoutVisit(controller, 1, withView, true), 'resume')
  clock.advance(1000)
  assert.deepEqual(fired, [1], 'the recovered visit schedules exactly one continuation')
})

// P1 (follow-up): the other ordering — the canceled initial read settles BEFORE the
// page becomes visible again — must leave the visit equally eligible.
test('a canceled initial read that settles before restoration stays eligible', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit }
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  const canceled = controller.beginRead(1, 'automatic')!
  assert.equal(restoreCheckoutVisit(controller, 1, record, false), 'discard')
  // The aborted GET's settlement runs while the page is still hidden.
  assert.ok(controller.finishRead(canceled), 'the canceled read settles first')
  assert.equal(controller.active(), false)
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'load')
  const fresh = controller.beginRead(1, 'automatic')
  assert.ok(fresh, 'the visit stays eligible after an early-settling cancellation')
  assert.equal(controller.active(), false, 'the discarded schedule reports inactive while the initial read is re-acquired')
  controller.finishRead(fresh!)
  controller.schedule(1, view({ polling }))
  clock.advance(1000)
  assert.deepEqual(fired, [1], 'the re-acquired read schedules its continuation')
})

// P1 (follow-up): session replacement during an unsettled cancellation — the
// replacement visit performs its own unblocked initial read, and the old
// controller's late settlement cannot touch it.
test('session replacement during a canceled read isolates the new visit', () => {
  const clock = new FakeClock()
  const fired: number[] = []
  const oldVisit = createCheckoutVisit('sess-a', 'acct-a')
  const old = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, oldVisit.polling)
  assert.equal(restoreCheckoutVisit(old, 1, oldVisit, true), 'load')
  const canceled = old.beginRead(1, 'automatic')!
  assert.equal(restoreCheckoutVisit(old, 1, oldVisit, false), 'discard')
  // The session is replaced while the cancellation is still unsettled.
  const replacement = checkoutVisitFor(oldVisit, 'sess-b', 'acct-a')
  assert.notEqual(replacement, oldVisit)
  const fresh = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, replacement.polling)
  assert.equal(restoreCheckoutVisit(fresh, 2, replacement, true), 'load')
  const initial = fresh.beginRead(2, 'automatic')
  assert.ok(initial, 'the replacement visit performs its own unblocked initial read')
  // The old settlement releases only the old controller's request slot.
  assert.ok(old.finishRead(canceled), 'the old settlement releases only the old request')
  assert.equal(fresh.active(), true)
  fresh.finishRead(initial!)
  fresh.schedule(2, view({ polling }))
  clock.advance(1000)
  assert.deepEqual(fired, [2], 'only the replacement visit reads')
})

// P2 (follow-up): natural cutoff — the visit budget expiring with no response in
// flight — must propagate to the renderer: no other event re-renders the polling
// marker, and the notification fires exactly once, without unrelated renders.
test('natural cutoff propagates the continuation change to the renderer', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const notified: number[] = []
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 4000, maxDurationMs: 5000 }
  const controller = createCheckoutPolling(() => {}, undefined, clock, visit,
    () => notified.push(clock.elapsed()))
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(1000)
  controller.schedule(1, view({ polling: bounded }))
  clock.advance(2000)
  controller.schedule(1, view({ polling: bounded }))
  // The third timer is capped by the 5000ms visit budget: it fires at exactly the
  // cutoff and stops the schedule with no read and no response settling.
  clock.advance(4000)
  assert.equal(notified.length, 1, 'natural cutoff notifies the renderer exactly once without unrelated renders')
  assert.equal(notified[0], 5000, 'natural cutoff propagates the continuation change to the renderer')
  assert.equal(controller.active(), false)
  assert.equal(clock.pendingCount(), 0)
})

// Consolidation (adversarial review): the two loss severities must never silently
// swap. Visibility loss DISCARDS the automatic schedule (§3.6 stop rule) — a later
// show restores no recheck; the revalidation unmount CONCEALS (cancel-only) and its
// visible restore re-arms within the original deadlines.
test('visibility loss discards the schedule while concealment retains it', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 2000, maxDurationMs: 30000 }
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view' as const, view: view({ polling: bounded }) } }
  // The visit is established with one armed recheck.
  controller.schedule(1, view({ polling: bounded }))
  assert.equal(clock.pendingCount(), 1)
  // Visibility loss discards: the recheck is dropped and the visit is stopped.
  assert.equal(restoreCheckoutVisit(controller, 1, record, false), 'discard')
  assert.equal(clock.pendingCount(), 0)
  // Becoming visible restores nothing: no re-arm, no read, the status is truthful.
  assert.equal(restoreCheckoutVisit(controller, 1, record, true), 'resume')
  clock.advance(20000)
  assert.deepEqual(fired, [], 'visibility loss keeps the automatic schedule discarded')
  assert.equal(controller.active(), false, 'the discarded schedule reports inactive')
  // A manual read still works, and its response schedules a fresh recheck within
  // the original visit budget.
  const manual = controller.beginRead(1, 'manual')!
  assert.ok(controller.finishRead(manual))
  controller.schedule(1, view({ polling: bounded }))
  assert.equal(controller.active(), true, 'a manual response schedules a fresh recheck')
  clock.advance(1000)
  assert.deepEqual(fired, [1], 'the fresh recheck fires within the original budget')
  // The concealment severity is different: the revalidation unmount's cancel-only
  // suspension re-arms within the retained deadlines.
  controller.cancel()
  const recreated = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  assert.equal(restoreCheckoutVisit(recreated, 2, record, true), 'resume')
  assert.equal(clock.pendingCount(), 1, 'the concealed schedule re-arms within the deadlines')
  clock.advance(2000)
  assert.deepEqual(fired, [1, 2], 'the concealed schedule fires within the deadlines')
})

// Fifth-round review: visibility loss during an authentication-revalidation window
// must be observed even though the checkout screen is unmounted and its listener is
// gone — the auth shell (the visit owner) discards the retained schedule at the visit
// level. Authentication completion must not resurrect the discarded continuation.
test('visibility loss during revalidation concealment keeps the schedule discarded', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view' as const, view: view({ polling }) } }
  controller.schedule(1, view({ polling }))
  assert.equal(clock.pendingCount(), 1)
  // Authentication revalidation unmounts the screen: concealment (cancel-only).
  controller.cancel()
  assert.equal(clock.pendingCount(), 0)
  // Repeated visibility transitions while the screen is unmounted: the shell's
  // visit-level observation discards (idempotently) on every hidden event.
  discardCheckoutVisitSchedule(record)
  discardCheckoutVisitSchedule(record)
  // Authentication completes and the screen remounts visible.
  const recreated = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  assert.equal(restoreCheckoutVisit(recreated, 2, record, true), 'resume')
  clock.advance(20000)
  assert.deepEqual(fired, [], 'visibility loss during revalidation keeps the concealed schedule discarded')
  assert.equal(recreated.active(), false, 'the discarded schedule reports inactive')
  assert.equal(clock.pendingCount(), 0)
  // The eligible initial read is unaffected by the discarded mark, and a manual
  // recheck's response schedules a fresh recheck within the original visit budget.
  const manual = recreated.beginRead(2, 'manual')!
  assert.ok(manual)
  assert.ok(recreated.finishRead(manual))
  recreated.schedule(2, view({ polling }))
  assert.equal(recreated.active(), true, 'the manual response schedules a fresh recheck')
  clock.advance(1000)
  assert.deepEqual(fired, [2], 'the fresh recheck fires within the original budget')
})

// Fifth-round review: a visit budget that expires during the revalidation unmount
// (concealment, no visibility loss) must not re-arm on the remount.
test('a visit budget exhausted during concealment is not re-armed', () => {
  const clock = new FakeClock()
  const visit = createCheckoutPollingVisit()
  const fired: number[] = []
  const bounded: CheckoutStatusPolling = { initialMs: 1000, maxDelayMs: 4000, maxDurationMs: 5000 }
  const controller = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  controller.schedule(1, view({ polling: bounded }))
  controller.cancel()
  // The whole 5000ms visit budget passes while the screen is unmounted.
  clock.advance(6000)
  const recreated = createCheckoutPolling((gen) => fired.push(gen), undefined, clock, visit)
  const record = { sessionId: 'sess-a', accountId: 'acct-a', polling: visit,
    state: { kind: 'view' as const, view: view({ polling: bounded }) } }
  assert.equal(restoreCheckoutVisit(recreated, 2, record, true), 'resume')
  clock.advance(10000)
  assert.deepEqual(fired, [], 'a budget exhausted during the unmount never re-arms')
  assert.equal(recreated.active(), false)
  assert.equal(clock.pendingCount(), 0)
})

// Fifth-round review: a discarded retained visit cannot affect a replacement
// session, account or visit — every replacement starts idle.
test('a discarded visit cannot affect its replacement', () => {
  const original = createCheckoutVisit('sess-a', 'acct-a')
  original.polling.nextDelayMs = 2000
  original.polling.dueAt = 1500
  discardCheckoutVisitSchedule(original)
  assert.equal(original.polling.stopped, true)
  const replacedSession = checkoutVisitFor(original, 'sess-b', 'acct-a')
  assert.notEqual(replacedSession, original)
  assert.equal(replacedSession.polling.stopped, false, 'the replacement session starts idle')
  assert.equal(replacedSession.polling.nextDelayMs, undefined)
  assert.equal(replacedSession.polling.dueAt, undefined)
  const replacedAccount = checkoutVisitFor(original, 'sess-a', 'acct-b')
  assert.notEqual(replacedAccount, original)
  assert.equal(replacedAccount.polling.stopped, false, 'the replacement account starts idle')
  assert.equal(checkoutVisitFor(original, 'sess-a', 'acct-a'), original, 'the same tuple retains the visit')
})
