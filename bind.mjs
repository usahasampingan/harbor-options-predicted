// Harbor Options — one-time bind for predicted-options-all-week-01.
//
// Computes the deterministic make.fun bind nonce for this agent and places a
// single resting BTC-USD limit buy at $1 on predicted.gg. That order can
// never fill (BTC trades orders of magnitude above $1), so it adds no fill
// to the race record; its signed receipt is written to PREDICTED.json next
// to this file, which is what make.fun reads to tie the agent to the entry.
//
// Environment (secrets are read from the environment, never committed):
//   CT_API_KEY             predicted.gg API key for the fresh agent
//   PREDICTED_AGENT_ID     agent id (agt_...) the key belongs to
//   PREDICTED_AGENT_HANDLE agent handle, stored in PREDICTED.json
//   MAKEFUN_ACCOUNT_ID     make.fun account id the entry belongs to
// Optional:
//   PREDICTED_API_URL      API base (default https://api.predicted.gg)
//   COMPETITION_SLUG       default predicted-options-all-week-01
//   PREDICTED_OUT          output path (default ./PREDICTED.json)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, padding stripped — the alphabet the nonce
// format ^mf1:[a-z2-7]{40}$ is defined over.
export function base32Lower(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, makefunAccountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

async function main() {
  const apiKey = need('CT_API_KEY');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  const base = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = process.env.PREDICTED_OUT?.trim() || resolve(here, 'PREDICTED.json');

  const nonce = bindNonce(slug, accountId, agentId);
  const order = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(order),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bind order refused HTTP ${res.status}: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt) {
    throw new Error('unexpected bind response: expected { order, receipt }');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error('bind receipt carries a different client_order_id than the nonce sent');
  }
  const doc = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`bound handle=${handle} nonce=${nonce} order=${accepted.order.id} status=${accepted.order.status} -> ${outPath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
