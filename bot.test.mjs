// Offline unit tests: node --test bot.test.mjs
// No network, no API key: position parsing and sizing math only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bsPremium, countTaggedFills, floorToStep, nyseSessionOpen, parsePositions, premiumExposure, qtyText, reconcileLegs } from './bot.mjs';

test('parsePositions reads the items array and drops flat rows', () => {
  const doc = {
    as_of: '2026-12-28T14:40:00Z',
    items: [
      { symbol: 'SPY270219C00775000', asset_class: 'option', qty: '1', avg_cost: '6.40', cost_basis: '640', mark_price: '7.10', market_value: '710' },
      { symbol: 'BTC_USDC-29JAN27-50000-C', asset_class: 'option', qty: '0.13', avg_cost: '3020', cost_basis: '392.60' },
      { symbol: 'BTC-USD', asset_class: 'crypto', qty: '0' },
    ],
  };
  const positions = parsePositions(doc);
  assert.equal(positions.length, 2);
  assert.equal(positions[0].qty, 1);
  assert.equal(positions[1].markPrice, null);
  assert.deepEqual(parsePositions({}), []);
  assert.deepEqual(parsePositions(null), []);
});

test('premiumExposure sums long option value, market value before cost', () => {
  const positions = parsePositions({
    items: [
      { symbol: 'SPY270219C00775000', asset_class: 'option', qty: '1', cost_basis: '640', market_value: '710' },
      { symbol: 'BTC_USDC-29JAN27-50000-C', asset_class: 'option', qty: '0.13', cost_basis: '392.60' },
      { symbol: 'ETH_USDC-29JAN27-1600-P', asset_class: 'option', qty: '-0.5', market_value: '-60' },
      { symbol: 'SPY', asset_class: 'equity', qty: '10', market_value: '7400' },
    ],
  });
  assert.ok(Math.abs(premiumExposure(positions) - 1102.6) < 1e-9);
});

test('floorToStep respects venue increments', () => {
  assert.equal(floorToStep(0.137, 0.01), 0.13); // BTC Deribit
  assert.equal(floorToStep(3.87, 0.1), 3.8); // ETH Deribit
  assert.equal(floorToStep(1.9, 1), 1); // US whole contracts
  assert.equal(qtyText(0.13, 0.01), '0.13');
  assert.equal(qtyText(1, 1), '1');
});

test('bsPremium is sane: ATM call, put-call parity direction, OTM cheaper', () => {
  const atm = bsPremium(740, 740, 52 / 365, 0.15, 'call');
  assert.ok(atm > 12 && atm < 20, `atm=${atm}`);
  const otm = bsPremium(740, 775, 52 / 365, 0.15, 'call');
  assert.ok(otm > 3 && otm < atm, `otm=${otm}`);
  const put = bsPremium(740, 710, 52 / 365, 0.15, 'put');
  assert.ok(put > 2 && put < 10, `put=${put}`);
  assert.equal(bsPremium(0, 740, 0.1, 0.15, 'call'), null);
});

test('nyseSessionOpen: session, weekend, holiday, pre-open', () => {
  assert.equal(nyseSessionOpen(new Date('2026-12-28T15:00:00Z')), true); // Mon 10:00 ET
  assert.equal(nyseSessionOpen(new Date('2026-12-27T15:00:00Z')), false); // Sunday
  assert.equal(nyseSessionOpen(new Date('2027-01-01T15:00:00Z')), false); // New Year holiday
  assert.equal(nyseSessionOpen(new Date('2026-12-28T14:00:00Z')), false); // 09:00 ET pre-open
  assert.equal(nyseSessionOpen(new Date('2027-01-04T20:45:00Z')), true); // last session, 15:45 ET
});

test('countTaggedFills counts async server fills with our tag only', () => {
  const orders = { items: [
    { client_order_id: 'mf1.0d46708f.1', asset_class: 'option', filled_qty: '0.11', status: 'filled' },
    { client_order_id: 'mf1.0d46708f.7', asset_class: 'option', filled_qty: '0', status: 'rejected' },
    { client_order_id: 'other.1', asset_class: 'option', filled_qty: '1', status: 'filled' },
  ]};
  assert.equal(countTaggedFills(orders, '0d46708f'), 1);
});

test('reconcileLegs unlocks rejected slots, keeps held legs', () => {
  const legs = {
    'us:SPY:call:0.02': { symbol: 'SPY270219C00775000' },
    'SPY270219C00775000': { symbol: 'SPY270219C00775000' },
    'deribit:BTC-USD:call:0.02': { symbol: 'BTC_USDC-29JAN27-49000-C' },
  };
  const orders = { items: [
    { symbol: 'SPY270219C00775000', status: 'rejected', filled_qty: '0' },
    { symbol: 'BTC_USDC-29JAN27-49000-C', status: 'filled', filled_qty: '0.11' },
  ]};
  const out = reconcileLegs(legs, orders, new Set(['BTC_USDC-29JAN27-49000-C']));
  assert.deepEqual(Object.keys(out), ['deribit:BTC-USD:call:0.02']);
});
