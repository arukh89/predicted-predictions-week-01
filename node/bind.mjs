// Bind-by-receipt: deterministic mf1: nonce + one far-below-touch resting BTC-USD
// limit buy (never fills, so out_of_class_fills stays 0) -> PREDICTED.json.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
export function toLowerBase32(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}
export function computeBindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function main() {
  const need = (n) => { const v = process.env[n]?.trim(); if (!v) throw new Error(`${n} required`); return v; };
  const api = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG || 'predicted-predictions-week-01';
  const handle = need('PREDICTED_AGENT_HANDLE');
  const nonce = computeBindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('PREDICTED_AGENT_ID'));
  const res = await fetch(`${api}/v1/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${need('CT_API_KEY')}`, 'user-agent': 'Mozilla/5.0' },
    body: JSON.stringify({
      client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy',
      type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
    }),
  });
  const body = await res.json();
  if (!res.ok || !body.order || !body.receipt) throw new Error(`bind failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  const out = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');
  writeFileSync(out, `${JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2)}\n`);
  console.log(`bound @${handle} nonce=${nonce} -> ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
