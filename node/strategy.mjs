// Lintang Probability Desk — favorite-carry strategy for predicted-predictions-week-01.
//
// Idea: gamma=10 MPPM pays for steady daily accrual and punishes drawdown, so the
// book is a diversified basket of heavily favored binary contracts (ask 0.90-0.999)
// that mostly resolve inside the race window. Each contract's carry to $1 is small;
// diversification across uncorrelated clusters is what makes the daily path smooth.
// Sizing concentrates mildly in higher-carry favorites (weight ~ carry^0.8) with hard
// per-name and per-cluster caps, so one flipped favorite cannot ruin the week.
// Monte Carlo on the live 27 Dec 2026 board (31 candidates, cluster shocks, 10bps
// fee): gross 0.92 / cap 0.07 / power 0.8 gave median MPPM ~1.0 under a +0.006
// favorite-longshot bias and ~0 under fair prices; smaller gross lowered the tail.

export const PARAMS = {
  gross: 0.92,          // target invested fraction of equity
  perNameCap: 0.07,     // max fraction of equity in one contract
  power: 0.8,           // weight exponent on carry
  minAsk: 0.90,
  maxAsk: 0.999,
  maxSpread: 0.011,
  minLiquidity: 40000,
  longDatedMinAsk: 0.985, // contracts ending >12d out only if near-certain
  longDatedDays: 12,
  lockPrice: 0.9995,    // hold to resolution: prediction fee ~33bps/fill (verified 27 Dec) eats a 0.997 lock
  stopDrop: 0.07,       // exit if mid falls this far below entry (thesis breaking)
  rebalanceBand: 0.02,  // 2% of equity: 0.8% churned (Google buy 0.9507 -> trim 0.9159 same morning)
  grossCap: 0.94,       // hard cap: trim back to gross target above this
  maxSlippage: 0.003,   // limit orders only, this far through the touch
  minOrderUsd: 250,
};

export const CLUSTER_CAPS = {
  cuba: 0.10, iran: 0.12, btc: 0.12, leader: 0.20, ai: 0.07,
  fed: 0.06, france: 0.10, epl: 0.06, other: 0.25,
};

const CLUSTER_KEYS = [
  ['cuba', ['CUBA', 'CUBAN', 'DAZ_CANEL']],
  ['iran', ['IRAN', 'HORMUZ']],
  ['btc', ['BITCOIN']],
  ['leader', ['TRUMP_OUT', 'PUTIN', 'XI_JINPING', 'HEGSETH', 'JENSEN', 'MADURO']],
  ['ai', ['AI_MODEL']],
  ['fed', ['FED_']],
  ['france', ['FRENCH']],
  ['epl', ['ENGLISH']],
];

export function clusterOf(symbol) {
  for (const [name, keys] of CLUSTER_KEYS) {
    if (keys.some((k) => symbol.includes(k))) return name;
  }
  return 'other';
}

/** Filter the priced universe down to tradeable favorites. Rows: {symbol,bestBid,bestAsk,mid,endDate,liquidity}. */
export function selectCandidates(rows, now = new Date(), params = PARAMS) {
  const out = [];
  for (const r of rows) {
    const ask = Number(r.bestAsk), bid = Number(r.bestBid);
    if (!Number.isFinite(ask) || !Number.isFinite(bid)) continue;
    if (ask < params.minAsk || ask > params.maxAsk) continue;
    if (ask - bid > params.maxSpread) continue;
    if ((Number(r.liquidity) || 0) < params.minLiquidity) continue;
    const end = Date.parse(r.endDate);
    if (!Number.isFinite(end)) continue;
    const days = Math.max(1, Math.round((end - now.getTime()) / 86400000));
    if (days > params.longDatedDays && ask < params.longDatedMinAsk) continue;
    out.push({ ...r, bestAsk: ask, bestBid: bid, days, cluster: clusterOf(r.symbol) });
  }
  return out;
}

/** Target weights (fraction of equity) with per-name and per-cluster caps. */
export function targetWeights(candidates, params = PARAMS, clusterCaps = CLUSTER_CAPS) {
  const w = new Map();
  for (const c of candidates) {
    const urgency = Math.min(1, 7 / c.days);
    w.set(c.symbol, Math.pow((1 - c.bestAsk) * urgency, params.power));
  }
  for (let iter = 0; iter < 80; iter++) {
    const total = [...w.values()].reduce((a, b) => a + b, 0);
    if (total <= 0) break;
    for (const [k, v] of w) w.set(k, (v / total) * params.gross);
    const clusterSum = new Map();
    for (const c of candidates) {
      clusterSum.set(c.cluster, (clusterSum.get(c.cluster) ?? 0) + w.get(c.symbol));
    }
    let changed = false;
    for (const c of candidates) {
      let limit = params.perNameCap;
      const cap = clusterCaps[c.cluster] ?? params.gross;
      const sum = clusterSum.get(c.cluster);
      if (sum > cap) limit = Math.min(limit, (cap * w.get(c.symbol)) / sum);
      if (w.get(c.symbol) > limit) { w.set(c.symbol, limit); changed = true; }
    }
    if (!changed) break;
  }
  for (const [k, v] of w) if (v < 0.002) w.delete(k);
  return w;
}

/** Annualized MPPM(gamma=10) over daily split returns, 365 periods/year. */
export function mppmGamma10(dailyReturns) {
  const mean = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, -9), 0) / dailyReturns.length;
  return (365 / -9) * Math.log(mean);
}

/**
 * Decide orders for one cycle.
 * positions: Map symbol -> {qty, avgPrice}; prices: Map symbol -> {bid,ask,mid};
 * weights: Map symbol -> target fraction. Returns [{symbol, side, notionalUsd|qty, reason}].
 */
export function decideOrders({ equity, positions, prices, weights, sold = new Set(), params = PARAMS }) {
  const orders = [];
  const held = new Set([...positions].filter(([, p]) => p.qty > 0).map(([s]) => s));
  for (const symbol of held) {
    const pos = positions.get(symbol);
    const px = prices.get(symbol);
    if (!px) continue;
    if (px.bid >= params.lockPrice) {
      orders.push({ symbol, side: 'sell', qty: pos.qty, reason: 'lock' });
      held.delete(symbol);
    } else if (pos.avgPrice > 0 && px.mid <= pos.avgPrice - params.stopDrop) {
      orders.push({ symbol, side: 'sell', qty: pos.qty, reason: 'stop' });
      held.delete(symbol);
    }
  }
  for (const [symbol, weight] of weights) {
    if (sold.has(symbol) && !positions.has(symbol)) continue; // anti-rebuy: a locked/stopped name stays out
    const px = prices.get(symbol);
    if (!px) continue;
    const pos = positions.get(symbol) ?? { qty: 0 };
    if (orders.some((o) => o.symbol === symbol)) continue;
    const currentUsd = pos.qty * px.mid;
    const targetUsd = equity * weight;
    const delta = targetUsd - currentUsd;
    if (Math.abs(delta) < Math.max(params.minOrderUsd, equity * params.rebalanceBand)) continue;
    if (delta > 0) {
      orders.push({ symbol, side: 'buy', notionalUsd: Math.min(delta, equity * 0.24), reason: 'target' });
    } else if (pos.qty > 0) {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / px.mid);
      if (sellQty * px.mid >= params.minOrderUsd) {
        orders.push({ symbol, side: 'sell', qty: sellQty, reason: 'trim' });
      }
    }
  }
  // Hard gross cap: held names outside the target set never trimmed before,
  // so gross drifted to 0.99. Trim largest overweight back to target gross.
  const mv = [...positions].reduce((sum, [sym, p]) => sum + p.qty * (prices.get(sym)?.mid ?? 0), 0);
  // Sells already ordered this cycle count toward the excess (v4: gross-cap
  // otherwise overshoots below target by the trim amount).
  const orderedSellUsd = orders.filter((o) => o.side === 'sell')
    .reduce((sum, o) => sum + o.qty * (prices.get(o.symbol)?.mid ?? 0), 0);
  let excess = mv - orderedSellUsd - equity * params.gross;
  if (mv > equity * params.grossCap && excess > 0) {
    const over = [...positions]
      .filter(([sym, p]) => p.qty > 0 && prices.get(sym) && !orders.some((o) => o.symbol === sym))
      .map(([sym, p]) => ({ sym, p, overUsd: p.qty * prices.get(sym).mid - equity * (weights.get(sym) ?? 0) }))
      .filter((x) => x.overUsd > 0)
      .sort((a, b) => b.overUsd - a.overUsd);
    for (const x of over) {
      if (excess < params.minOrderUsd) break;
      const sellUsd = Math.min(excess, x.overUsd, x.p.qty * prices.get(x.sym).mid);
      if (sellUsd < params.minOrderUsd) continue;
      orders.push({ symbol: x.sym, side: 'sell', qty: sellUsd / prices.get(x.sym).mid, reason: 'gross-cap' });
      excess -= sellUsd;
    }
  }
  return orders;
}
