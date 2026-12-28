import assert from 'node:assert/strict'
import { test } from 'node:test'
import { billingMinorUnits } from '../src/billing.ts'

test('billing money accepts exactly the nonnegative PostgreSQL bigint range', () => {
  assert.equal(billingMinorUnits.parse('0'), '0')
  assert.equal(billingMinorUnits.parse('9223372036854775807'), '9223372036854775807')
  assert.equal(billingMinorUnits.safeParse('9223372036854775808').success, false, 'billing money rejects bigint overflow')
  for (const malformed of ['-1', '01', '1.0', '1e2', 'NaN', '']) {
    assert.equal(billingMinorUnits.safeParse(malformed).success, false, malformed)
  }
})
