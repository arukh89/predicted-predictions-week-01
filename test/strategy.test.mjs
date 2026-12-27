import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCandidates, targetWeights, decideOrders, mppmGamma10, clusterOf, PARAMS } from '../node/strategy.mjs';
import { computeBindNonce } from '../node/bind.mjs';

const now = new Date('2026-12-27T00:00:00Z');
const row = (symbol, ask, endDate = '2027-01-01', liquidity = 100000) =>
  ({ symbol, bestAsk: ask, bestBid: ask - 0.002, mid: ask - 0.001, endDate, liquidity });

test('selection filters band, spread, liquidity, long-dated', () => {
  const rows = [
    row('A_YES.POLYMARKET', 0.95),
    row('B_YES.POLYMARKET', 0.80),                       // below band
    row('C_YES.POLYMARKET', 0.95, '2027-06-01'),         // long-dated, not near-certain
    row('D_YES.POLYMARKET', 0.99, '2027-06-01'),         // long-dated near-certain: in
    { ...row('E_YES.POLYMARKET', 0.95), bestBid: 0.90 }, // spread too wide
    row('F_YES.POLYMARKET', 0.95, '2027-01-01', 1000),   // illiquid
  ];
  const got = selectCandidates(rows, now).map((c) => c.symbol);
  assert.deepEqual(got.sort(), ['A_YES.POLYMARKET', 'D_YES.POLYMARKET']);
});

test('weights respect gross, per-name and cluster caps', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(row(`CUBA_EVENT_${i}_NO.POLYMARKET`, 0.93));
  for (let i = 0; i < 20; i++) rows.push(row(`OTHER_EVENT_${i}_NO.POLYMARKET`, 0.96));
  const w = targetWeights(selectCandidates(rows, now));
  const total = [...w.values()].reduce((a, b) => a + b, 0);
  assert.ok(total <= PARAMS.gross + 1e-9, `gross ${total}`);
  assert.ok(Math.max(...w.values()) <= PARAMS.perNameCap + 1e-9);
  const cuba = [...w].filter(([s]) => clusterOf(s) === 'cuba').reduce((a, [, v]) => a + v, 0);
  assert.ok(cuba <= 0.10 + 1e-9, `cuba ${cuba}`);
});

test('higher carry gets more weight', () => {
  const w = targetWeights(selectCandidates([row('A_NO.POLYMARKET', 0.91), row('B_NO.POLYMARKET', 0.99)], now), { ...PARAMS, gross: 0.1 });
  assert.ok(w.get('A_NO.POLYMARKET') > w.get('B_NO.POLYMARKET'));
});

test('decide: buy to target, lock, stop, band', () => {
  const prices = new Map([
    ['A_NO.POLYMARKET', { bid: 0.949, ask: 0.951, mid: 0.95 }],
    ['B_NO.POLYMARKET', { bid: 0.9996, ask: 0.9999, mid: 0.9997 }],
    ['C_NO.POLYMARKET', { bid: 0.84, ask: 0.85, mid: 0.845 }],
  ]);
  const positions = new Map([
    ['B_NO.POLYMARKET', { qty: 1000, avgPrice: 0.97 }],
    ['C_NO.POLYMARKET', { qty: 1000, avgPrice: 0.93 }],
  ]);
  const weights = new Map([['A_NO.POLYMARKET', 0.05]]);
  const orders = decideOrders({ equity: 100000, positions, prices, weights });
  const by = Object.fromEntries(orders.map((o) => [o.symbol, o]));
  assert.equal(by['A_NO.POLYMARKET'].side, 'buy');
  assert.ok(Math.abs(by['A_NO.POLYMARKET'].notionalUsd - 5000) < 1);
  assert.equal(by['B_NO.POLYMARKET'].reason, 'lock');
  assert.equal(by['C_NO.POLYMARKET'].reason, 'stop');
  // inside band: no order
  const none = decideOrders({
    equity: 100000, prices,
    positions: new Map([['A_NO.POLYMARKET', { qty: 5200, avgPrice: 0.95 }]]),
    weights,
  });
  assert.equal(none.length, 0);
});

test('mppm: steady gains positive, one bad day hurts more than gains help', () => {
  assert.ok(mppmGamma10(Array(8).fill(0.001)) > 0.3);
  assert.ok(Math.abs(mppmGamma10(Array(8).fill(0))) < 1e-12);
  const lumpy = mppmGamma10([0, 0, 0, 0, 0, 0, 0, 0.008]);
  const smooth = mppmGamma10(Array(8).fill(0.001));
  assert.ok(smooth > lumpy);
  assert.ok(mppmGamma10([0.002, 0.002, -0.03, 0.002, 0.002, 0.002, 0.002, 0.002]) < 0);
});

test('bind nonce format and determinism', () => {
  const n = computeBindNonce('predicted-predictions-week-01', 'acct-1', 'agt_x');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, computeBindNonce('predicted-predictions-week-01', 'acct-1', 'agt_x'));
  assert.notEqual(n, computeBindNonce('predicted-predictions-week-01', 'acct-2', 'agt_x'));
});

test('anti-rebuy: sold name is not bought back, 0.998 bid does not lock', () => {
  const prices = new Map([
    ['A_NO.POLYMARKET', { bid: 0.998, ask: 0.999, mid: 0.9985 }],
    ['B_NO.POLYMARKET', { bid: 0.949, ask: 0.951, mid: 0.95 }],
  ]);
  const orders = decideOrders({
    equity: 100000, prices,
    positions: new Map([['A_NO.POLYMARKET', { qty: 1000, avgPrice: 0.99 }]]),
    weights: new Map([['A_NO.POLYMARKET', 0.01], ['B_NO.POLYMARKET', 0.05]]),
    sold: new Set(['B_NO.POLYMARKET']),
  });
  assert.equal(orders.length, 0);
});

test('hard gross cap trims overweight non-target names', () => {
  const prices = new Map([
    ['A_NO.POLYMARKET', { bid: 0.949, ask: 0.951, mid: 0.95 }],
    ['B_NO.POLYMARKET', { bid: 0.949, ask: 0.951, mid: 0.95 }],
  ]);
  const orders = decideOrders({
    equity: 100000, prices,
    positions: new Map([
      ['A_NO.POLYMARKET', { qty: 60000, avgPrice: 0.94 }],
      ['B_NO.POLYMARKET', { qty: 45000, avgPrice: 0.94 }],
    ]),
    weights: new Map([['A_NO.POLYMARKET', 0.05]]),
  });
  // Trim sells count toward gross excess: total sells bring MV to <=92%
  // without overshooting, and no buys are ordered while over cap.
  const sellUsd = orders.filter((o) => o.side === 'sell')
    .reduce((s, o) => s + o.qty * 0.95, 0);
  assert.ok(orders.every((o) => o.side === 'sell'));
  assert.ok(99750 - sellUsd <= 92000 && 99750 - sellUsd >= 40000);
});
