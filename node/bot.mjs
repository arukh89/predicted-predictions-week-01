// Live bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Polls predicted.gg account/positions/instruments and Polymarket Gamma prices,
// maintains the favorite-carry basket from strategy.mjs, tags every order
// mf1.<commit8>.<n>. State (order counter, entry prices) persists to a local file
// so a restart never reuses a client_order_id or churns the book.
// Env: CT_API_KEY, RACE_COMMIT8 required; POLL_INTERVAL_SEC (default 900),
// STATE_FILE (default ./bot-state.json), ONCE=1 for a single cycle, DRY_RUN=1
// to log orders without sending them.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PARAMS, selectCandidates, targetWeights, decideOrders } from './strategy.mjs';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const POLL_SEC = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
const STATE_FILE = process.env.STATE_FILE || './bot-state.json';
const DRY = process.env.DRY_RUN === '1';
if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

const state = existsSync(STATE_FILE)
  ? JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  : { seq: Math.floor(Date.now() / 1000), entries: {} };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, 'user-agent': 'Mozilla/5.0' },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function gamma(path) {
  for (let t = 0; t < 4; t++) {
    try {
      const res = await fetch(`https://gamma-api.polymarket.com${path}`, {
        signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Mozilla/5.0' },
      });
      if (res.ok) return await res.json();
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error('gamma fetch failed');
}

function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));

/** Price every listed prediction instrument from Polymarket Gamma best bid/ask. */
async function fetchPrices(wanted) {
  const found = new Map();
  for (let offset = 0; offset < 2000 && found.size < wanted.size; offset += 100) {
    const markets = await gamma(`/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const mids = list(m.outcomePrices).map(Number);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (!wanted.has(symbol)) continue;
        found.set(symbol, {
          symbol, endDate: m.endDate, liquidity: Number(m.liquidity) || 0,
          mid: mids[i],
          bestBid: i === 0 ? Number(m.bestBid) : 1 - Number(m.bestAsk),
          bestAsk: i === 0 ? Number(m.bestAsk) : 1 - Number(m.bestBid),
        });
      }
    }
    if (markets.length < 100) break;
  }
  return found;
}

async function cycle() {
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? [])
    .filter((p) => Number(p.qty) > 0)
    .map((p) => [String(p.symbol), {
      qty: Number(p.qty), qtyText: String(p.qty),
      avgPrice: Number(p.avg_cost ?? p.avg_price ?? p.average_price ?? state.entries[p.symbol] ?? 0),
      marketValue: Number(p.market_value) || 0,
      markPrice: Number(p.mark_price) || 0,
    }]));

  const instruments = [];
  let cursor = '';
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    instruments.push(...page.items.filter((i) => i.tradable && !i.close_only));
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);

  const increments = new Map(instruments.map((i) => [i.symbol, Number(i.price_increment) || 0.001]));
  const priced = await fetchPrices(new Set(instruments.map((i) => i.symbol)));
  const candidates = selectCandidates([...priced.values()]);
  const weights = targetWeights(candidates);
  const prices = new Map([...priced].map(([s, r]) => [s, { bid: r.bestBid, ask: r.bestAsk, mid: r.mid }]));
  // Venue truth: held names can leave the open-instrument list (v3 bug:
  // gross read 0.783 while true gross was 102%). Synthesize their price
  // from the venue mark so gross/trim see them, and fail closed on buys
  // while any held name has no Gamma price.
  const unpricedHeld = [...positions].filter(([s]) => !prices.has(s));
  for (const [s, p] of unpricedHeld) {
    const mark = p.markPrice || (p.qty ? p.marketValue / p.qty : 0);
    if (mark > 0) prices.set(s, { bid: mark, ask: mark, mid: mark });
  }
  // Pin unpriced held at current weight: trim priced names for gross,
  // never fire limit sells into a name the venue no longer lists open.
  for (const [s, p] of unpricedHeld) if (!weights.has(s)) weights.set(s, p.marketValue / equity);
  const venueMv = [...positions.values()].reduce((sum, p) => sum + p.marketValue, 0);
  const gross = venueMv / equity;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} positions=${positions.size} gross=${gross.toFixed(3)} candidates=${candidates.length} targets=${weights.size} unpricedHeld=${unpricedHeld.length}`);

  let orders = decideOrders({ equity, positions, prices, weights, sold: new Set(state.sold ?? []) });
  if (unpricedHeld.length) orders = orders.filter((o) => o.side !== 'buy');
  // Hard projected-gross cap on buys, from venue market value.
  let projected = venueMv;
  orders = orders.filter((o) => {
    if (o.side === 'sell') { projected -= o.qty * (prices.get(o.symbol)?.mid ?? 0); return true; }
    if (projected + o.notionalUsd > equity * PARAMS.gross) return false;
    projected += o.notionalUsd; return true;
  });
  state.pending = Object.fromEntries(Object.entries(state.pending ?? {}).filter(([, t]) => Date.now() - t < 3600e3));
  for (const o of orders) {
    if (state.pending[o.symbol]) { console.log(`skip pending ${o.symbol}`); continue; }
    const px = prices.get(o.symbol);
    if (!px) continue;
    state.seq += 1;
    const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
    // Limit orders capped 0.003 through the touch: market depth-walk fills
    // paid up to 0.017 over ask. Qty derived from notional at the limit.
    // Round to the instrument's price increment (0.001 or 0.01): a
    // 3-decimal limit on a 0.01-increment name is rejected by the venue.
    const inc = increments.get(o.symbol) ?? 0.001;
    const decimals = Math.max(0, Math.round(-Math.log10(inc)));
    const rawLimit = o.side === 'buy' ? px.ask + PARAMS.maxSlippage : px.bid - PARAMS.maxSlippage;
    const limit = Math.min(1 - inc, Math.max(inc,
      (o.side === 'buy' ? Math.ceil(rawLimit / inc - 1e-9) : Math.floor(rawLimit / inc + 1e-9)) * inc));
    const qty = o.side === 'buy' ? o.notionalUsd / limit : o.qty;
    const body = { client_order_id: clientOrderId, symbol: o.symbol, asset_class: 'prediction', side: o.side, type: 'limit', qty: String(Math.floor(qty * 100) / 100), limit_price: limit.toFixed(decimals), time_in_force: 'gtc' };
    if (DRY) { console.log(`DRY ${o.side} ${o.symbol} ${JSON.stringify(body)} (${o.reason})`); continue; }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      state.pending[o.symbol] = Date.now();
      if (o.side === 'buy') state.entries[o.symbol] = limit;
      if (o.side === 'sell') { delete state.entries[o.symbol]; state.sold = [...new Set([...(state.sold ?? []), o.symbol])]; }
      console.log(`[${new Date().toISOString()}] ${o.side} ${o.symbol} ${o.reason} id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${o.symbol} refused: ${err.message}`);
    }
    save();
  }
  save();
}

async function main() {
  console.log(`Lintang Probability Desk bot commit8=${COMMIT8} poll=${POLL_SEC}s dry=${DRY} gross=${PARAMS.gross}`);
  for (;;) {
    try { await cycle(); } catch (err) { console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
