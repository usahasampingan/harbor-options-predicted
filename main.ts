// Harbor Options — sandbox entrypoint for predicted-options-all-week-01.
//
// The sandbox runs offline with no secrets; live trading happens on the
// entrant's own machine via bot.mjs. This entrypoint only validates the
// bind receipt (PREDICTED.json) and copies it byte-for-byte to the output
// directory, deterministically: same input bytes, same output bytes.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`PREDICTED.json invalid: ${message}`);
  process.exit(1);
}

const raw = readFileSync(join(BOT_DIR, 'PREDICTED.json'));
let doc: unknown;
try {
  doc = JSON.parse(raw.toString('utf8'));
} catch {
  fail('not valid JSON');
}

const root = doc as Record<string, unknown>;
if (typeof root.handle !== 'string' || root.handle.length === 0) fail('missing handle');
const order = root.order as Record<string, unknown> | undefined;
const receipt = root.receipt as Record<string, unknown> | undefined;
if (!order || typeof order !== 'object') fail('missing order');
if (!receipt || typeof receipt !== 'object') fail('missing receipt');
if (typeof order.client_order_id !== 'string' || !NONCE_RE.test(order.client_order_id)) {
  fail('order.client_order_id is not a bind nonce');
}
if (receipt.client_order_id !== order.client_order_id) fail('receipt nonce differs from order nonce');
if (order.symbol !== 'BTC-USD' || order.asset_class !== 'crypto') fail('bind order is not the resting BTC-USD order');
if (order.side !== 'buy' || order.type !== 'limit' || order.time_in_force !== 'gtc') fail('bind order shape changed');
if (String(order.filled_qty ?? '0') !== '0') fail('bind order must never fill');

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, 'PREDICTED.json'), raw);
console.log(`PREDICTED.json validated for handle=${root.handle} and copied to ${OUTPUT_DIR}`);
