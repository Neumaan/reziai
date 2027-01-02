import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { checkoutStatusFixture } from '../../../apps/api/tests/checkout-status-fixture.ts'
import { createIdentityStore } from '../src/identity.ts'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { deployment as testDeployment, fixtureBindings } from '../../auth/tests/fixtures.ts'
import { syntheticMarketA } from '../../config/tests/eligibility-fixture.ts'
import { installBillingWorld, type BillingPerson } from './commerce-billing-fixture.ts'

// Checkpoint 12.3 acceptance (Topic 12.3 §3.4/§3.6 and §7.2): the staged publication
// guard. The optional commerce.checkoutStatusPolling slice validates at draft, protected
// publish, policy change and rollback through the real governance gateway. Checkpoint
// 12.3.2 replaces 0019's staged key-presence rejection of commerce.checkout and
// commerce.checkoutExpirySweep with their strict validators: valid slices publish on
// every protected path, and malformed values — JSON null, non-integral or out-of-range
// numbers, wrong types, unknown or missing keys — reject with zero durable state
// changes, including the retained-commerce §7.2 controls where an otherwise valid
// unrelated-section change carries the seeded malformed key forward on the active or
// compatible historical commerce. The V22 counterfactual for the unconditional
// retained-commerce call is registered in scripts/mutation-controls.mjs.

const pgCode = (error: unknown): string | undefined => {
  if (error instanceof Error) {
    return (error as Error & { code?: string }).code ?? pgCode((error as { cause?: unknown }).cause)
  }
  return undefined
}
// The driver wraps the server error, so the deepest message is the PostgreSQL one.
const pgMessage = (error: unknown): string | undefined => {
  if (error instanceof Error) {
    return pgMessage((error as { cause?: unknown }).cause) ?? error.message
  }
  return undefined
}

type CommerceSection = Record<string, unknown> & { version?: string, offers?: Record<string, unknown> }

test('the staged 0019 publication guard validates polling and rejects both deferred keys on every protected path', async (t) => {
  const world = await installBillingWorld(t, 'c123p', { scopedGovernance: true })
  const context = () => ({ deadline: Date.now() + 15_000, signal: AbortSignal.timeout(15_000) })
  const actor = (person: BillingPerson) => ({ ...context(), accountId: person.account.id, identity: person.identity })
  const govActor = world.governanceActor()
  const authorityDb = world.connect('authority')

  // The real restricted governance gateway: the fixture's own internally-composed
  // publication store (governance login db + bound authority connection), so the
  // staged-key acceptance exercises the exact production-shaped composition.
  const governance = world.governance

  // The protected-command context exactly as the composed store builds it, including
  // the identity provider binding the SQL login/authority/identity checks consume.
  const providerBinding = () => {
    const identity = verificationRuntimeContext(testDeployment).identityDeployment!
    return {
      providerMaxSessionAgeMs: identity.providerMaxSessionAgeMs,
      providerTokenLifetimeMs: identity.providerTokenLifetimeMs,
      providerActivityQualified: identity.providerActivityQualified,
    }
  }
  const commandContext = () => JSON.stringify({
    environment: 'test', deployment: world.deploymentId, issuer: testDeployment.issuer,
    ...providerBinding(),
    actorId: govActor.accountId, subject: govActor.identity.subject,
    policyVersion: govActor.identityPolicyVersion,
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
    deadline: new Date(Date.now() + 30_000).toISOString(),
  })

  const activePublication = async () => {
    const { rows: [row] } = await world.admin.db.execute<{ id: string, version: number, settings_id: string, catalog_id: string }>(sql`
      select p.id, p.version, p.settings_id, p.catalog_id::text as catalog_id from public.active_config_publications a
      join public.config_publications p on p.environment = a.environment and p.id = a.publication_id
      where a.environment = 'test'`)
    return row
  }

  const settingsText = async (publicationId?: string) => {
    const active = publicationId ?? (await activePublication()).id
    const { rows: [row] } = await world.admin.db.execute<{ settings: string }>(sql`
      select s.settings::text as settings from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${active}`)
    return row.settings
  }

  const activeCommerce = async (publicationId?: string) => {
    const { rows: [row] } = await world.admin.db.execute<{ commerce: CommerceSection }>(sql`
      select s.settings->'commerce' as commerce from public.config_publications p
      join public.settings_versions s on s.environment = p.environment and s.id = p.settings_id
      where p.environment = 'test' and p.id = ${publicationId ?? (await activePublication()).id}`)
    return row.commerce
  }

  // §7.2 durable-state snapshot: the active pointer, settings and publication rows,
  // catalog and freeze state, audit records, outbox and seller-transition state.
  const snapshotDurable = async () => {
    const [pointer, counts, hash] = await Promise.all([
      activePublication(),
      world.admin.db.execute<{ publications: number, settings: number, catalogs: number, audits: number,
        outbox: number, transitions: number, approvals: number }>(sql`
        select (select count(*)::int from public.config_publications where environment = 'test') as publications,
          (select count(*)::int from public.settings_versions where environment = 'test') as settings,
          (select count(*)::int from public.catalog_versions where environment = 'test') as catalogs,
          (select count(*)::int from public.operator_actions where environment = 'test') as audits,
          (select count(*)::int from public.outbox_events where environment = 'test') as outbox,
          (select count(*)::int from public.seller_transitions where environment = 'test') as transitions,
          (select count(*)::int from public.release_approvals where environment = 'test') as approvals`),
      world.admin.db.execute<{ hash: string }>(sql`
        select md5(settings::text) as hash from public.settings_versions
          where environment = 'test' and id = (select settings_id from public.config_publications
          where environment = 'test' and id = (select publication_id from public.active_config_publications
          where environment = 'test'))`),
    ])
    return {
      pointer: pointer.id,
      publications: counts.rows[0].publications,
      settings: counts.rows[0].settings,
      catalogs: counts.rows[0].catalogs,
      audits: counts.rows[0].audits,
      outbox: counts.rows[0].outbox,
      transitions: counts.rows[0].transitions,
      approvals: counts.rows[0].approvals,
      settingsHash: hash.rows[0].hash,
    }
  }

  const seedCommerceKey = async (publicationId: string | undefined, key: string, value: unknown) => {
    const settingsId = publicationId ? (await world.admin.db.execute<{ settings_id: string }>(sql`
      select settings_id from public.config_publications where environment = 'test' and id = ${publicationId}`)).rows[0].settings_id
      : (await activePublication()).settings_id
    await world.admin.db.execute(sql`update public.settings_versions
      set settings = jsonb_set(settings, array['commerce', ${key}], ${JSON.stringify(value === null ? null : value)}::jsonb)
      where environment = 'test' and id = ${settingsId}`)
  }
  const stripCommerceKey = async (key: string, publicationId?: string) => {
    const settingsId = publicationId ? (await world.admin.db.execute<{ settings_id: string }>(sql`
      select settings_id from public.config_publications where environment = 'test' and id = ${publicationId}`)).rows[0].settings_id
      : (await activePublication()).settings_id
    await world.admin.db.execute(sql`update public.settings_versions
      set settings = settings #- array['commerce', ${key}]
      where environment = 'test' and id = ${settingsId}`)
  }

  // The approval digest exactly as the protected command computes it: the command's own
  // digest over the SQL commerce-policy content projection of the raw before/after
  // settings text, so raw numeric spellings and seeded keys reach the digest boundary
  // unchanged (the composed TS gateway normalizes JS numbers before SQL).
  const approveDigest = async (successorText: string) => {
    const before = await settingsText()
    const { rows: [row] } = await world.admin.db.execute<{ digest: string }>(sql`
      select governance_access.command_digest(jsonb_build_object(
        'previous', commerce_access.commerce_policy_content(${before}::jsonb),
        'next', commerce_access.commerce_policy_content(${successorText}::jsonb),
        'reconciliations', '{}'::jsonb)) as digest`)
    return row.digest
  }

  // A changed-commerce approval over a raw successor settings text through the real
  // composed authority gateway.
  const approveSuccessor = async (successorText: string, reason: string) => {
    const active = await activePublication()
    const approval = await governance.approveCommerce(govActor, {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: await approveDigest(successorText), reason,
    })
    return approval.targetId
  }

  // The real restricted protected publish command on the governance login. The
  // successor settings arrive as JSON TEXT spliced verbatim into the candidate so raw
  // numeric spellings survive to the SQL guard (the composed TS gateway normalizes
  // numbers before they reach SQL).
  const sqlPublish = async (successorText: string, request: Record<string, unknown>) => {
    const active = await activePublication()
    const candidateText = `{"publicationId":${JSON.stringify(randomUUID())},"settingsId":${JSON.stringify(randomUUID())}` +
      `,"catalogId":${JSON.stringify(active.catalog_id)},"settings":${successorText},"summary":{}}`
    return world.governanceDb.execute(sql`select governance_access.write_settings_publication(
      ${commandContext()}::jsonb, 'settings.publish', ${JSON.stringify({
        requestId: randomUUID(), reason: 'Staged guard fixture', ...request,
      })}::jsonb, ${candidateText}::jsonb)`)
  }

  const sqlRollback = async (targetId: string, targetVersion: number, successorText: string) => {
    const active = await activePublication()
    const targetCatalog = (await world.admin.db.execute<{ catalog_id: string }>(sql`
      select catalog_id::text as catalog_id from public.config_publications
      where environment = 'test' and id = ${targetId}`)).rows[0].catalog_id
    const candidateText = `{"publicationId":${JSON.stringify(randomUUID())},"settingsId":${JSON.stringify(randomUUID())}` +
      `,"catalogId":${JSON.stringify(targetCatalog)},"settings":${successorText},"summary":{}}`
    return world.governanceDb.execute(sql`select governance_access.write_settings_publication(
      ${commandContext()}::jsonb, 'settings.rollback', ${JSON.stringify({
        requestId: randomUUID(),
        reason: 'Staged rollback guard',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        target: { kind: 'published', publication: { id: targetId, version: targetVersion } },
      })}::jsonb, ${candidateText}::jsonb)`)
  }

  // The protected governance.policy.change command on the authority login: a
  // permission-reduction role-policy change (the proven in-authority shape) carrying
  // the retained commerce forward.
  const sqlPolicyChange = async () => {
    const active = await activePublication()
    const policy = JSON.parse(await settingsText()).governance as {
      roles: Array<{ id: string, kind: string, permissions: Array<Record<string, unknown>> }>, ownerRoles: string[]
    }
    const roles = policy.roles.map((role, index) => index === 0
      ? { ...role, permissions: role.permissions.filter((permission) =>
          !((permission as { action?: string, section?: string }).action === 'settings.history.read'
            && (permission as { section?: string }).section === 'privacy')) }
      : role)
    return authorityDb.execute(sql`select governance_access.activate_governance_policy(
      ${commandContext()}::jsonb, ${JSON.stringify({
        requestId: randomUUID(),
        reason: 'Staged policy-change guard',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        policy: { schemaVersion: 1, roles, ownerRoles: policy.ownerRoles },
      })}::jsonb)`)
  }

  // A commerce publication through the real composed gateway. The successor settings
  // text is derived from the stored active settings so its content (and the approval
  // digest) matches exactly what the protected command projects.
  const publishCommerce = async (commerce: Record<string, unknown>, values: Record<string, unknown>, tag: string) => {
    const active = await activePublication()
    const successor = JSON.parse(await settingsText())
    successor.commerce = commerce
    const successorText = JSON.stringify(successor)
    const approval = await governance.approveCommerce(govActor, {
      requestId: randomUUID(), expectedPublicationId: active.id, expectedDesignation: 1,
      purpose: 'commerce-transition', targetEvidenceDigest: await approveDigest(successorText),
      reason: `Approve staged ${tag}`,
    })
    return governance.publishSettings(govActor, {
      requestId: randomUUID(),
      proposal: {
        schemaVersion: 1,
        reason: `Publish staged ${tag}`,
        expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
        changes: [{ section: 'commerce' as const, values }],
      },
      commerceTransition: { approvalId: approval.targetId, reconciliations: {} },
    })
  }

  const polling = { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000 }
  const publishPolling = async (slice: Record<string, number> | null, tag: string) => {
    const previous = (await activeCommerce()) as Record<string, unknown>
    const values = {
      activeSellerProfileId: previous.activeSellerProfileId,
      routes: previous.routes,
      ...('providerOperations' in previous ? { providerOperations: previous.providerOperations } : {}),
      offers: { schemaVersion: 1, offers: (previous.offers as { offers: unknown[] }).offers },
      ...('checkout' in previous ? { checkout: previous.checkout } : {}),
      ...('checkoutExpirySweep' in previous ? { checkoutExpirySweep: previous.checkoutExpirySweep } : {}),
      ...(slice ? { checkoutStatusPolling: slice } : {}),
    }
    const commerce = { ...previous }
    if (slice) commerce.checkoutStatusPolling = slice
    else delete commerce.checkoutStatusPolling
    return publishCommerce(commerce, values, tag)
  }

  const buyer = await world.newBuyer('polling')
  await world.admit(buyer)
  const readStatus = () => world.store.readCheckoutStatus(actor(buyer), context())

  await t.test('a valid polling-only publication commits through the real gateway and the reader projects it', async () => {
    const before = await snapshotDurable()
    await publishPolling(polling, 'initial')
    assert.notEqual((await activePublication()).id, before.pointer)
    const view = await readStatus()
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.deepEqual(view.polling, polling)
  })

  await t.test('V18: an invalid active checkout slice alone never impairs the other projections or recovery', async () => {
    // Topic 12.3 §3.4 (checkpoint 12.3.2): an owner-seeded malformed active
    // commerce.checkout slice drops only its own consumption - the status
    // projection, offer resolution and the frozen recovery receipt stay
    // available, while new admission fails closed with the typed
    // offer_unavailable (the window can never be derived from an invalid slice).
    const holder = await world.newBuyer('v18holder')
    await world.attest(holder)
    await world.accept(holder)
    const resolver = await world.newBuyer('v18resolver')
    await world.attest(resolver)
    await world.accept(resolver)
    const holderStatus = () => world.store.readCheckoutStatus(actor(holder), context())
    const quote = await world.resolve(holder)
    assert.equal(quote.status, 'available')
    const frozenRequestId = randomUUID()
    const frozen = await world.store.admitCheckout(actor(holder), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
      requestId: frozenRequestId, quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
    })
    assert.equal((await holderStatus()).status, 'selected')
    await seedCommerceKey(undefined, 'checkout', { quoteWindowMinutes: 60.5 })
    try {
      // The status projection and a fresh account's offer resolution stay available.
      assert.equal((await holderStatus()).status, 'selected')
      assert.equal((await world.resolve(resolver)).status, 'available')
      // Recovery: the exact original tuple returns the frozen receipt without
      // consuming the invalid slice.
      const recovered = await world.store.admitCheckout(actor(holder), context(), {
        market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
        requestId: frozenRequestId, quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
      })
      assert.deepEqual(recovered, frozen)
      // A scoped conflict still compares before the slice is consumed.
      await assert.rejects(world.store.admitCheckout(actor(holder), context(), {
        market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
        requestId: frozenRequestId, quotedAmountMinor: quote.amountMinor + 1, quotedCurrency: quote.currency,
      }), (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'conflict')
      // New admission fails closed: no checkout row is ever derived from an
      // invalid active window.
      await assert.rejects(world.store.admitCheckout(actor(resolver), context(), {
        market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
        requestId: randomUUID(), quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
      }), (error: unknown) => error instanceof Error && (error as { status?: string }).status === 'offer_unavailable',
        'an invalid active window never admits a new checkout')
    } finally {
      await stripCommerceKey('checkout')
      await world.publishQuoteWindow(60)
    }
    // With the valid slice republished, new admission works again.
    const after = await world.store.admitCheckout(actor(resolver), context(), {
      market: syntheticMarketA, offerId: 'pass.synthetic', catalogPriceId: quote.priceId,
      requestId: randomUUID(), quotedAmountMinor: quote.amountMinor, quotedCurrency: quote.currency,
    })
    assert.equal(after.status, 'admitted')
  })

  await t.test('republishing without polling removes the projection; a malformed active slice also omits it', async () => {
    await publishPolling(null, 'removed')
    const view = await readStatus()
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.equal(view.polling, null, 'an absent policy omits the polling projection')
    // §3.4 runtime isolation: an owner-seeded malformed active slice projects nothing.
    await seedCommerceKey(undefined, 'checkoutStatusPolling', { initialMs: 1000.5, maxDelayMs: 30000, maxDurationMs: 120000 })
    const invalidView = await readStatus()
    assert.equal(invalidView.status, 'selected')
    if (invalidView.status !== 'selected') return
    assert.equal(invalidView.polling, null)
    await stripCommerceKey('checkoutStatusPolling')
  })

  await t.test('invalid polling shapes reject at the real gateway draft layer with zero durable change', async () => {
    const before = await snapshotDurable()
    const cases: Array<[string, unknown]> = [
      ['non-integral', { initialMs: 1000.5, maxDelayMs: 30000, maxDurationMs: 120000 }],
      ['below bounds', { initialMs: 999, maxDelayMs: 30000, maxDurationMs: 120000 }],
      ['above bounds', { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 300001 }],
      ['cross-field delay', { initialMs: 30000, maxDelayMs: 1000, maxDurationMs: 120000 }],
      ['cross-field duration', { initialMs: 2000, maxDelayMs: 30000, maxDurationMs: 1000 }],
      ['json null value', { initialMs: null, maxDelayMs: 30000, maxDurationMs: 120000 }],
      ['numeric string', { initialMs: '1000', maxDelayMs: 30000, maxDurationMs: 120000 }],
      ['boolean', { initialMs: true, maxDelayMs: 30000, maxDurationMs: 120000 }],
      ['array value', [1000, 30000, 120000]],
      ['null slice', null],
      ['unknown key', { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 120000, extraMs: 1000 }],
      ['missing field', { initialMs: 1000, maxDurationMs: 120000 }],
    ]
    for (const [label, slice] of cases) {
      const previous = await activeCommerce()
      const values = {
        activeSellerProfileId: previous.activeSellerProfileId,
        routes: previous.routes,
        offers: { schemaVersion: 1, offers: (previous.offers as { offers: unknown[] }).offers },
        checkoutStatusPolling: slice,
      }
      const active = await activePublication()
      await assert.rejects(() => governance.publishSettings(govActor, {
        requestId: randomUUID(),
        proposal: {
          schemaVersion: 1,
          reason: `Publish staged polling ${label}`,
          expectedActivePublication: { kind: 'published' as const, publication: { id: active.id, version: active.version } },
          changes: [{ section: 'commerce' as const, values }],
        },
      }), (error: unknown) => error instanceof Error && /invalid_request/.test(error.message), label)
    }
    assert.deepEqual(await snapshotDurable(), before)
  })

  await t.test('V22 (0020): a changed-commerce publish carrying the checkout keys validates, commits valid slices and rejects malformed values with zero durable change', async () => {
    const publishWithKey = async (key: string, value: unknown) => {
      const previous = await activeCommerce()
      const successor = JSON.parse(await settingsText())
      successor.commerce = { ...(previous as Record<string, unknown>), [key]: value }
      const successorText = JSON.stringify(successor)
      const approval = await approveSuccessor(successorText, 'Staged checkout key publish')
      const active = await activePublication()
      return () => sqlPublish(successorText, {
        proposal: {
          schemaVersion: 1, reason: 'Staged checkout key publish',
          expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
          changes: [{ section: 'commerce', values: successor.commerce }],
        },
        commerceTransition: { approvalId: approval, reconciliations: {} },
      })
    }

    // Valid slices publish through the SQL validators (the 0019 key-presence
    // rejection is withdrawn by 0020); each is a genuine commerce change from
    // the fixture-seeded values, so the durable pointer moves and the active
    // commerce carries each committed slice.
    for (const [key, value] of [
      ['checkout', { quoteWindowMinutes: 30 }],
      ['checkoutExpirySweep', { intervalMs: 30000, batchSize: 10 }],
    ] as Array<[string, unknown]>) {
      const before = await snapshotDurable()
      await (await publishWithKey(key, value))()
      assert.notEqual((await activePublication()).id, before.pointer,
        `${key} = ${JSON.stringify(value)} publishes through the validator`)
      assert.deepEqual((await activeCommerce())[key], value)
    }
    // Each malformed value independently: JSON null, wrong types, non-integral,
    // out-of-range, unknown and missing keys reject with the typed validator
    // failure and zero durable change.
    for (const [key, value, message] of [
      ['checkout', null, 'Checkout quote policy unavailable'],
      ['checkout', { quoteWindowMinutes: 60.5 }, 'Checkout quote policy unavailable'],
      ['checkout', { quoteWindowMinutes: 19 }, 'Checkout quote policy unavailable'],
      ['checkout', { quoteWindowMinutes: 1441 }, 'Checkout quote policy unavailable'],
      ['checkout', { quoteWindowMinutes: '60' }, 'Checkout quote policy unavailable'],
      ['checkout', { quoteWindowMinutes: 60, extra: 1 }, 'Checkout quote policy unavailable'],
      ['checkout', {}, 'Checkout quote policy unavailable'],
      ['checkoutExpirySweep', null, 'Checkout expiry sweep policy unavailable'],
      ['checkoutExpirySweep', { intervalMs: 9999, batchSize: 25 }, 'Checkout expiry sweep policy unavailable'],
      ['checkoutExpirySweep', { intervalMs: 60000, batchSize: 0 }, 'Checkout expiry sweep policy unavailable'],
      ['checkoutExpirySweep', { intervalMs: 60000.5, batchSize: 25 }, 'Checkout expiry sweep policy unavailable'],
      ['checkoutExpirySweep', { intervalMs: 60000 }, 'Checkout expiry sweep policy unavailable'],
      ['checkoutExpirySweep', { intervalMs: 60000, batchSize: 25, extra: 1 }, 'Checkout expiry sweep policy unavailable'],
    ] as Array<[string, unknown, string]>) {
      const attempt = await publishWithKey(key, value)
      const before = await snapshotDurable()
      await assert.rejects(attempt, (error: unknown) =>
        pgCode(error) === '55000' && pgMessage(error)?.includes(message) === true,
        `${key} = ${JSON.stringify(value)}`)
      assert.deepEqual(await snapshotDurable(), before, `${key} = ${JSON.stringify(value)} commits nothing`)
    }
  })

  await t.test('V22 §7.2: an unrelated-section publish carrying retained malformed commerce is rejected at the unconditional retained-commerce validation', async () => {
    // Owner-only fixture setup seeds a malformed checkout key into the ACTIVE
    // commerce (a valid slice is retained commerce the §7.2 path must carry).
    await seedCommerceKey(undefined, 'checkout', { quoteWindowMinutes: 60.5 })
    const before = await snapshotDurable()

    // commerce_change is false: the successor carries forward exactly the active commerce
    // JSON and catalog while changing only the unrelated presentation section.
    const successor = JSON.parse(await settingsText())
    const brand = { ...(successor.presentation.brand as Record<string, string>), '--rs-brand-highlight': '#EECC80' }
    successor.presentation = { ...successor.presentation, brand }
    const successorText = JSON.stringify(successor)
    const active = await activePublication()
    await assert.rejects(() => sqlPublish(successorText, {
      proposal: {
        schemaVersion: 1, reason: 'Unrelated presentation change with retained commerce',
        expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
        changes: [{ section: 'presentation', values: brand }],
      },
    }), (error: unknown) => pgCode(error) === '55000' && pgMessage(error)?.includes('Checkout quote policy unavailable') === true,
      'the retained-commerce publish commits a malformed commerce key')
    assert.deepEqual(await snapshotDurable(), before,
      'the retained-commerce publish commits no pointer, settings, publication, catalog, audit, outbox or transition change')

    // The paired fixture without the malformed key must commit the same change.
    await stripCommerceKey('checkout')
    const clean = JSON.parse(await settingsText())
    clean.presentation = { ...clean.presentation, brand }
    const cleanActive = await activePublication()
    await sqlPublish(JSON.stringify(clean), {
      proposal: {
        schemaVersion: 1, reason: 'Unrelated presentation change',
        expectedActivePublication: { kind: 'published', publication: { id: cleanActive.id, version: cleanActive.version } },
        changes: [{ section: 'presentation', values: brand }],
      },
    })
    assert.notEqual((await activePublication()).id, before.pointer)
  })

  await t.test('V22 §7.2: a compatible rollback carrying retained forbidden commerce is rejected the same way', async () => {
    // Establish a rollback target with a genuinely different, otherwise valid unrelated
    // section (presentation) through the real gateway, then move the active pointer on.
    await world.publishPresentationChange('#CCFFEE')
    const targetPublication = await activePublication()
    await world.publishPresentationChange()

    // Seed the malformed key into BOTH the active and the compatible historical
    // commerce (identical effective commerce JSON, same catalog).
    await seedCommerceKey(undefined, 'checkoutExpirySweep', { intervalMs: 60000, batchSize: 26 })
    await seedCommerceKey(targetPublication.id, 'checkoutExpirySweep', { intervalMs: 60000, batchSize: 26 })

    const before = await snapshotDurable()
    const targetSettings = await settingsText(targetPublication.id)
    await assert.rejects(() => sqlRollback(targetPublication.id, targetPublication.version, targetSettings),
      (error: unknown) => pgCode(error) === '55000' && pgMessage(error)?.includes('Checkout expiry sweep policy unavailable') === true)
    assert.deepEqual(await snapshotDurable(), before, 'the retained-commerce rollback commits nothing')

    // The paired fixture without the malformed key commits the compatible rollback.
    await stripCommerceKey('checkoutExpirySweep')
    await stripCommerceKey('checkoutExpirySweep', targetPublication.id)
    const cleanTarget = await settingsText(targetPublication.id)
    await sqlRollback(targetPublication.id, targetPublication.version, cleanTarget)
    assert.notEqual((await activePublication()).id, before.pointer)
  })

  await t.test('V22: a policy change carrying retained malformed commerce is rejected through its own guard', async () => {
    await seedCommerceKey(undefined, 'checkout', { quoteWindowMinutes: 0 })
    const before = await snapshotDurable()
    await assert.rejects(() => sqlPolicyChange(), (error: unknown) =>
      pgCode(error) === '55000' && pgMessage(error)?.includes('Checkout quote policy unavailable') === true)
    assert.deepEqual(await snapshotDurable(), before, 'the policy change commits nothing')

    // The paired policy change without the malformed key commits.
    await stripCommerceKey('checkout')
    await sqlPolicyChange()
    assert.notEqual((await activePublication()).id, before.pointer)
  })

  await t.test('V22: exact-integral polling spellings reach the pending status API; malformed values reject', async (subtest) => {
    const before = await snapshotDurable()
    const api = checkoutStatusFixture(world.store, createIdentityStore(world.connect('identity')), buyer.identity.subject)
    subtest.after(() => api.close())

    // The successor settings are spliced as JSON TEXT with the raw numeric token
    // preserved (a duplicate trailing commerce key wins the jsonb cast), so the SQL
    // validator sees the exact spelling (the composed TS gateway normalizes JS numbers
    // before SQL — the protected command itself is the exact numeric boundary).
    const rawPollingSuccessor = async (pollingToken: string) => {
      const stored = await settingsText()
      const commerceText = `${JSON.stringify(JSON.parse(stored).commerce).slice(0, -1)},"checkoutStatusPolling":${pollingToken}}`
      return `${stored.slice(0, -1)},"commerce":${commerceText}}`
    }

    // Include both inclusive field bounds and exact equality at the cross-field bounds.
    const accepted = [
      '{"initialMs": 1000.0, "maxDelayMs": 1000.000, "maxDurationMs": 1000.00}',
      '{"initialMs": 2e3, "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": 30000, "maxDelayMs": 30000.000, "maxDurationMs": 300000.00}',
    ]
    for (const token of accepted) {
      const successorText = await rawPollingSuccessor(token)
      const approval = await approveSuccessor(successorText, 'Staged polling spelling')
      const active = await activePublication()
      await sqlPublish(successorText, {
        proposal: {
          schemaVersion: 1, reason: 'Staged polling spelling',
          expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
          changes: [{ section: 'commerce', values: JSON.parse(successorText).commerce }],
        },
        commerceTransition: { approvalId: approval, reconciliations: {} },
      })
      const expected = JSON.parse(token)
      assert.deepEqual((await activeCommerce()).checkoutStatusPolling, expected,
        `the exact-integral spelling ${token} publishes`)
      if (token === accepted[0]) {
        const { rows: [row] } = await world.admin.db.execute<{ initial: string }>(sql`
          select settings #>> '{commerce,checkoutStatusPolling,initialMs}' as initial
          from public.settings_versions where id = ${(await activePublication()).settings_id}`)
        assert.equal(row.initial, '1000.0', 'the fixture retains the fractional zero in persisted JSONB')
      }
      const http = await api.read()
      assert.equal(http.statusCode, 200, 'a published exact-integral polling value must survive the restricted status read')
      assert.ok(http.view.success)
      assert.equal(http.view.data.status, 'selected')
      assert.equal(http.view.data.selection, 'unresolved')
      assert.equal(http.view.data.checkoutLifecycle, 'pending')
      assert.deepEqual(http.view.data.polling, expected)
      const stored = await readStatus()
      assert.equal(stored.status, 'selected')
      assert.deepEqual(stored.polling, expected)
    }

    // Near-integers, fractions, strings, booleans, nulls, unknown and missing keys
    // reject with the typed failure and commit nothing.
    const rejected = [
      '{"initialMs": 999.999999999999999999, "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": 1000.5, "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": 1000, "maxDelayMs": 30001, "maxDurationMs": 120000}',
      '{"initialMs": 1000, "maxDelayMs": 30000, "maxDurationMs": 300001}',
      '{"initialMs": 2000, "maxDelayMs": 1000, "maxDurationMs": 120000}',
      '{"initialMs": 2000, "maxDelayMs": 30000, "maxDurationMs": 1000}',
      '{"initialMs": "1000", "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": true, "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": null, "maxDelayMs": 30000, "maxDurationMs": 120000}',
      '{"initialMs": 1000, "maxDelayMs": 30000, "maxDurationMs": 120000, "extraMs": 1000}',
      '{"initialMs": 1000, "maxDurationMs": 120000}',
    ]
    const afterAccepted = await snapshotDurable()
    for (const token of rejected) {
      const successorText = await rawPollingSuccessor(token)
      const approval = await approveSuccessor(successorText, 'Staged polling spelling')
      const active = await activePublication()
      const stable = await snapshotDurable()
      await assert.rejects(() => sqlPublish(successorText, {
        proposal: {
          schemaVersion: 1, reason: 'Staged polling spelling',
          expectedActivePublication: { kind: 'published', publication: { id: active.id, version: active.version } },
          changes: [{ section: 'commerce', values: JSON.parse(successorText).commerce }],
        },
        commerceTransition: { approvalId: approval, reconciliations: {} },
      }), (error: unknown) => /Checkout status polling policy unavailable/.test(pgMessage(error) ?? ''), token)
      assert.deepEqual(await snapshotDurable(), stable, `the rejected spelling ${token} commits nothing`)
    }
    const stillCurrent = await api.read()
    assert.equal(stillCurrent.statusCode, 200)
    assert.ok(stillCurrent.view.success && stillCurrent.view.data.status === 'selected')
    assert.deepEqual(stillCurrent.view.data.polling, JSON.parse(accepted.at(-1)!))
    assert.ok(afterAccepted.publications > before.publications)

    const expiredBuyer = await world.newBuyer('expired-polling')
    // Topic 12.3 §3.3 (checkpoint 12.3.2): expires_at is frozen at admission, so
    // the expired window is seeded as a direct owner insert with the buyer's
    // acceptance pins instead of a post-admission expiry mutation.
    await world.insertCheckout(expiredBuyer, { expiresAt: new Date(Date.now() - 1_000) })
    const expired = await world.store.readCheckoutStatus(actor(expiredBuyer), context())
    assert.equal(expired.status, 'selected')
    assert.equal(expired.selection, 'unresolved')
    assert.equal(expired.polling, null, 'an expired pending quote remains readable without automatic polling')
  })

  await t.test('governance HTTP checks the original polling numbers before validating or publishing', async (subtest) => {
    const api = checkoutStatusFixture(world.store, createIdentityStore(world.connect('identity')), buyer.identity.subject, {
      governance, subject: govActor.identity.subject,
    })
    subtest.after(() => api.close())

    async function command(pollingJson: string) {
      const active = await activePublication()
      const previous = await activeCommerce()
      const fields = {
        activeSellerProfileId: previous.activeSellerProfileId,
        routes: previous.routes,
        providerOperations: previous.providerOperations,
        offers: { schemaVersion: 1, offers: (previous.offers as { offers: unknown[] }).offers },
        ...('checkout' in previous ? { checkout: previous.checkout } : {}),
        ...('checkoutExpirySweep' in previous ? { checkoutExpirySweep: previous.checkoutExpirySweep } : {}),
      }
      const valuesJson = `${JSON.stringify(fields).slice(0, -1)},${pollingJson}}`
      const expectedActivePublication = { kind: 'published', publication: { id: active.id, version: active.version } }
      const reason = 'Check polling JSON numbers at the governance gateway'
      const proposal = `{"schemaVersion":1,"reason":${JSON.stringify(reason)},"expectedActivePublication":${JSON.stringify(expectedActivePublication)},` +
        `"changes":[{"section":"commerce","values":${valuesJson}}]}`
      // Bind the fixture approval to the candidate the old lossy gateway would
      // publish. Otherwise a missing approval could hide a parsing regression.
      const rounded = JSON.parse(valuesJson).checkoutStatusPolling
      const successor = JSON.parse(await settingsText())
      successor.commerce = { ...previous, checkoutStatusPolling: rounded }
      const approvalId = await approveSuccessor(JSON.stringify(successor), reason)
      const publish = `{"requestId":${JSON.stringify(randomUUID())},"proposal":${proposal},` +
        `"commerceTransition":{"approvalId":${JSON.stringify(approvalId)},"reconciliations":{}}}`
      return { proposal, publish, rounded }
    }

    async function scopedApi(role: 'presentation-operator' | 'history-operator') {
      const operator = await world.newBuyer(role.replace('-', '_'))
      await world.admin.db.execute(sql`
        insert into privileged_role_assignments(environment, account_id, role_id, role_kind, granted_by)
        values ('test', ${operator.account.id}, ${role}, 'operator', ${govActor.accountId})
      `)
      const scoped = checkoutStatusFixture(world.store, createIdentityStore(world.connect('identity')),
        buyer.identity.subject, { governance, subject: operator.identity.subject })
      subtest.after(() => scoped.close())
      return scoped
    }
    const presentationOperator = await scopedApi('presentation-operator')
    const historyOperator = await scopedApi('history-operator')
    const fractional = await command('"checkoutStatusPolling":{"initialMs":1000.5,"maxDelayMs":30000,"maxDurationMs":130000}')
    const beforeFraction = await snapshotDurable()
    const draftResponse = await api.settings('validate', fractional.proposal)
    assert.equal(draftResponse.statusCode, 400)
    assert.equal(draftResponse.json().status, 'invalid', 'recognized commerce retains its typed draft validation result')
    assert.deepEqual(draftResponse.json().findings.map(({ code, path }: { code: string; path: string }) => ({ code, path })),
      [{ code: 'invalid_type', path: 'commerce.checkoutStatusPolling.initialMs' }],
      'fractional draft reports only the allowlisted field and code')
    const publishResponse = await api.settings('publish', fractional.publish)
    assert.equal(publishResponse.statusCode, 400)
    assert.equal(publishResponse.json().status, 'invalid_request')
    for (const [scoped, scope] of [[presentationOperator, 'commerce section'], [historyOperator, 'settings action']] as const) {
      const draftDenied = await scoped.settings('validate', fractional.proposal)
      assert.equal(draftDenied.statusCode, 403, `draft checks ${scope} scope before numeric findings`)
      assert.equal(draftDenied.json().status, 'access_denied')
      const publishDenied = await scoped.settings('publish', fractional.publish)
      assert.equal(publishDenied.statusCode, 403, `publish checks ${scope} scope before numeric rejection`)
      assert.equal(publishDenied.json().status, 'access_denied')
    }
    const mixed = JSON.parse(fractional.proposal)
    mixed.changes.unshift({ section: 'presentation', values: {
      ...verificationRuntimeFixture('test').policies.presentation!.brand, '--rs-brand-highlight': '#FFDE93',
    } })
    const mixedDraft = await api.settings('validate', JSON.stringify(mixed))
    assert.equal(mixedDraft.statusCode, 400)
    assert.equal(mixedDraft.json().status, 'invalid')
    const mixedPublish = { ...JSON.parse(fractional.publish), proposal: mixed }
    assert.equal((await presentationOperator.settings('validate', JSON.stringify(mixed))).statusCode, 403)
    assert.equal((await presentationOperator.settings('publish', JSON.stringify(mixedPublish))).statusCode, 403)
    assert.equal((await api.settings('publish', JSON.stringify(mixedPublish))).json().status, 'invalid_request')
    mixed.changes[1].section = 'unrecognized'
    assert.equal((await api.settings('validate', JSON.stringify(mixed))).json().status, 'invalid_request')
    assert.equal((await api.settings('publish', JSON.stringify(mixedPublish))).json().status, 'invalid_request')
    assert.deepEqual(await snapshotDurable(), beforeFraction, 'authorization and validation failures commit nothing')

    const near = await command('"checkoutStatusPolling":{"initialMs":999.999999999999999999,"maxDelayMs":30000,"maxDurationMs":130000}')
    const stable = await snapshotDurable()
    const nearDraft = await api.settings('validate', near.proposal)
    assert.equal(nearDraft.statusCode, 400, 'governance draft rejects a near-integer before it rounds')
    assert.equal(nearDraft.json().status, 'invalid')
    assert.ok(nearDraft.json().findings.some(({ path }: { path: string }) => path === 'commerce.checkoutStatusPolling.initialMs'))
    assert.equal((await api.settings('publish', near.publish)).statusCode, 400,
      'governance publish rejects a near-integer before it rounds')
    assert.deepEqual(await snapshotDurable(), stable, 'the invalid settings change commits nothing')

    const invalid = [
      ['fraction above max that rounds down', '"checkoutStatusPolling":{"initialMs":30000.000000000000000001,"maxDelayMs":30000,"maxDurationMs":130000}'],
      ['escaped effective field with a fractional exponent', String.raw`"checkoutStatusPolling":{"initial\u004ds":999999999999999999999e-18,"maxDelayMs":30000,"maxDurationMs":130000}`],
      ['invalid last duplicate', String.raw`"checkoutStatusPolling":{"initialMs":1000,"initial\u004ds":999.999999999999999999,"maxDelayMs":30000,"maxDurationMs":130000}`],
      ['invalid last escaped slice', String.raw`"checkoutStatusPolling":{"initialMs":1000,"maxDelayMs":30000,"maxDurationMs":130000},"checkoutStatus\u0050olling":{"initialMs":999.999999999999999999,"maxDelayMs":30000,"maxDurationMs":130000}`],
      ['large exponent', `"checkoutStatusPolling":{"initialMs":1e${'9'.repeat(2048)},"maxDelayMs":30000,"maxDurationMs":130000}`],
      ['underflow', '"checkoutStatusPolling":{"initialMs":1e-99999,"maxDelayMs":30000,"maxDurationMs":130000}'],
      ['fraction', '"checkoutStatusPolling":{"initialMs":1000.5,"maxDelayMs":30000,"maxDurationMs":130000}'],
      ['out of range', '"checkoutStatusPolling":{"initialMs":1000,"maxDelayMs":30000,"maxDurationMs":300001}'],
      ['delay below initial', '"checkoutStatusPolling":{"initialMs":2000,"maxDelayMs":1000,"maxDurationMs":130000}'],
      ['duration below initial', '"checkoutStatusPolling":{"initialMs":2000,"maxDelayMs":30000,"maxDurationMs":1000}'],
      ['numeric string', '"checkoutStatusPolling":{"initialMs":"1000","maxDelayMs":30000,"maxDurationMs":130000}'],
      ['null policy', '"checkoutStatusPolling":null'],
    ] as const
    for (const [label, pollingJson] of invalid) {
      const request = await command(pollingJson)
      const before = await snapshotDurable()
      assert.equal((await api.settings('validate', request.proposal)).statusCode, 400, `draft rejects ${label}`)
      assert.equal((await api.settings('publish', request.publish)).statusCode, 400, `publish rejects ${label}`)
      assert.deepEqual(await snapshotDurable(), before, `${label} advances no durable state`)
    }

    const valid = [
      '"checkoutStatusPolling":{"initialMs":1000.0,"maxDelayMs":1e+00003,"maxDurationMs":1000.00}',
      String.raw`"checkoutStatus\u0050olling":{"initial\u004ds":100000e-2,"maxDelayMs":30e3,"maxDurationMs":130000}`,
      String.raw`"checkoutStatusPolling":{"initialMs":999.999999999999999999,"initial\u004ds":3e4,"maxDelayMs":30000.000,"maxDurationMs":300000}`,
      String.raw`"checkoutStatusPolling":{"initialMs":1000.5},"checkoutStatus\u0050olling":{"initialMs":2000,"maxDelayMs":30000,"maxDurationMs":130000}`,
    ]
    for (const pollingJson of valid) {
      const request = await command(pollingJson)
      const before = await snapshotDurable()
      const bom = pollingJson === valid[1] ? '\uFEFF' : ''
      if (pollingJson === valid[0]) {
        assert.equal((await api.settings('validate', request.proposal.slice(0, -1))).statusCode, 400, 'malformed JSON rejects')
        const padded = request.publish + ' '.repeat(64 * 1024)
        assert.equal((await api.settings('publish', padded)).statusCode, 400, 'the body limit rejects otherwise valid settings')
        assert.deepEqual(await snapshotDurable(), before, 'malformed and oversized requests leave the approval unused')
      }
      assert.equal((await api.settings('validate', bom + request.proposal)).statusCode, 200, `draft accepts ${pollingJson}`)
      assert.deepEqual(await snapshotDurable(), before, 'draft validation performs no durable write')
      const published = await api.settings('publish', bom + request.publish)
      assert.equal(published.statusCode, 200, `publish accepts ${pollingJson}: ${published.body}`)
      assert.equal((await activePublication()).id, published.json().targetId)
      assert.deepEqual((await activeCommerce()).checkoutStatusPolling, request.rounded)
      if (pollingJson === valid[0]) {
        const durable = await snapshotDurable()
        const inexactReplay = request.publish.replace('"initialMs":1000.0', '"initialMs":999.999999999999999999')
        assert.notEqual(inexactReplay, request.publish)
        assert.equal((await api.settings('publish', inexactReplay)).statusCode, 400,
          'an inexact request cannot replay the exact command receipt')
        assert.deepEqual(await snapshotDurable(), durable)
      }
      const http = await api.read()
      assert.equal(http.statusCode, 200)
      assert.ok(http.view.success && http.view.data.status === 'selected')
      assert.deepEqual(http.view.data.polling, request.rounded, 'the restricted status path reads the published numbers')
    }

    const current = await activePublication()
    const proposal = {
      schemaVersion: 1, reason: 'Publish an unrelated presentation change',
      expectedActivePublication: { kind: 'published', publication: { id: current.id, version: current.version } },
      changes: [{ section: 'presentation', values: {
        ...verificationRuntimeFixture('test').policies.presentation!.brand, '--rs-brand-highlight': '#FFDE93',
      } }],
    }
    const retainedPolling = (await activeCommerce()).checkoutStatusPolling
    assert.equal((await api.settings('validate', JSON.stringify(proposal))).statusCode, 200)
    const unrelated = await api.settings('publish', JSON.stringify({ requestId: randomUUID(), proposal }))
    assert.equal(unrelated.statusCode, 200, unrelated.body)
    assert.deepEqual((await activeCommerce()).checkoutStatusPolling, retainedPolling)
  })

  await t.test('a completed polling publication projects through the reader and replays stay receipts', async () => {
    await publishPolling({ initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 180000 }, 'final')
    const view = await readStatus()
    assert.equal(view.status, 'selected')
    if (view.status !== 'selected') return
    assert.deepEqual(view.polling, { initialMs: 1000, maxDelayMs: 30000, maxDurationMs: 180000 })
  })
})

void fixtureBindings
