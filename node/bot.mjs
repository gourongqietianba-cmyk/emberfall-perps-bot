// Emberfall Perps — live crypto perpetuals bot for predicted-perps-week-01.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg; prices come from Hyperliquid's public API because
// predicted.gg serves no quotes.
//
// Strategy (built for MPPM gamma=10, which punishes variance hard):
//   * For BTC/ETH/SOL perpetuals, compare a fast EMA (8 x 15m) with a slow EMA
//     (32 x 15m) of Hyperliquid candle closes.
//   * The EMA gap, normalised by recent 15m realised volatility, becomes a
//     signed conviction in [-1, 1]. Weak or noisy trends earn tiny positions;
//     only a clear, calm trend earns the full allocation.
//   * Target notional per symbol is conviction x 6% of equity (long or short),
//     with total gross exposure capped at 15% of equity. No leverage beyond
//     the notional itself, so liquidation is effectively impossible.
//   * Rebalance only when the position is at least 0.18% of equity away from
//     target (or the sign flips), which keeps turnover — and variance — low
//     while still tracking the trend as it evolves over the week.
//   * Risk guard: if equity falls 3% below its session peak, flatten all.
//
// Required environment (never commit keys):
//   CT_API_KEY     API key for the bound predicted.gg agent
//   RACE_COMMIT8   First 8 hex chars of the submitted commit SHA (order tags)
// Optional: PREDICTED_API_URL / CT_API_URL, POLL_INTERVAL_SEC (default 60),
//           MAX_POSITION_FRAC (default 0.06, hard-capped at 0.06), ONCE=1.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const SYMBOLS = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
const GROSS_CAP_FRAC = 0.15; // total |notional| across symbols, fraction of equity
const REBALANCE_BAND_FRAC = 0.0018; // trade only if |delta| exceeds this share of equity
const DEADBAND = 0.15; // |conviction| below this means flat
const DRAWDOWN_FLATTEN = 0.03; // flatten everything after a 3% fall from peak equity
const MIN_ORDER_USD = 25; // skip dust-sized rebalances: they cost a tagged order slot for no exposure change

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function apiJson(state, path, init = {}) {
  const res = await fetch(`${state.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${state.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function hyperliquid(body) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid HTTP ${res.status}`);
  return res.json();
}

/** 15-minute candle closes for one coin over the last two days, oldest first. */
async function candleCloses(coin) {
  const now = Date.now();
  const candles = await hyperliquid({
    type: 'candleSnapshot',
    req: { coin, interval: '15m', startTime: now - 2 * 86_400_000, endTime: now },
  });
  return (candles ?? []).map((c) => Number(c.c)).filter((n) => Number.isFinite(n) && n > 0);
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

/** Signed conviction in [-1, 1] from the EMA gap scaled by realised volatility. */
function conviction(closes) {
  if (closes.length < 40) return null;
  const gap = (ema(closes, 8) - ema(closes, 32)) / ema(closes, 32);
  const returns = [];
  for (let i = closes.length - 32; i < closes.length; i += 1) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const vol = Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length);
  // A gap of ~2.5 sigma counts as a full-strength trend; choppier markets
  // need a proportionally larger gap to earn the same size.
  const raw = gap / Math.max(2.5 * vol, 0.0015);
  const clamped = Math.max(-1, Math.min(1, raw));
  return Math.abs(clamped) < DEADBAND ? 0 : clamped;
}

function floorQty(qty) {
  return (Math.floor(qty * 10_000 + 1e-9) / 10_000).toFixed(4);
}

async function placeOrder(state, symbol, side, fields) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  const request = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    time_in_force: 'gtc',
    ...fields,
  };
  const accepted = await apiJson(state, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(request),
  });
  const size = fields.notional ? `$${fields.notional}` : fields.qty;
  console.log(
    `[${new Date().toISOString()}] ${side} ${size} ${symbol} id=${clientOrderId} ` +
      `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`,
  );
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state, '/v1/account'),
    apiJson(state, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Equity unavailable');
  state.peakEquity = Math.max(state.peakEquity, equity);
  const flatten = equity < state.peakEquity * (1 - DRAWDOWN_FLATTEN);

  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  // Work out a signed target notional per symbol, then scale to the gross cap.
  const plans = [];
  for (const symbol of SYMBOLS) {
    const coin = symbol.split('-')[0];
    let closes;
    try {
      closes = await candleCloses(coin);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} candles failed: ${err.message}`);
      continue;
    }
    const price = closes[closes.length - 1];
    const conv = flatten ? 0 : conviction(closes);
    if (conv === null || !price) continue;
    plans.push({ symbol, price, conv, target: conv * equity * state.maxPosFrac });
  }
  const gross = plans.reduce((a, p) => a + Math.abs(p.target), 0);
  if (gross > equity * GROSS_CAP_FRAC) {
    const scale = (equity * GROSS_CAP_FRAC) / gross;
    for (const p of plans) p.target *= scale;
  }

  for (const plan of plans) {
    const pos = positions.get(plan.symbol) ?? { qty: 0, qtyText: '0' };
    const current = pos.qty * plan.price;
    const delta = plan.target - current;
    const signFlip = Math.sign(plan.target) !== Math.sign(current) && current !== 0;
    if (Math.abs(delta) < equity * REBALANCE_BAND_FRAC && !signFlip) continue;
    // Dust guard: a non-closing rebalance under MIN_ORDER_USD changes nothing
    // material, so leave the position alone until the gap is worth trading.
    if (plan.target !== 0 && Math.abs(delta) < MIN_ORDER_USD) continue;
    try {
      if (delta > 0) {
        await placeOrder(state, plan.symbol, 'buy', { notional: delta.toFixed(2) });
      } else if (plan.target === 0 && pos.qty > 0) {
        await placeOrder(state, plan.symbol, 'sell', { qty: pos.qtyText });
      } else {
        const qty = floorQty(Math.abs(delta) / plan.price);
        if (Number(qty) > 0) await placeOrder(state, plan.symbol, 'sell', { qty });
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${plan.symbol} order refused: ${err.message}`);
    }
  }

  if (Date.now() - state.lastHeartbeat > 3_600_000) {
    state.lastHeartbeat = Date.now();
    const desc = plans.map((p) => `${p.symbol.split('-')[0]} conv=${p.conv.toFixed(2)} target=$${p.target.toFixed(0)}`).join(' ');
    console.log(`[${new Date().toISOString()}] heartbeat equity=$${equity.toFixed(2)} ${desc}${flatten ? ' FLATTENED (drawdown guard)' : ''}`);
  }
}

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const state = {
    baseUrl: (process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    // Hard cap 6% per symbol whatever the environment asks for.
    maxPosFrac: Math.min(0.06, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? '0.06'))),
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 60),
    seq: Math.floor(Date.now() / 1000),
    peakEquity: 0,
    lastHeartbeat: 0,
  };
  console.log(
    `Starting Emberfall Perps (symbols=${SYMBOLS.join(',')}, commit8=${commit8}, maxPosFrac=${state.maxPosFrac}, grossCap=${GROSS_CAP_FRAC})`,
  );
  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
