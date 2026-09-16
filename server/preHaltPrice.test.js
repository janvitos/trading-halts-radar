import test from 'node:test';
import assert from 'node:assert/strict';
import { buildYahooChartUrl, selectPreHaltPrice, toYahooSymbol } from './preHaltPrice.js';

const payload = {
  chart: {
    result: [{
      meta: { currency: 'USD' },
      timestamp: [1_700_000_000, 1_700_000_060, 1_700_000_120, 1_700_000_180],
      indicators: { quote: [{ close: [10.1, null, 10.3, 99.9] }] }
    }]
  }
};

test('converts normalized class-share symbols for Yahoo', () => {
  assert.equal(toYahooSymbol('brk.b'), 'BRK-B');
  assert.match(buildYahooChartUrl('brk.b', ['2023-11-14T22:15:30.000Z']), /chart\/BRK-B\?/);
});

test('selects the final non-null close at or before the halt', () => {
  assert.deepEqual(selectPreHaltPrice(payload, '2023-11-14T22:15:30.000Z'), {
    value: 10.3,
    currency: 'USD',
    asOf: '2023-11-14T22:15:20.000Z'
  });
});

test('does not select a bar after the halt', () => {
  const result = selectPreHaltPrice(payload, '2023-11-14T22:14:30.000Z');
  assert.equal(result?.value, 10.1);
});

test('returns no result for invalid timestamps, null bars, or malformed payloads', () => {
  assert.equal(selectPreHaltPrice(payload, 'not-a-date'), null);
  assert.equal(selectPreHaltPrice({ chart: { result: [] } }, '2023-11-14T22:15:30.000Z'), null);
  assert.equal(selectPreHaltPrice({
    chart: { result: [{ timestamp: [1_700_000_000], indicators: { quote: [{ close: [null] }] } }] }
  }, '2023-11-14T22:15:30.000Z'), null);
});
