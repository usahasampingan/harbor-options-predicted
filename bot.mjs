// Harbor Options — long-premium-only options bot for predicted-options-all-week-01.
//
// Strategy in one paragraph: buy (never sell to open) a small basket of
// slightly out-of-the-money calls and puts with expiry well after the race
// ends, pay at most ~0.7% of equity in premium per leg and ~5% across the
// whole book, then leave mechanically — take profit at +50% of premium,
// cut at -40%, and flatten everything before the last session ends. At
// MPPM gamma = 10 the variance penalty is brutal, so the book is mostly
// cash; long premium caps the loss on every leg at what was paid, which
// keeps liquidation (scored -100) out of reach.
//
// Venues:
//   US listed (SPY/QQQ/IWM, OCC symbols, multiplier 100): regular NYSE
//     session only. predicted.gg sends no quotes and the free public option
//     chains we tried need a key or a crumb, so US legs are market orders
//     (the venue fills a buy at the ask and refuses spreads over 10% of
//     mid) sized from a Black-Scholes estimate off the underlying spot
//     (Yahoo chart API, no key) with a conservative IV. The strike walks
//     further out of the money until the estimated premium fits the cap
//     with headroom, so an estimate miss cannot blow the per-leg budget.
//   Deribit (BTC_USDC/ETH_USDC, 24/7): public ticker gives real bid/ask,
//     so legs are sized off the ask and skipped when the spread is wide.
//
// Safety rails, in order, every run:
//   1. Read account + positions (the `items` array) before anything else;
//      exposure is computed from the real positions, never from memory.
//   2. Only long option positions are held; sells only close a long we own.
//   3. Quantities are floored to the instrument's qty_increment and must
//      meet min_qty; at most 8 open legs; premium caps above.
//   4. Every order is tagged mf1.<RACE_COMMIT8>.<n> with a counter persisted
//      in STATE_FILE and saved after each accepted order, so a restart
//      never reuses a client_order_id.
//   5. DRY_RUN=1 prints the full plan and places nothing. MODE=close
//      flattens every long leg and opens nothing.
//
// Environment:
//   CT_API_KEY     predicted.gg API key (required)
//   RACE_COMMIT8   first 8 chars of the entered commit sha (required live)
//   STATE_FILE     counter/leg state path outside the repo
//   DRY_RUN=1      plan only, no orders
//   MODE=close     close all longs, open nothing
//   PREDICTED_API_URL  API base (default https://api.predicted.gg)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const API = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
const DRY = process.env.DRY_RUN === '1';
const CLOSE_ONLY = process.env.MODE === 'close';
const COMMIT8 = (process.env.RACE_COMMIT8?.trim() || 'dryrun00').slice(0, 8);
const STATE_FILE = process.env.STATE_FILE?.trim() || './harbor-options-state.json';

// Race shape (verified against the kit rules): entries close and scoring
// ends 2027-01-04T21:30Z; the last NYSE session ends 21:00Z that day.
const FLATTEN_US_AT = Date.parse('2027-01-04T20:30:00Z');
const FLATTEN_ALL_AT = Date.parse('2027-01-04T20:45:00Z');
const MIN_EXPIRY = '2027-01-15'; // every leg expires after the race
const US_EXPIRY = '2027-02-19'; // preferred US expiry: slower theta bleed
const US_EXPIRY_FALLBACK = '2027-01-15';
const DERIBIT_EXPIRY = '2027-01-29';

const MAX_LEGS = 10; // 6 Deribit filled + up to 4 US; premium cap still binds
const LEG_PREMIUM_FRAC = 0.007; // estimated premium cap per US leg
const DERIBIT_LEG_FRAC = 0.004; // premium target per Deribit leg
const BOOK_PREMIUM_FRAC = 0.05; // total premium exposure cap
const TAKE_PROFIT = 1.5; // exit at +50% of premium paid
const STOP_LOSS = 0.6; // exit at -40% of premium paid
const MAX_SPREAD_FRAC = 0.08; // Deribit: skip wider than 8% of mid

// The basket. US legs trade in session only; Deribit legs trade 24/7.
// moneyness: strike = spot * (1 + moneyness) for calls, (1 - moneyness)
// for puts, before the premium-cap walk.
const US_LEGS = [
  { underlying: 'SPY', type: 'call', moneyness: 0.02, iv: 0.15, strikeStep: 5 },
  { underlying: 'SPY', type: 'put', moneyness: 0.02, iv: 0.15, strikeStep: 5 },
  { underlying: 'QQQ', type: 'call', moneyness: 0.02, iv: 0.18, strikeStep: 5 },
  { underlying: 'IWM', type: 'call', moneyness: 0.02, iv: 0.19, strikeStep: 1 },
];
const DERIBIT_LEGS = [
  { underlying: 'BTC-USD', type: 'call', moneyness: 0.02 },
  { underlying: 'BTC-USD', type: 'put', moneyness: 0.02 },
  { underlying: 'ETH-USD', type: 'call', moneyness: 0.02 },
  { underlying: 'ETH-USD', type: 'put', moneyness: 0.02 },
];
// Reserve legs, opened only if a slot frees up (a TP/SL exit) and the book
// still needs fills to clear the >=10 option-fill gate comfortably.
const RESERVE_LEGS = [
  { venue: 'deribit', underlying: 'BTC-USD', type: 'call', moneyness: 0.06 },
  { venue: 'deribit', underlying: 'ETH-USD', type: 'put', moneyness: 0.06 },
  { venue: 'us', underlying: 'QQQ', type: 'put', moneyness: 0.02, iv: 0.18, strikeStep: 5 },
  { venue: 'us', underlying: 'IWM', type: 'put', moneyness: 0.02, iv: 0.19, strikeStep: 1 },
];

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- small numeric helpers ----------

export function floorToStep(qty, step) {
  if (!(step > 0)) return qty;
  const floored = Math.floor(qty / step + 1e-9) * step;
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  return Number(floored.toFixed(Math.min(decimals + 2, 10)));
}

export function qtyText(qty, step) {
  const decimals = step >= 1 ? 0 : Math.min(8, Math.ceil(-Math.log10(step)));
  return qty.toFixed(decimals);
}

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf approximation).
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const cdf = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? cdf : 1 - cdf;
}

// Black-Scholes premium per share; used only to size US legs, never to
// price an order (US orders are market orders filled at the venue's ask).
export function bsPremium(spot, strike, years, iv, type) {
  if (!(spot > 0) || !(strike > 0) || !(years > 0) || !(iv > 0)) return null;
  const r = 0.04;
  const d1 = (Math.log(spot / strike) + (r + iv * iv / 2) * years) / (iv * Math.sqrt(years));
  const d2 = d1 - iv * Math.sqrt(years);
  const disc = Math.exp(-r * years);
  return type === 'call'
    ? spot * normCdf(d1) - strike * disc * normCdf(d2)
    : strike * disc * normCdf(-d2) - spot * normCdf(-d1);
}

// ---------- positions: the Anchor Perps lesson ----------
// GET /v1/positions returns { as_of, items: [...] }. Exposure must come
// from those real items; a bot that trusts its own memory of what it
// bought will eventually double up or sell something it does not own.
export function parsePositions(doc) {
  const items = Array.isArray(doc?.items) ? doc.items : [];
  return items
    .map((p) => ({
      symbol: String(p.symbol ?? ''),
      assetClass: String(p.asset_class ?? ''),
      qty: Number(p.qty ?? 0),
      avgCost: p.avg_cost == null ? null : Number(p.avg_cost),
      costBasis: p.cost_basis == null ? null : Number(p.cost_basis),
      markPrice: p.mark_price == null ? null : Number(p.mark_price),
      marketValue: p.market_value == null ? null : Number(p.market_value),
    }))
    .filter((p) => p.symbol && p.qty !== 0);
}

export function premiumExposure(positions) {
  let total = 0;
  for (const p of positions) {
    if (p.assetClass !== 'option' || p.qty <= 0) continue;
    const value = p.marketValue ?? p.costBasis;
    if (value != null && Number.isFinite(value)) total += Math.abs(value);
  }
  return total;
}

// Server is truth for fills and rejections: fills arrive asynchronously
// (accepted order may fill seconds later), and a rejected order must not
// lock its basket slot forever (all 6 US legs rejected feed_capacity on
// 28 Dec while state recorded them as held, fills stuck at 0).
export function countTaggedFills(orders, commit8) {
  const items = Array.isArray(orders?.items) ? orders.items : (Array.isArray(orders) ? orders : []);
  return items.filter((o) => String(o.client_order_id ?? '').startsWith(`mf1.${commit8}.`)
    && o.asset_class === 'option' && Number(o.filled_qty ?? 0) > 0).length;
}

export function reconcileLegs(legs, orders, heldSymbols) {
  const items = Array.isArray(orders?.items) ? orders.items : (Array.isArray(orders) ? orders : []);
  const dead = new Set(items
    .filter((o) => ['rejected', 'cancelled', 'canceled', 'expired'].includes(String(o.status))
      && Number(o.filled_qty ?? 0) === 0)
    .map((o) => String(o.symbol)));
  const out = {};
  for (const [key, leg] of Object.entries(legs ?? {})) {
    if (leg?.symbol && dead.has(leg.symbol) && !heldSymbols.has(leg.symbol)) continue;
    out[key] = leg;
  }
  return out;
}

const isDeribitSymbol = (s) => /^(BTC|ETH)_USDC-/.test(s);
const isOccSymbol = (s) => /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(s);

// ---------- session clock ----------
// NYSE regular session 09:30-16:00 America/New_York, Mon-Fri. We trade
// 09:35-15:55 to dodge the widest opening/closing spreads. 2027-01-01 is
// the New Year holiday inside the race window.
export function nyseSessionOpen(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  if (date === '2027-01-01' || date === '2026-12-25') return false;
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  return minutes >= 9 * 60 + 35 && minutes <= 15 * 60 + 55;
}

// ---------- state ----------

function loadState() {
  try {
    if (existsSync(STATE_FILE)) {
      const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      return { counter: Number(s.counter ?? 0), fills: Number(s.fills ?? 0), legs: s.legs ?? {} };
    }
  } catch { /* a corrupt state file must not stop the flatten path */ }
  return { counter: 0, fills: 0, legs: {} };
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE) || '.', { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

// ---------- HTTP ----------

const apiKey = process.env.CT_API_KEY?.trim();
if (!apiKey && process.argv[1]?.endsWith('bot.mjs')) {
  console.error('missing env CT_API_KEY');
  process.exit(1);
}

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} HTTP ${res.status}: ${text.slice(0, 240)}`);
  return JSON.parse(text);
}

async function getJson(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`GET ${url} HTTP ${res.status}`);
  return res.json();
}

// Underlying spot for sizing US legs (Yahoo chart API, no key needed).
async function spotPrice(symbol) {
  const doc = await getJson(`https://query2.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=1d`);
  const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!(price > 0)) throw new Error(`no spot price for ${symbol}`);
  return price;
}

// Deribit public ticker: real bid/ask/mark plus the index level. Calls are
// paced and cached per pass: the public API rate-limits bursts (HTTP 429
// observed in dry-run when four legs probed tickers back to back), and a
// refused quote must never turn into a blind order.
const tickerCache = new Map();
let lastDeribitCall = 0;
async function deribitGet(path) {
  const wait = Math.max(0, 400 - (Date.now() - lastDeribitCall));
  if (wait) await new Promise((r) => setTimeout(r, wait));
  lastDeribitCall = Date.now();
  try {
    return await getJson(`https://www.deribit.com/api/v2/public/${path}`);
  } catch (err) {
    if (!/HTTP 429/.test(err.message)) throw err;
    await new Promise((r) => setTimeout(r, 2500));
    lastDeribitCall = Date.now();
    return getJson(`https://www.deribit.com/api/v2/public/${path}`);
  }
}

async function deribitTicker(instrument) {
  if (tickerCache.has(instrument)) return tickerCache.get(instrument);
  const doc = await deribitGet(`ticker?instrument_name=${encodeURIComponent(instrument)}`);
  const r = doc?.result;
  if (!r) throw new Error(`no Deribit ticker for ${instrument}`);
  const tick = {
    bid: Number(r.best_bid_price ?? 0),
    ask: Number(r.best_ask_price ?? 0),
    mark: Number(r.mark_price ?? 0),
    index: Number(r.index_price ?? 0),
  };
  tickerCache.set(instrument, tick);
  return tick;
}

// Index level per underlying, one call each, instead of probing a random
// contract's ticker just to learn where spot is.
const indexCache = new Map();
async function deribitIndex(underlying) {
  if (indexCache.has(underlying)) return indexCache.get(underlying);
  const name = underlying.startsWith('BTC') ? 'btc_usdc' : 'eth_usdc';
  const doc = await deribitGet(`get_index_price?index_name=${name}`);
  const index = Number(doc?.result?.index_price ?? 0);
  if (!(index > 0)) throw new Error(`no Deribit index for ${underlying}`);
  indexCache.set(underlying, index);
  return index;
}

// List one underlying's option contracts for a target expiry. Pages are in
// symbol order with a base64-of-last-symbol cursor, so we can jump
// straight to the expiry we want instead of paging from the oldest chain.
const chainCache = new Map();
async function listExpiry(underlying, expiry, jumpSymbol) {
  const cacheKey = `${underlying}:${expiry}`;
  if (chainCache.has(cacheKey)) return chainCache.get(cacheKey);
  const out = [];
  let cursor = jumpSymbol ? Buffer.from(jumpSymbol).toString('base64') : null;
  for (let page = 0; page < 12; page++) {
    const qs = new URLSearchParams({ underlying, asset_class: 'option' });
    if (cursor) qs.set('cursor', cursor);
    const doc = await api(`/v1/instruments?${qs}`);
    const items = Array.isArray(doc?.items) ? doc.items : [];
    for (const i of items) if (i.expiration === expiry) out.push(i);
    const last = items[items.length - 1];
    if (!doc?.has_more || !last || String(last.expiration) > expiry) break;
    cursor = doc.next_cursor;
  }
  chainCache.set(cacheKey, out);
  return out;
}

async function getInstrument(symbol) {
  try {
    return await api(`/v1/instruments/${encodeURIComponent(symbol)}`);
  } catch {
    return null;
  }
}

// ---------- leg planning ----------

function occSymbol(underlying, expiry, type, strike) {
  const [y, m, d] = expiry.split('-');
  const yymmdd = `${y.slice(2)}${m}${d}`;
  const strikeText = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${underlying}${yymmdd}${type === 'call' ? 'C' : 'P'}${strikeText}`;
}

// Plan one US leg: pick the strike nearest the moneyness target whose
// estimated premium (per contract, x100) fits the per-leg cap, walking
// further out of the money in 1% steps if the first choice is too rich.
async function planUsCandidates(leg, equity, now, inSession) {
  const candidates = [];
  const spot = await spotPrice(leg.underlying);
  let lastResort = null;
  for (const expiry of [US_EXPIRY_FALLBACK, US_EXPIRY]) { // nearer expiry first: Feb chain rejected feed_capacity, Jan chain is the liquid one
    const years = (Date.parse(`${expiry}T21:00:00Z`) - now) / (365.25 * 24 * 3600 * 1000);
    for (let walk = 0; walk <= 5; walk++) {
      const moneyness = leg.moneyness + walk * 0.01;
      const target = leg.type === 'call' ? spot * (1 + moneyness) : spot * (1 - moneyness);
      const strike = Math.round(target / leg.strikeStep) * leg.strikeStep;
      const estPerShare = bsPremium(spot, strike, years, leg.iv, leg.type);
      if (estPerShare == null) continue;
      const estPremium = estPerShare * 100; // one contract
      if (estPremium > equity * LEG_PREMIUM_FRAC) continue;
      if (estPremium < equity * 0.0015 && walk > 0) continue; // too cheap to matter
      const symbol = occSymbol(leg.underlying, expiry, leg.type, strike);
      const inst = await getInstrument(symbol);
      if (!inst || inst.expiration !== expiry || inst.expiration < MIN_EXPIRY) continue;
      // Outside the session every US contract reports tradable=false, so
      // the flag only means something while NYSE is open. In session, a
      // non-tradable preferred expiry falls through to the fallback
      // expiry; the non-tradable contract is kept only as a last resort
      // (the venue, not the flag, has the final say on a market order).
      const planned = {
        venue: 'us', symbol, underlying: leg.underlying, type: leg.type, expiry, strike,
        spot, qty: 1, qtyStep: Number(inst.qty_increment ?? 1), minQty: Number(inst.min_qty ?? 1),
        multiplier: Number(inst.multiplier ?? 100), tradable: inst.tradable === true,
        estUnitPremium: estPerShare, estPremium,
        note: `spot ${spot.toFixed(2)} iv ${(leg.iv * 100).toFixed(0)}% est $${estPerShare.toFixed(2)}/sh`,
      };
      if (inSession && !planned.tradable) { lastResort ??= planned; continue; }
      if (!candidates.some((c) => c.symbol === planned.symbol)) candidates.push(planned);
      if (candidates.length >= 4) return candidates;
    }
  }
  if (!candidates.length && lastResort) candidates.push(lastResort);
  return candidates;
}

// Plan one Deribit leg from the real listed chain + live ticker.
async function planDeribitLeg(leg, equity) {
  // Symbol order is lexicographic, so a cursor just before the target
  // expiry's first symbol jumps straight to that chain.
  const prefix = leg.underlying.startsWith('BTC') ? 'BTC_USDC' : 'ETH_USDC';
  const chain = await listExpiry(leg.underlying, DERIBIT_EXPIRY, `${prefix}-29JAN27-00000-C`);
  const candidates = chain.filter((i) => i.option_type === leg.type && i.tradable);
  if (!candidates.length) return null;
  const index = await deribitIndex(leg.underlying);
  const target = leg.type === 'call' ? index * (1 + leg.moneyness) : index * (1 - leg.moneyness);
  candidates.sort((a, b) => Math.abs(Number(a.strike) - target) - Math.abs(Number(b.strike) - target));
  for (const inst of candidates.slice(0, 4)) {
    const tick = await deribitTicker(inst.symbol);
    if (!(tick.ask > 0) || !(tick.bid > 0)) continue;
    const mid = (tick.bid + tick.ask) / 2;
    const spreadFrac = (tick.ask - tick.bid) / mid;
    if (spreadFrac > MAX_SPREAD_FRAC) continue; // venue refuses >10% anyway
    const step = Number(inst.qty_increment ?? 0.01);
    const minQty = Number(inst.min_qty ?? step);
    const qty = floorToStep((equity * DERIBIT_LEG_FRAC) / tick.ask, step);
    if (qty < minQty) continue;
    return {
      venue: 'deribit', symbol: inst.symbol, underlying: leg.underlying, type: leg.type,
      expiry: inst.expiration, strike: Number(inst.strike), spot: tick.index,
      qty, qtyStep: step, minQty, multiplier: Number(inst.multiplier ?? 1),
      tradable: true, estUnitPremium: tick.ask, estPremium: qty * tick.ask,
      note: `index ${tick.index.toFixed(0)} bid ${tick.bid} ask ${tick.ask} spread ${(spreadFrac * 100).toFixed(1)}%`,
    };
  }
  return null;
}

// ---------- order placement ----------

async function placeOrder(state, { symbol, side, qty, qtyStep, effect }) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: qtyText(qty, qtyStep),
    time_in_force: 'day',
    position_effect: effect,
  };
  if (DRY) {
    log(`DRY ${side} ${body.qty} ${symbol} (${effect}) tag=${clientOrderId}`);
    return { dry: true, clientOrderId };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const order = accepted?.order ?? {};
  const filled = Number(order.filled_qty ?? 0);
  if (filled > 0) state.fills += 1;
  saveState(state); // persist counter after every order, rejected included
  log(`${side} ${body.qty} ${symbol} (${effect}) tag=${clientOrderId} status=${order.status} filled=${order.filled_qty}${order.reason ? ` reason=${order.reason}` : ''}`);
  return { order, clientOrderId, rejected: order.status === 'rejected' || order.status === 'cancelled' };
}

// ---------- main pass ----------

async function main() {
  const now = Date.now();
  const state = loadState();
  const account = await api('/v1/account');
  const equity = Number(account.equity ?? account.cash ?? 0);
  const positions = parsePositions(await api('/v1/positions'));
  const longs = positions.filter((p) => p.assetClass === 'option' && p.qty > 0);
  const exposure = premiumExposure(positions);
  const inSession = nyseSessionOpen(new Date(now));
  try {
    const ordersDoc = await api('/v1/orders?limit=100');
    const serverFills = countTaggedFills(ordersDoc, COMMIT8);
    if (serverFills > state.fills) { log(`fills synced from server: ${state.fills} -> ${serverFills}`); state.fills = serverFills; }
    const held = new Set(longs.map((p) => p.symbol));
    const before = Object.keys(state.legs).length;
    state.legs = reconcileLegs(state.legs, ordersDoc, held);
    if (Object.keys(state.legs).length !== before) log(`rejected legs unlocked: ${before} -> ${Object.keys(state.legs).length} state entries`);
    if (!DRY) saveState(state);
  } catch (err) { log(`order sync failed (continuing): ${err.message}`); }
  log(`equity=${equity.toFixed(2)} positions=${positions.length} longLegs=${longs.length} premiumExposure=${exposure.toFixed(2)} (${(100 * exposure / equity).toFixed(2)}%) nyseOpen=${inSession} fillsSoFar=${state.fills} dry=${DRY} closeOnly=${CLOSE_ONLY}`);

  // 1) Exits first: TP / SL / flatten clock / MODE=close. Sells only ever
  //    close a long position the venue says we own.
  const heldSymbols = new Set();
  for (const p of longs) {
    heldSymbols.add(p.symbol);
    const deribit = isDeribitSymbol(p.symbol);
    let reason = null;
    if (CLOSE_ONLY) reason = 'MODE=close';
    else if (!deribit && now >= FLATTEN_US_AT) reason = 'flatten clock (US)';
    else if (now >= FLATTEN_ALL_AT) reason = 'flatten clock';
    else {
      // Premium ratio now vs paid. Position mark is the bid for a long;
      // avg_cost is the per-unit premium paid. State entry estimate is
      // the fallback when either field is absent.
      let ratio = null;
      if (p.markPrice != null && p.avgCost != null && p.avgCost > 0) {
        const r = p.markPrice / p.avgCost;
        if (r > 0.02 && r < 50) ratio = r;
      }
      if (ratio == null && deribit && state.legs[p.symbol]?.unitPremium > 0) {
        try {
          const tick = await deribitTicker(p.symbol);
          if (tick.bid > 0) ratio = tick.bid / state.legs[p.symbol].unitPremium;
        } catch { /* no quote, no exit decision */ }
      }
      if (ratio != null && ratio >= TAKE_PROFIT) reason = `take-profit ratio ${ratio.toFixed(2)}`;
      else if (ratio != null && ratio <= STOP_LOSS) reason = `stop-loss ratio ${ratio.toFixed(2)}`;
    }
    if (!reason) continue;
    if (!deribit && !inSession && !CLOSE_ONLY) {
      log(`exit wanted for ${p.symbol} (${reason}) but NYSE closed; next session`);
      continue;
    }
    const step = deribit ? (p.symbol.startsWith('BTC') ? 0.01 : 0.1) : 1;
    try {
      await placeOrder(state, { symbol: p.symbol, side: 'sell', qty: p.qty, qtyStep: step, effect: 'close' });
      delete state.legs[p.symbol];
      heldSymbols.delete(p.symbol);
      if (!DRY) saveState(state);
    } catch (err) {
      log(`exit refused ${p.symbol}: ${err.message}`);
    }
  }

  if (CLOSE_ONLY || now >= FLATTEN_ALL_AT) {
    log('no new legs (close-only or past flatten clock)');
    return;
  }

  // 2) Entries: fill the basket, respecting caps computed from the real
  //    book plus what this pass has already planned.
  const openLegs = longs.filter((p) => heldSymbols.has(p.symbol)).length;
  let plannedPremium = exposure;
  let slots = MAX_LEGS - openLegs;
  // Reserve legs are replacements, not part of the opening basket: they
  // are considered only on a later pass (something already filled or is
  // held), when a TP/SL exit has freed a slot and the fill count still
  // needs help clearing the >=10 option-fill gate.
  const wantReserve = state.fills < 10;
  const plan = [
    ...US_LEGS.map((l) => ({ venue: 'us', ...l })),
    ...DERIBIT_LEGS.map((l) => ({ venue: 'deribit', ...l })),
    ...(wantReserve ? RESERVE_LEGS : []),
  ];
  const alreadyLegged = new Set([
    ...longs.map((p) => p.symbol),
    ...Object.keys(state.legs),
  ]);

  for (const leg of plan) {
    if (slots <= 0) break;
    if (leg.venue === 'us' && !inSession && !DRY) {
      log(`skip US ${leg.underlying} ${leg.type}: NYSE closed`);
      continue;
    }
    // One leg per (venue, underlying, type) slot in the basket.
    const slotKey = `${leg.venue}:${leg.underlying}:${leg.type}:${leg.moneyness}`;
    if (state.legs[slotKey]) continue;
    let candidates;
    try {
      candidates = leg.venue === 'us' ? await planUsCandidates(leg, equity, now, inSession)
        : [await planDeribitLeg(leg, equity)].filter(Boolean);
    } catch (err) {
      log(`plan failed ${slotKey}: ${err.message}`);
      continue;
    }
    if (!candidates.length) {
      log(`no viable contract for ${slotKey}`);
      continue;
    }
    for (const planned of candidates) {
      if (alreadyLegged.has(planned.symbol)) { log(`already hold ${planned.symbol}; skip`); continue; }
      if (plannedPremium + planned.estPremium > equity * BOOK_PREMIUM_FRAC) {
        log(`book premium cap: skip ${planned.symbol} est $${planned.estPremium.toFixed(0)}`);
        continue;
      }
      log(`plan ${planned.venue} buy ${qtyText(planned.qty, planned.qtyStep)} ${planned.symbol} expiry=${planned.expiry} strike=${planned.strike} estPremium=$${planned.estPremium.toFixed(0)} (${(100 * planned.estPremium / equity).toFixed(2)}% eq) tradable=${planned.tradable} ${planned.note}`);
      if (leg.venue === 'us' && !inSession) {
        log('  (NYSE closed: would place next session)');
        plannedPremium += planned.estPremium;
        slots -= 1;
        break;
      }
      try {
        const res = await placeOrder(state, {
          symbol: planned.symbol, side: 'buy', qty: planned.qty, qtyStep: planned.qtyStep, effect: 'open',
        });
        if (res.rejected) { log(`rejected ${planned.symbol}; trying next candidate`); continue; }
        state.legs[slotKey] = { symbol: planned.symbol, unitPremium: planned.estUnitPremium, qty: planned.qty, at: new Date(now).toISOString() };
        state.legs[planned.symbol] = state.legs[slotKey];
        if (!DRY) saveState(state);
        plannedPremium += planned.estPremium;
        slots -= 1;
        break;
      } catch (err) {
        log(`entry refused ${planned.symbol}: ${err.message}`);
      }
    }
  }
  log(`pass done. plannedPremium=$${plannedPremium.toFixed(0)} (${(100 * plannedPremium / equity).toFixed(2)}% eq) fills=${state.fills}`);
}

if (process.argv[1]?.endsWith('bot.mjs')) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
