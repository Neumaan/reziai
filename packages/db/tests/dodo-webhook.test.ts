import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { verifyDodoWebhook } from '../src/dodo-webhook.ts'
import { normalizeDodoCumulativeRefund, normalizeDodoDispute, normalizeDodoWebhook } from '../src/dodo-vocabulary.ts'

const key = Buffer.from('local fixture signing key, never a provider credential')
const now = Date.parse('2026-12-01T00:00:00Z')
const version = '2026-12-01T00:00:00.000001Z'
const candidate = {
  merchantAccountId: '10000000-1111-4111-8111-111111111111',
  businessRef: 'biz_fixture', bindingGeneration: '1', keyGeneration: '1',
  current: { ref: 'fixture.current', secret: `whsec_${key.toString('base64')}` },
}
const defaultData = {
  payload_type: 'Payment', payment_id: 'txn_1', status: 'succeeded', currency: 'CAD',
  checkout_session_id: 'session_1', total_amount: 1000, tax: 0,
  created_at: '2026-12-01T00:00:00Z', updated_at: version,
}
const capture = {
  transactionRef: 'txn_1', businessRef: 'biz_fixture', checkoutRef: 'session_1',
  comparableVersion: version, chargeTaxSemantics: 'qualified' as const,
}
function body(type = 'payment.succeeded', data: object = defaultData) {
  return Buffer.from(JSON.stringify({ type, timestamp: version, business_id: 'biz_fixture', data }))
}
function headers(raw: Uint8Array, secret = key, timestamp = String(now / 1000)): [string, string][] {
  const mac = createHmac('sha256', secret).update(`evt_1.${timestamp}.`).update(raw).digest('base64')
  return [['webhook-id', 'evt_1'], ['webhook-timestamp', timestamp], ['webhook-signature', `v1,${mac}`]]
}
function delivery(type?: string, data?: object) {
  const raw = body(type, data)
  const result = verifyDodoWebhook(headers(raw), raw, [candidate], now)
  assert.equal(result.status, 'verified')
  return result.delivery
}

test('Standard Webhooks known answer, exact bytes, bounded headers, candidates and actual slot cutoff', () => {
  const raw = body()
  const fixed = headers(raw)
  assert.equal(fixed[2][1], 'v1,yZEUAx8rEhhn1RufsgZ92KyTpRvH5jtG2cO2GtEzhe4=')
  assert.equal(verifyDodoWebhook(fixed, raw, [candidate], now).status, 'verified')
  assert.equal(verifyDodoWebhook(fixed, Buffer.concat([raw, Buffer.from(' ')]), [candidate], now).status, 'invalid_request')
  assert.equal(verifyDodoWebhook([...fixed, ['Webhook-Id','evt_1']], raw, [candidate], now).status, 'invalid_request')
  assert.equal(verifyDodoWebhook(fixed, raw, [candidate], now + 300_001).status, 'invalid_request')
  assert.equal(verifyDodoWebhook(fixed, raw, [candidate], now + 300_000).status, 'verified')
  assert.equal(verifyDodoWebhook(fixed, raw,
    [{ ...candidate }, { ...candidate, merchantAccountId: 'foreign' }], now).status, 'provider_unavailable')
  assert.equal(verifyDodoWebhook(fixed, raw, Array.from({ length: 9 }, () => candidate), now).status, 'provider_unavailable')
  const rotated = { ...candidate, current: { ref: 'fixture.new', secret: `whsec_${Buffer.from('other fixture').toString('base64')}` },
    previous: { ...candidate.current, validUntil: '2026-12-01T00:00:00.000001Z' } }
  assert.equal(verifyDodoWebhook(fixed, raw, [rotated], now).status, 'verified')
  assert.equal(verifyDodoWebhook(fixed, raw, [rotated], now + 1).status, 'invalid_request')
})

test('signed business binding and strict JSON reject duplicate decoded keys and preserve bigint and microseconds', () => {
  const exact = body().toString().replace('"total_amount":1000', '"total_amount":9223372036854775807')
  const raw = Buffer.from(exact)
  const result = verifyDodoWebhook(headers(raw), raw, [candidate], now)
  assert.equal(result.status, 'verified')
  const mapped = normalizeDodoWebhook(result.delivery, capture)
  assert.equal(mapped.status, 'mapped')
  assert.equal(mapped.facts.disposition, 'ready')
  assert.equal(mapped.facts.event_fields.total_minor, '9223372036854775807')
  assert.equal(mapped.facts.verified_version, version)
  const duplicate = Buffer.from(exact.replace('"total_amount":', '"total_amo\\u0075nt":1,"total_amount":'))
  assert.equal(verifyDodoWebhook(headers(duplicate), duplicate, [candidate], now).status, 'invalid_request')
  const foreign = body('payment.succeeded', { ...defaultData, business_id: 'foreign' })
  assert.equal(verifyDodoWebhook(headers(foreign), foreign, [candidate], now).status, 'access_denied')
})

test('unsupported tax, individual refunds and unqualified dispute outcomes never map to ledger commands', () => {
  for (const [tax, expected] of [[null,'missing'], ['unresolved','ambiguous'], [1001,'inconsistent']] as const) {
    const result = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, tax }), capture)
    assert.equal(result.status, 'mapped')
    assert.equal(result.facts.disposition, 'observed')
    assert.deepEqual(result.facts.observed_facts, { tax_evidence: expected, total_minor: '1000', currency: 'CAD' })
  }
  // P1-4 wire-type discipline: a quoted decimal tax is a normalized string, not a
  // numeric JSON token, so neither "0" nor "123" may reach the ready zero-tax or
  // positive-tax capture command. Both stay ambiguous unsupported_tax observations.
  for (const quoted of ['0', '123', '000']) {
    const stringTax = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, tax: quoted }), capture)
    assert.equal(stringTax.status, 'mapped')
    assert.equal(stringTax.facts.disposition, 'observed', 'a quoted tax stays a non-authoritative observation')
    assert.equal(stringTax.facts.reason, 'unsupported_tax', 'a quoted tax stays unsupported')
    assert.equal(stringTax.facts.observed_facts.tax_evidence, 'ambiguous', 'a quoted tax wire value is ambiguous')
  }
  const numericZero = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, tax: 0 }), capture)
  assert.equal(numericZero.status, 'mapped')
  assert.equal(numericZero.facts.disposition, 'ready')
  assert.equal(numericZero.facts.event_fields.tax_treatment, 'zero_tax')
  assert.equal(numericZero.facts.event_fields.tax_minor, '0')
  const positiveTax = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, tax: 123 }), capture)
  assert.equal(positiveTax.status, 'mapped')
  assert.equal(positiveTax.facts.disposition, 'ready')
  assert.equal(positiveTax.facts.event_fields.tax_treatment, 'unqualified')
  assert.equal(positiveTax.facts.event_fields.subtotal_minor, '877')
  const refund = normalizeDodoWebhook(delivery('refund.succeeded', {
    payload_type: 'Refund', payment_id: 'txn_1', refund_id: 'refund_1', status: 'succeeded',
    amount: 1000, is_partial: false, currency: 'CAD', created_at: version,
  }))
  assert.equal(refund.status, 'mapped')
  assert.equal(refund.facts.disposition, 'observed')
  assert.equal(refund.facts.reason, 'refund_total_unverified')
  assert.deepEqual(normalizeDodoWebhook(delivery('payment.failed')), { status: 'ignored' })
  for (const state of ['opened', 'won', 'lost', 'accepted', 'expired', 'challenged', 'cancelled']) {
    const dispute = normalizeDodoWebhook(delivery(`dispute.${state}`, {
      payload_type: 'Dispute', payment_id: 'txn_1', dispute_id: 'case_1', dispute_status: `dispute_${state}`,
      dispute_stage: 'dispute', currency: 'CAD', amount: '1000', created_at: version, respond_by: version,
    }))
    assert.equal(dispute.status, 'mapped')
    assert.equal(dispute.facts.disposition, 'observed')
  }
  const verifiedRefund = {
    transactionRef: 'txn_1', caseRef: 'refund_1', verifiedVersion: version,
    originalCurrency: 'CAD', cumulativeCurrency: 'CAD', cumulativeMinor: '999', originalTotalMinor: '1000',
  }
  assert.equal(normalizeDodoCumulativeRefund(verifiedRefund)?.disposition, 'ready')
  assert.equal(normalizeDodoCumulativeRefund({ ...verifiedRefund, cumulativeCurrency: 'USD' }), undefined)
  assert.equal(normalizeDodoCumulativeRefund({ ...verifiedRefund, cumulativeMinor: '1001' }), undefined)
  const verifiedDispute = {
    transactionRef: 'txn_1', caseRef: 'case_1', verifiedVersion: version, outcome: 'lost' as const,
    stage: 'dispute', originalCurrency: 'CAD', disputedCurrency: 'CAD', disputedMinor: '1000', originalTotalMinor: '1000',
  }
  assert.equal(normalizeDodoDispute(verifiedDispute)?.disposition, 'ready')
  assert.equal(normalizeDodoDispute({ ...verifiedDispute, disputedMinor: '999' })?.disposition, 'observed')
  assert.equal(normalizeDodoDispute({ ...verifiedDispute, disputedCurrency: 'USD' })?.disposition, 'observed')
})

test('charge totals require a genuine numeric JSON wire token before any capture command', () => {
  // Numeric wire tokens still map to the ready capture command with normalized
  // decimal-string fields downstream, including the lossless bigint boundary.
  const mapped = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, total_amount: 1000 }), capture)
  assert.equal(mapped.status, 'mapped')
  assert.equal(mapped.facts.disposition, 'ready')
  assert.equal(mapped.facts.event_fields.total_minor, '1000')
  assert.equal(mapped.facts.event_fields.tax_minor, '0')
  assert.equal(mapped.facts.event_fields.tax_treatment, 'zero_tax')
  const exact = Buffer.from(body().toString().replace('"total_amount":1000', '"total_amount":9223372036854775807'))
  const boundary = verifyDodoWebhook(headers(exact), exact, [candidate], now)
  assert.equal(boundary.status, 'verified')
  const boundaryMapped = normalizeDodoWebhook(boundary.delivery, capture)
  assert.equal(boundaryMapped.status, 'mapped')
  assert.equal(boundaryMapped.facts.disposition, 'ready')
  assert.equal(boundaryMapped.facts.event_fields.total_minor, '9223372036854775807')
  // P1-4 second remediation: a quoted charge total with a numeric zero tax is
  // ambiguous wire evidence, exactly like a quoted tax, and never becomes an
  // actionable capture command.
  for (const quoted of ['1000', '0', '000', '9223372036854775807', '1000.5', '1e3', '']) {
    const stringTotal = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, total_amount: quoted }),
      capture)
    assert.deepEqual(stringTotal, { status: 'invalid_request' },
      'a quoted total_amount wire value is never an actionable charge amount')
  }
  // Missing, null, fractional, negative and overflowing totals stay invalid.
  for (const invalid of [undefined, null, 1000.5, -5, 9223372036854775808]) {
    const malformed = normalizeDodoWebhook(delivery('payment.succeeded', { ...defaultData, total_amount: invalid }),
      capture)
    assert.deepEqual(malformed, { status: 'invalid_request' },
      'a missing or malformed total_amount wire value is never an actionable charge amount')
  }
})
