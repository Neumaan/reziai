import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { sql } from 'drizzle-orm'
import { commercePolicySchema, commerceTransitionDigest } from '@resume-studio/config/commerce-route'
import { providerOperationCeilings } from '@resume-studio/config/provider-operations'
import { installBillingWorld, type BillingWorld } from './commerce-billing-fixture.ts'
import { createVerifierCommands, readVerifierScope, verifierSigningCandidates, type VerifierScope } from '../src/dodo-verifier.ts'
import { readVerifierCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { checkDodoVerifierReadiness } from '../src/dodo-verifier-readiness.ts'

const settingsFor = (url: string) => ({ connectionUrl: url, timeoutMs: 5_000 }) as const

async function installVerifierWorld(t: Parameters<typeof installBillingWorld>[0], prefix: string) {
  const world = await installBillingWorld(t, prefix, { providerPolicy: true })
  await world.store.checkReadiness()
  await world.admin.db.execute(sql`
    insert into commerce_access.provider_webhook_keysets (environment,merchant_account_id,generation,current_slot_ref)
    values ('test',${world.merchantId},1,'fixture.current')
  `)
  const url = await world.verifierUrl()
  return { world, url, scope: { merchantId: world.merchantId, publicationId: '' } }
}

async function readScope(url: string, deployment: { environment: 'test' | 'development'; deploymentId: string }) {
  const commands = createVerifierCommands(settingsFor(url))
  try {
    return await commands.run({ deadlineMs: Date.now() + 8_000 }, async db => {
      await checkDodoVerifierReadiness(db, deployment)
      return readVerifierScope(db)
    })
  } finally {
    await commands.close()
  }
}

test('the verifier consumes the typed provider policy from the authoritative publication and fails closed', async (t) => {
  const { world, url } = await installVerifierWorld(t, 'dodpol')
  const deployment = { environment: 'test' as const, deploymentId: world.deploymentId }

  // Fresh consumption: the short-lived restricted connection reads the
  // provisioned scope and the same typed policy projection publication sees.
  const first = await readScope(url, deployment)
  assert.equal(first.candidates.length, 1)
  assert.equal(first.candidates[0].merchantAccountId, world.merchantId)
  assert.equal(first.candidates[0].currentSlotRef, 'fixture.current')
  assert.deepEqual(first.providerOperations, providerOperationCeilings)
  assert.match(first.publicationId, /^[0-9a-f-]{36}$/)
  const originalPublicationId = first.publicationId

  // Credential resolution: the signing candidates bind the provisioned refs to
  // the verifier-only map, and unresolved refs deny the candidate.
  const credentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      'key.1': { provider: 'dodo', merchantAccountId: world.merchantId, bindingGeneration: '1',
        webhookRef: 'hook.1', read: `dodo_test_${'a'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout',
        slots: { 'fixture.current': `whsec_${'a'.repeat(40)}`, 'fixture.new': 'whsec_' + Buffer.alloc(32, 42).toString('base64') } },
    }),
  })
  assert.deepEqual(verifierSigningCandidates(first, credentials), [{
    merchantAccountId: world.merchantId, businessRef: world.businessRef,
    bindingGeneration: '1', keyGeneration: '1',
    current: { ref: 'fixture.current', secret: `whsec_${'a'.repeat(40)}` },
  }], 'a candidate without a previous slot resolves no previous signing candidate')
  const missingCredentials = readVerifierCommerceCredentials({
    APP_ENVIRONMENT: 'test',
    COMMERCE_VERIFIER_CREDENTIALS_JSON: JSON.stringify({
      'other.1': { provider: 'dodo', merchantAccountId: world.merchantId, bindingGeneration: '1',
        webhookRef: 'hook.1', read: `dodo_test_${'a'.repeat(40)}`, checkout: 'dodo_test_fixture.checkout',
        slots: { 'fixture.current': `whsec_${'a'.repeat(40)}`, 'fixture.new': 'whsec_' + Buffer.alloc(32, 42).toString('base64') } },
    }),
  })
  assert.throws(() => verifierSigningCandidates(first, missingCredentials), /Incomplete verifier credentials/,
    'a candidate whose API ref is not in the verifier map resolves no signing material')

  // Policy replacement: a stricter published projection is what the next
  // snapshot serves — no deployment, restart or cached last-good snapshot.
  const stricter = { ...providerOperationCeilings, ingressSourcePerMinute: 30, providerConcurrent: 1 }
  const beforeReplacement = await world.currentPublication()
  // A providerOperations-only change keeps the offers content (and therefore the
  // catalog) identical, so the rollback below stays within one catalog lineage.
  await world.publishCommercePrice(Number(world.price.amount_minor), stricter)
  const second = await readScope(url, deployment)
  assert.deepEqual(second.providerOperations, stricter)
  assert.notEqual(second.publicationId, originalPublicationId, 'the replacement is a new publication')
  const third = await readScope(url, deployment)
  assert.equal(third.publicationId, second.publicationId)

  // Rollback: the active pointer moves back and the snapshot follows.
  await world.rollbackPublication(beforeReplacement)
  const rolledBack = await readScope(url, deployment)
  assert.notEqual(rolledBack.publicationId, second.publicationId)
  assert.deepEqual(rolledBack.providerOperations, providerOperationCeilings,
    'the rolled-back projection serves the prior policy again')

  // Malformed policy projection: a corrupted settings row fails closed with a
  // typed unavailable error and no candidate set is served at all.
  await world.admin.db.execute(sql`
    update public.settings_versions s set settings = jsonb_set(settings, '{commerce,providerOperations}',
      '"malformed"'::jsonb)
    where s.environment = 'test' and s.id = (
      select p.settings_id from public.config_publications p
      join public.active_config_publications a on a.environment = p.environment and a.publication_id = p.id
      where p.environment = 'test')
  `)
  await assert.rejects(readScope(url, deployment), /Provider verifier scope( or policy)? unavailable/,
    'a malformed provider policy fails the whole candidate set closed')
  // Restore valid policy before exercising an independently missing projection.
  await world.admin.db.execute(sql`update public.settings_versions set settings =
    jsonb_set(settings, '{commerce,providerOperations}', ${JSON.stringify(providerOperationCeilings)}::jsonb)
    where settings->'commerce'->'providerOperations' = '"malformed"'::jsonb`)
  await readScope(url, deployment)
  await world.admin.db.execute(sql`
    update public.settings_versions s set settings = settings #- '{commerce,providerOperations}'
    where s.environment = 'test' and s.settings ? 'commerce'
      and s.id = (
        select p.settings_id from public.config_publications p
        join public.active_config_publications a on a.environment = p.environment and a.publication_id = p.id
        where p.environment = 'test')
  `)
  await assert.rejects(readScope(url, deployment), /Provider verifier scope( or policy)? unavailable/,
    'a missing provider policy fails the whole candidate set closed')

  // Deployment mismatch: a verifier login bound to another deployment reads no
  // candidates at all, so no policy or scope is served.
  const foreignDeployment = `srv-${world.suffix}`
  const foreignUrl = await world.verifierUrl('test', foreignDeployment)
  await assert.rejects(readScope(foreignUrl, { environment: 'test', deploymentId: foreignDeployment }),
    /Provider verifier scope( or policy)? unavailable/, 'an unprovisioned deployment serves no scope')
  const otherEnvironmentUrl = await world.verifierUrl('development')
  await assert.rejects(readScope(otherEnvironmentUrl, { environment: 'development', deploymentId: world.deploymentId }),
    /Provider verifier scope( or policy)? unavailable/, 'a login outside the bound environment serves no scope')

  // Ordinary runtime stays credential-free: the store already proved
  // readiness without any verifier, and no Dodo material exists in its config.
  await world.store.checkReadiness()
  void (null as unknown as VerifierScope)
})

test('verifier SQL obeys the earlier database budget', async t => {
  const { url } = await installVerifierWorld(t, 'dodsq')
  const commands = createVerifierCommands({ connectionUrl: url, timeoutMs: 250 })
  t.after(commands.close)
  await assert.rejects(commands.run({ deadlineMs: Date.now() + 2_000 },
    db => db.execute(sql`select pg_sleep(0.8)`)), /statement timeout|Failed query|expired|aborted/i,
    'database command is bounded after acquisition')
  assert.ok(await commands.run({ deadlineMs: Date.now() + 1_000 }, readVerifierScope))
})

test('a blocked restricted command times out and its single backend is reusable after confirmed close', async t => {
  const { world, url } = await installVerifierWorld(t, 'dodlock')
  const commands = createVerifierCommands({ connectionUrl: url, timeoutMs: 600 })
  t.after(commands.close)
  await world.admin.db.transaction(async tx => {
    await tx.execute(sql`lock table commerce_access.provider_webhook_keysets in access exclusive mode`)
    await assert.rejects(commands.run({ deadlineMs: Date.now() + 2_000 }, readVerifierScope))
  })
  assert.ok((await commands.run({ deadlineMs: Date.now() + 2_000 }, readVerifierScope)).candidates.length)
})
