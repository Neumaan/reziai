import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import type { connectDatabase } from '../src/client.ts'

type Database = ReturnType<typeof connectDatabase>['db']

// Install only in a disposable test-owned database. The deployed readers always deny.
export async function installCommerceSettlementFixture(db: Database, accounts: readonly { id: string }[]) {
  // The disposable fixture harness: a private schema owned by the fixture owner, with reader
  // bodies replaced so settlement and live-control authority comes from verified records.
  await db.execute(sql`
    create schema commerce_fixture;
    revoke all on schema commerce_fixture from public;
    create table commerce_fixture.settlement_witnesses (
      environment public.governance_environment not null,
      payment_id uuid not null primary key,
      account_id uuid not null,
      checkout_id uuid not null,
      merchant_account_id uuid not null,
      route_version_id uuid not null,
      catalog_price_id uuid not null,
      provider_transaction_ref text not null,
      amount_minor bigint not null,
      currency char(3) not null,
      event_ref text not null unique,
      evidence_digest bytea not null,
      verified_at timestamptz not null,
      valid_until timestamptz not null,
      revoked_at timestamptz
    );
    create table commerce_fixture.activation_controls (
      environment public.governance_environment not null,
      account_id uuid not null,
      key text not null,
      state text not null,
      valid_until timestamptz not null,
      updated_at timestamptz not null default now(),
      primary key (environment, account_id, key)
    );
    create table commerce_fixture.environment_controls (
      environment public.governance_environment not null,
      key text not null,
      state text not null,
      valid_until timestamptz not null,
      primary key (environment, key)
    );
    insert into commerce_fixture.environment_controls
      values ('test', 'pass_activation', 'running', clock_timestamp() + interval '1 hour');
  `)
  await db.execute(sql`
    insert into commerce_fixture.activation_controls (environment, account_id, key, state, valid_until)
    values ${sql.join(
      accounts.flatMap((account) => [
        sql`('test', ${account.id}, 'account_security', 'clear', now() + interval '1 hour')`,
        sql`('test', ${account.id}, 'account_privacy', 'clear', now() + interval '1 hour')`,
      ]),
      sql`, `,
    )}
  `)
  await db.execute(sql`
    create or replace function commerce_access.activation_settlement(
      bound_environment public.governance_environment, payment_id uuid
    ) returns table (event_ref text, evidence_digest bytea, verified_at timestamptz)
    language plpgsql security definer set search_path = pg_catalog, pg_temp as $fixture$
    declare
      witness record;
      payment record;
    begin
      if bound_environment is distinct from 'test'::public.governance_environment or payment_id is null then
        return;
      end if;
      -- The witness binds to the exact locked checkout and the zero-tax frozen quote: the
      -- stored checkout id, account, originating merchant, route, catalog price, provider
      -- reference, currency and amount must match the payment's pre-tax subtotal AND the
      -- checkout's frozen quote before any settlement authority is returned.
      select ew.event_ref, ew.evidence_digest, ew.verified_at, ew.valid_until, ew.account_id,
        ew.checkout_id, ew.merchant_account_id, ew.route_version_id, ew.catalog_price_id,
        ew.provider_transaction_ref, ew.amount_minor, ew.currency
        into witness
      from commerce_fixture.settlement_witnesses ew
      where ew.environment = bound_environment and ew.payment_id = activation_settlement.payment_id
        and ew.revoked_at is null
      for share;
      if not found then return; end if;
      select p.account_id, p.checkout_id, p.merchant_account_id, p.currency, p.subtotal_minor, p.tax_minor, p.total_minor,
        p.provider_transaction_ref, c.catalog_price_id, c.route_version_id,
        c.quoted_amount_minor, c.quoted_currency
        into payment
      from public.payments p
      join public.checkouts c on c.id = p.checkout_id and c.account_id = p.account_id
        and c.merchant_account_id = p.merchant_account_id
      where p.id = activation_settlement.payment_id
      for share of p, c;
      if not found
        or payment.account_id is distinct from witness.account_id
        or payment.checkout_id is distinct from witness.checkout_id
        or payment.merchant_account_id is distinct from witness.merchant_account_id
        or payment.currency is distinct from witness.currency
        or witness.verified_at > clock_timestamp() or witness.valid_until <= clock_timestamp()
        or payment.tax_minor is distinct from 0::bigint
        or payment.total_minor is distinct from witness.amount_minor
        or payment.total_minor is distinct from payment.quoted_amount_minor
        or payment.subtotal_minor is distinct from payment.quoted_amount_minor
        or payment.currency is distinct from payment.quoted_currency
        or payment.provider_transaction_ref is distinct from witness.provider_transaction_ref
        or payment.catalog_price_id is distinct from witness.catalog_price_id
        or payment.route_version_id is distinct from witness.route_version_id then
        return;
      end if;
      return query select witness.event_ref, witness.evidence_digest, witness.verified_at;
    end
    $fixture$
  `)
  await db.execute(sql`
    create or replace function commerce_access.activation_controls_allow(
      bound_environment public.governance_environment, account_id uuid
    ) returns table (allowed boolean)
    language plpgsql security definer set search_path = pg_catalog, pg_temp as $fixture$
    declare
      pause record;
      valid_account_controls integer;
    begin
      if bound_environment <> 'test' or bound_environment is null or account_id is null then
        return query select false::boolean;
        return;
      end if;
      -- One locked pause record per environment. Writers update only this row.
      select ec.state, ec.valid_until into pause from commerce_fixture.environment_controls ec
        where ec.environment = bound_environment and ec.key = 'pass_activation' for share;
      if not found then
        return query select false::boolean;
        return;
      end if;
      select count(*)::integer into valid_account_controls from (
        select ec.key, ec.state, ec.valid_until from commerce_fixture.activation_controls ec
          where ec.environment = bound_environment and ec.account_id = activation_controls_allow.account_id
            and ec.key in ('account_security', 'account_privacy')
          order by ec.key for share
      ) locked where locked.state = 'clear' and locked.valid_until > clock_timestamp();
      return query select pause.state = 'running' and pause.valid_until > clock_timestamp() and valid_account_controls = 2;
    end
    $fixture$
  `)
}

export async function commitCommerceWitnessPayment(db: Database, merchantId: string, checkoutId: string, account: { id: string }, amountMinor: number, txnRef: string,
  validForMs = 3_600_000, values = { taxMinor: 0, totalMinor: amountMinor }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select id from public.accounts where id = ${account.id} for update`)
    // The seedLegacyPayment discipline (checkpoint 12.3.2): the full-chain
    // payment guards drop inside this owner transaction and are restored
    // exactly as shipped; the witness authority is the fixture's replaced
    // activation_settlement reader, not the billing evidence fence. Partial
    // migration states carry neither guard, so each is dropped only when
    // present and restored only when dropped.
    const { rows: guards } = await tx.execute<{ status_state: boolean; state_guard: boolean; evidence: boolean }>(sql`
      select exists (select from pg_constraint where conrelid = 'public.payments'::regclass
          and conname = 'payments_status_state') as status_state,
        exists (select from pg_trigger where tgrelid = 'public.payments'::regclass
          and tgname = 'billing_payment_state_guard') as state_guard,
        exists (select from pg_trigger where tgrelid = 'public.payments'::regclass
          and tgname = 'billing_payment_evidence') as evidence`)
    const guard = guards[0]
    if (guard.status_state) await tx.execute(sql`alter table public.payments drop constraint payments_status_state`)
    if (guard.state_guard) await tx.execute(sql`alter table public.payments disable trigger billing_payment_state_guard`)
    if (guard.evidence) await tx.execute(sql`alter table public.payments disable trigger billing_payment_evidence`)
    try {
      const { rows: paymentRows } = await tx.execute<{ id: string }>(sql`
        insert into public.payments (checkout_id, account_id, merchant_account_id, provider_transaction_ref, currency,
          subtotal_minor, tax_minor, total_minor, refund_minor, status, provider_updated_at, settled_at)
        values (${checkoutId}, ${account.id}, ${merchantId}, ${txnRef}, 'CAD',
          ${amountMinor}, ${values.taxMinor}, ${values.totalMinor}, 0, 'fixture-verified', now(), now())
        returning id
      `)
      const paymentId = paymentRows[0].id
      await recordCommerceSettlementWitness(tx, paymentId, txnRef, validForMs)
      return paymentId
    } finally {
      if (guard.state_guard) await tx.execute(sql`alter table public.payments enable trigger billing_payment_state_guard`)
      if (guard.evidence) await tx.execute(sql`alter table public.payments enable trigger billing_payment_evidence`)
      if (guard.status_state) await tx.execute(sql`alter table public.payments add constraint payments_status_state
        check (status in ('settled','requires_resolution','disputed','refunded')) not valid`)
    }
  })
}

export async function recordCommerceSettlementWitness(
  db: Pick<Database, 'execute'>, paymentId: string, txnRef: string, validForMs = 3_600_000,
) {
  const digest = createHash('sha256').update(`${txnRef}:${paymentId}`).digest('hex')
  await db.execute(sql`
    insert into commerce_fixture.settlement_witnesses (
      environment, payment_id, account_id, checkout_id, merchant_account_id, route_version_id,
      catalog_price_id, provider_transaction_ref, amount_minor, currency, event_ref, evidence_digest,
      verified_at, valid_until)
    select 'test', p.id, p.account_id, c.id, p.merchant_account_id, c.route_version_id,
      c.catalog_price_id, p.provider_transaction_ref, p.subtotal_minor, p.currency, ${`event-${txnRef}`},
      decode(${digest}, 'hex'), clock_timestamp(),
      clock_timestamp() + (${validForMs} / 1000.0) * interval '1 second'
    from public.payments p join public.checkouts c on c.id = p.checkout_id
    where p.id = ${paymentId} and p.provider_transaction_ref = ${txnRef}
    returning payment_id
  `).then(({ rowCount }) => {
    if (rowCount !== 1) throw new Error('Expected exactly one fixture settlement witness')
  })
}
