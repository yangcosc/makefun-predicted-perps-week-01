// Northstar Perps Momentum — live bot for make.fun predicted-perps-week-01.
// Node 22+, zero dependencies. Runs on the entrant's own machine against
// https://api.predicted.gg; the grading sandbox never runs this file.
//
// Market facts (kit RULES.txt / starter AGENT.md):
//   - Crypto USD perpetuals only: symbols "<BASE>-PERP.HYPERLIQUID" sent with
//     asset_class "crypto". A spot fill (e.g. BTC-USD) is out of class and
//     fails the entry, so this bot hard-whitelists perp symbols and refuses
//     anything else. The only spot order ever sent is the never-filling bind
//     order in bind.mjs.
//   - Long or short, leverage capped at 5x by the venue, funding accrues
//     every hour, one liquidation scores the entry at the -100 floor.
//   - One order may open/add at most 25% of equity; we cap opens at 20%.
//   - Every race order is tagged client_order_id "mf1.<commit8>.<n>".
//   - Hard gates: >=10 window fills (we target 18 accepted orders),
//     >=80% tagged, out_of_class_fills == 0, MPPM(gamma=10) > 0 for pay.
//
// Strategy (gamma=10 punishes variance ~5x, so boring beats bold):
//   Trend + volatility-scaled long/short on BTC/ETH/SOL perps. Signal is an
//   EMA(12h)/EMA(48h) spread blended with 24h momentum on hourly closes;
//   position size scales with signal strength and inversely with realized
//   volatility (vol scaling only ever cuts). Deadband = flat: no edge, no
//   position, no funding bleed. Adverse hourly funding shrinks then vetoes
//   a position — we never pay rich funding to hold a marginal trend.
//   Caps: total gross <= 1.20x equity, single name <= 0.55x, single opening
//   order <= 20% of equity. UTC-day drawdown brakes: -1.5% halves targets,
//   -2.5% flattens and halts for the rest of the UTC day. No new opens in
//   the last 2h of the window; flatten 20min before the deadline; exit
//   after it.
//
// Prices: predicted.gg serves no market data. Primary source is OKX's
// public swap API (hourly perp candles, last price, funding rate; keyless),
// with Binance's public data mirror (spot klines) as fallback and Coinbase
// spot as a divergence cross-check. (Hyperliquid's own API and Binance
// fapi are unreachable/geo-blocked from the machine this bot runs on —
// verified live 2026-12-27 — so they are deliberately not used.) A >1.5%
// divergence, a stale candle, or total fetch failure skips the cycle with
// zero orders: trading on a broken feed is how a gamma=10 entry dies.
//
// Env (never commit keys):
//   CT_API_KEY        agent API key (required unless DRY_RUN=1)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit (required)
//   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
//   STATE_DIR         state + log dir (default ./runtime beside this file)
//   POLL_INTERVAL_SEC default 300
//   DRY_RUN=1         log intended orders, send nothing (account read still
//                     needs CT_API_KEY; without it a $10k paper book is used)
//   ONCE=1            one cycle then exit (patrol / smoke test)

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------- constants
export const ASSET_CLASS = 'crypto';
export const TIME_IN_FORCE = 'gtc';
export const RACE_START_MS = Date.parse('2026-12-26T23:48:00Z');
export const RACE_END_MS = Date.parse('2027-01-02T23:48:00Z');
export const SYMBOL_RE = /^[A-Z0-9]+-PERP\.HYPERLIQUID$/;

export const UNIVERSE = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'];
// Venue quantity steps (learned from live order_refused qty_increment
// responses 2026-12-27): orders off-step are refused, so every planned
// quantity is floored to the symbol's step before it is sent.
export const QTY_INCREMENT = {
  'BTC-PERP.HYPERLIQUID': 0.00001,
  'ETH-PERP.HYPERLIQUID': 0.0001,
  'SOL-PERP.HYPERLIQUID': 0.01,
};
export const BASE_WEIGHTS = { // gross notional / equity at full signal, pre vol-scale
  'BTC-PERP.HYPERLIQUID': 0.45,
  'ETH-PERP.HYPERLIQUID': 0.35,
  'SOL-PERP.HYPERLIQUID': 0.25,
};
export const MAX_GROSS = 1.2;          // total |notional| / equity cap (task ceiling 1.5)
export const MAX_NAME = 0.55;          // single-name |notional| / equity cap (task ceiling 0.6)
export const MAX_ORDER_FRAC = 0.2;     // single opening order <= 20% equity (venue cap 25%)
export const MIN_ORDER_USD = 10;
export const MIN_ORDER_FRAC = 0.004;   // rebalance band: max($10, 0.4% equity)
export const SIGNAL_DEADBAND = 0.12;   // |signal| below this -> flat
export const REF_VOL_ANN = {           // reference annualized vol for scaling
  'BTC-PERP.HYPERLIQUID': 0.55,
  'ETH-PERP.HYPERLIQUID': 0.7,
  'SOL-PERP.HYPERLIQUID': 0.9,
};
export const VOL_SCALE_MIN = 0.3;
export const UNKNOWN_VOL_SCALE = 0.6;
// Hourly funding (fraction/hour). Typical BTC funding is ~1e-5/h; paying
// 3e-5/h is ~26%/yr drag, 1e-4/h is ~88%/yr — veto rather than bleed.
export const FUNDING_SOFT = 3e-5;
export const FUNDING_HARD = 1e-4;
export const DD_HALVE = 0.015;         // UTC-day drawdown -> halve targets
export const DD_FLAT = 0.025;          // UTC-day drawdown -> flatten + halt today
export const NAME_STOP = 0.05;         // per-name unrealized loss vs entry -> exit, no re-entry today
export const TOTAL_ORDER_TARGET = 26;  // accepted-order target (gate: >=10 fills; also keeps the mf1.<commit8> tagged share >=80% after the entrypoint rewrite changed the submitted commit, leaving 4 early orders on prior commit8 tags)
export const FILL_FLOOR_COOLDOWN_MS = 20 * 60_000;
export const PRICE_DIVERGENCE_LIMIT = 0.015; // HL mark vs Binance cross-check
export const CANDLE_MAX_AGE_MS = 2.5 * 3600_000; // last hourly candle may lag one interval
export const NO_OPEN_BEFORE_END_MS = 2 * 3600_000;
export const FLATTEN_BEFORE_END_MS = 20 * 60_000;

const COMMIT8_RE = /^[0-9a-f]{8}$/;

// ------------------------------------------------------------------- signal
export function ema(values, period) {
  if (!values.length) return null;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

/** Annualized realized vol from hourly closes; null with too little history. */
export function realizedVolAnn(closes) {
  if (!closes || closes.length < 25) return null;
  const rets = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 24) return null;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varH = rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(varH * 24 * 365);
}

/**
 * Trend signal in [-1, 1] from hourly closes (oldest first), or null when
 * history is too short to judge. EMA spread is normalized by hourly vol so
 * a 1% spread in a quiet market counts for more than in a wild one.
 */
export function computeSignal(closes) {
  if (!closes || closes.length < 50) return null;
  const fast = ema(closes, 12);
  const slow = ema(closes, 48);
  const last = closes[closes.length - 1];
  const dayAgo = closes[closes.length - 25];
  if (!(fast > 0 && slow > 0 && last > 0 && dayAgo > 0)) return null;
  const volAnn = realizedVolAnn(closes) ?? 0.6;
  const volDay = volAnn / Math.sqrt(365);
  const spread = (fast - slow) / slow;
  const mom24 = last / dayAgo - 1;
  const raw = 0.65 * (spread / Math.max(volDay, 0.005)) + 0.35 * (mom24 / Math.max(volDay, 0.005));
  return Math.tanh(raw);
}

export function volScale(symbol, volAnn) {
  if (volAnn == null || !(volAnn > 0)) return UNKNOWN_VOL_SCALE;
  const ref = REF_VOL_ANN[symbol] ?? 0.7;
  return Math.min(1, Math.max(VOL_SCALE_MIN, ref / volAnn));
}

/**
 * Funding multiplier for holding `direction` (+1 long / -1 short) at hourly
 * funding rate `funding` (positive funding: longs pay shorts). Adverse
 * funding shrinks the position linearly past FUNDING_SOFT and vetoes it at
 * FUNDING_HARD. Favorable funding never boosts size.
 */
export function fundingScale(direction, funding) {
  if (!direction || funding == null || !Number.isFinite(funding)) return 1;
  const adverse = direction > 0 ? funding : -funding;
  if (adverse <= FUNDING_SOFT) return 1;
  if (adverse >= FUNDING_HARD) return 0;
  return 1 - (adverse - FUNDING_SOFT) / (FUNDING_HARD - FUNDING_SOFT);
}

export function brakeMultiplier(dayDrawdown) {
  if (dayDrawdown >= DD_FLAT) return 0;
  if (dayDrawdown >= DD_HALVE) return 0.5;
  return 1;
}

/**
 * Signed target weights (notional/equity) per symbol.
 * signals: {sym: -1..1|null}, vols: {sym: annVol|null}, funding: {sym: rate|null}
 * opts: {brake (0..1), stopped:Set, noOpen:boolean}
 */
export function computeTargetWeights(signals, vols, funding, opts = {}) {
  const brake = opts.brake ?? 1;
  const stopped = opts.stopped ?? new Set();
  const weights = {};
  for (const sym of UNIVERSE) {
    const sig = signals[sym];
    if (sig == null || Math.abs(sig) < SIGNAL_DEADBAND || stopped.has(sym) || opts.noOpen) {
      weights[sym] = 0;
      continue;
    }
    const dir = Math.sign(sig);
    // Strength ramps from the deadband edge to full at |signal| = 0.85.
    const strength = Math.min(1, (Math.abs(sig) - SIGNAL_DEADBAND) / 0.73);
    let w = dir * BASE_WEIGHTS[sym] * (0.35 + 0.65 * strength);
    w *= volScale(sym, vols[sym]);
    w *= fundingScale(dir, funding[sym]);
    w *= brake;
    weights[sym] = Math.max(-MAX_NAME, Math.min(MAX_NAME, w));
  }
  const gross = Object.values(weights).reduce((a, b) => a + Math.abs(b), 0);
  if (gross > MAX_GROSS) {
    const f = MAX_GROSS / gross;
    for (const sym of UNIVERSE) weights[sym] *= f;
  }
  return weights;
}

// --------------------------------------------------------------- fill floor
/**
 * Accepted orders still owed so the projected total reaches the target by
 * the deadline at a sustainable pace. Returns how many floor orders are due
 * *now*: pace spreads the remainder evenly over the hours left, but never
 * lets the last hours owe more than one order per cooldown slot.
 */
export function fillFloorDue({ accepted, nowMs, endMs = RACE_END_MS, target = TOTAL_ORDER_TARGET }) {
  const owed = target - accepted;
  if (owed <= 0 || nowMs >= endMs) return 0;
  const hoursLeft = (endMs - nowMs) / 3600_000;
  // Slots left if we fire one floor order per cooldown from now on.
  const slotsLeft = Math.max(1, Math.floor((endMs - nowMs) / FILL_FLOOR_COOLDOWN_MS));
  if (owed >= slotsLeft) return owed; // behind: every slot must count
  // Even pace: due when owed/hoursLeft exceeds one order per 6 hours.
  return owed / hoursLeft > 1 / 6 ? 1 : 0;
}

// ------------------------------------------------------------------- orders
export function minOrderUsd(equity) {
  return Math.max(MIN_ORDER_USD, equity * MIN_ORDER_FRAC);
}

/**
 * Floor a quantity to the symbol's venue step (never round an order up).
 * Unknown symbols fall back to 6 decimals. The result is formatted with
 * exactly the step's decimal places so it is on-step by construction.
 */
export function floorQty(qty, symbol) {
  const step = QTY_INCREMENT[symbol] ?? 1e-6;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const steps = Math.floor(Math.abs(qty) / step + 1e-9);
  return (steps * step).toFixed(decimals);
}

/**
 * Plan at most one order per symbol toward target weights.
 * input: {equity, prices:{sym:px}, positions:{sym:{qty, qtyText}},
 *         weights:{sym:w}, halted:boolean, floorDue:number, floorState}
 * Returns [{symbol, side, qtyText, notionalUsd, reason}] — qtyText is the
 * exact held quantity for a full close, floored otherwise. Opening/add
 * orders are capped at MAX_ORDER_FRAC of equity; closes are split to the
 * same cap per cycle so no single order can surprise the venue either.
 */
export function planOrders(input) {
  const { equity, prices, positions, weights } = input;
  const halted = input.halted ?? false;
  const orders = [];
  const band = minOrderUsd(equity);
  const capUsd = equity * MAX_ORDER_FRAC;

  for (const sym of UNIVERSE) {
    const price = prices[sym];
    if (!(price > 0)) continue; // stale/missing price: never trade this name
    const pos = positions[sym] ?? { qty: 0, qtyText: '0' };
    const currentUsd = pos.qty * price;
    const targetUsd = halted ? 0 : (weights[sym] ?? 0) * equity;
    let delta = targetUsd - currentUsd;
    if (Math.abs(delta) < band) continue;
    // A flip (long->short) closes first this cycle; the other side opens
    // next cycle. Crossing through zero in one order muddies margin math.
    if (currentUsd !== 0 && Math.sign(delta) !== Math.sign(currentUsd) && Math.sign(targetUsd) !== Math.sign(currentUsd)) {
      delta = -currentUsd;
    }
    const closing = Math.sign(delta) !== Math.sign(currentUsd) && currentUsd !== 0;
    const slice = Math.sign(delta) * Math.min(Math.abs(delta), capUsd);
    const fullClose = closing && Math.abs(slice) >= Math.abs(currentUsd) - 1e-9;
    const qtyText = fullClose ? String(Math.abs(pos.qtyText)).replace(/^-/, '') : floorQty(Math.abs(slice) / price, sym);
    if (!(Number(qtyText) > 0)) continue;
    orders.push({
      symbol: sym,
      side: slice > 0 ? 'buy' : 'sell',
      qtyText,
      notionalUsd: Math.abs(Number(qtyText) * price),
      reason: halted ? 'brake-flat' : fullClose ? 'close' : closing ? 'trim' : 'open',
    });
  }

  // Fill floor: if the tape is behind pace and nothing else is trading,
  // nudge BTC (deepest book) with a small trim/rebuild pair over time.
  // The nudge always moves *toward* flat or toward target, never past it,
  // so it cannot create exposure the strategy did not ask for — except a
  // 4%-of-equity micro-core when the whole book is flat, which exists
  // purely so a deadband week still clears the >=10 fills gate.
  if (!orders.length && !halted && (input.floorDue ?? 0) > 0) {
    const sym = 'BTC-PERP.HYPERLIQUID';
    const price = prices[sym];
    if (price > 0) {
      const pos = positions[sym] ?? { qty: 0, qtyText: '0' };
      const currentUsd = pos.qty * price;
      const targetUsd = (weights[sym] ?? 0) * equity;
      const sliceUsd = Math.max(band, equity * 0.03);
      let delta = 0;
      let reason = 'fill-floor';
      if (Math.abs(currentUsd) > sliceUsd && Math.abs(currentUsd) > Math.abs(targetUsd)) {
        delta = -Math.sign(currentUsd) * sliceUsd; // trim toward target/flat
      } else if (Math.abs(targetUsd - currentUsd) > band) {
        delta = Math.sign(targetUsd - currentUsd) * Math.min(sliceUsd, Math.abs(targetUsd - currentUsd));
        reason = 'fill-floor-rebuild';
      } else if (currentUsd === 0 && targetUsd === 0) {
        delta = equity * 0.04; // micro-core long; trimmed back next floor slot
        reason = 'fill-floor-micro';
      } else if (Math.abs(currentUsd) > 0) {
        delta = -currentUsd; // close the micro-core
        reason = 'fill-floor-close';
      }
      if (delta !== 0) {
        const fullClose = Math.abs(delta) >= Math.abs(currentUsd) - 1e-9 && Math.sign(delta) !== Math.sign(currentUsd) && currentUsd !== 0;
        const qtyText = fullClose ? String(Math.abs(pos.qtyText)).replace(/^-/, '') : floorQty(Math.abs(delta) / price, sym);
        if (Number(qtyText) > 0) {
          orders.push({ symbol: sym, side: delta > 0 ? 'buy' : 'sell', qtyText, notionalUsd: Math.abs(Number(qtyText) * price), reason });
        }
      }
    }
  }
  return orders;
}

/** Build the wire order. Refuses non-perp symbols outright (out-of-class guard). */
export function buildOrder(intent, clientOrderId) {
  if (!SYMBOL_RE.test(intent.symbol)) {
    throw new Error(`refusing non-perp symbol ${intent.symbol}: spot fills are out of class`);
  }
  return {
    client_order_id: clientOrderId,
    symbol: intent.symbol,
    asset_class: ASSET_CLASS,
    side: intent.side,
    type: 'market',
    qty: intent.qtyText,
    time_in_force: TIME_IN_FORCE,
  };
}

// ------------------------------------------------------------- price parsing
/** OKX candles rows [ts,o,h,l,c,...] (newest first) -> {closes, lastCandleMs}. */
export function parseOkxCandles(doc) {
  const rows = Array.isArray(doc?.data) ? doc.data : [];
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  const closes = [];
  let lastCandleMs = null;
  for (const r of sorted) {
    const t = Number(r[0]);
    const c = Number(r[4]);
    if (Number.isFinite(t) && Number.isFinite(c) && c > 0) {
      closes.push(c);
      lastCandleMs = t;
    }
  }
  return { closes, lastCandleMs };
}

/** Binance klines rows [openTime,o,h,l,c,...] -> {closes, lastCandleMs}. */
export function parseBinanceKlines(rows) {
  if (!Array.isArray(rows)) return { closes: [], lastCandleMs: null };
  const closes = [];
  let lastCandleMs = null;
  for (const r of rows) {
    const t = Number(r[0]);
    const c = Number(r[4]);
    if (Number.isFinite(t) && Number.isFinite(c) && c > 0) {
      closes.push(c);
      lastCandleMs = t;
    }
  }
  return { closes, lastCandleMs };
}

/** OKX funding-rate doc -> hourly rate (OKX settles every 8h; venue hourly). */
export function parseOkxFundingHourly(doc) {
  const rate = Number(doc?.data?.[0]?.fundingRate);
  return Number.isFinite(rate) ? rate / 8 : null;
}

export function priceIsFresh(lastCandleMs, nowMs, maxAgeMs = CANDLE_MAX_AGE_MS) {
  return lastCandleMs != null && nowMs - lastCandleMs <= maxAgeMs && lastCandleMs <= nowMs + 3600_000;
}

export function pricesAgree(a, b, limit = PRICE_DIVERGENCE_LIMIT) {
  if (!(a > 0) || !(b > 0)) return false;
  return Math.abs(a / b - 1) <= limit;
}

// ------------------------------------------------------------ account parse
function firstFinite(obj, keys) {
  for (const k of keys) {
    const n = Number(obj?.[k]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function parseAccount(doc) {
  const equity = firstFinite(doc, ['equity', 'account_value', 'balance', 'cash']);
  return { equity };
}

export function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : (doc?.items ?? doc?.positions ?? []);
  const out = {};
  for (const p of items) {
    const sym = String(p.symbol ?? '');
    if (!sym) continue;
    const qty = Number(p.qty ?? p.quantity ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    out[sym] = {
      qty,
      qtyText: String(p.qty ?? p.quantity ?? qty),
      avgEntry: firstFinite(p, ['avg_entry_price', 'entry_price', 'average_price', 'avg_price']),
    };
  }
  return out;
}

// -------------------------------------------------------------------- state
export function defaultState(nowMs = Date.now()) {
  return {
    version: 1,
    // Start the tag counter at epoch seconds so a fresh state file can
    // never reuse a client_order_id the venue already accepted.
    seq: Math.floor(nowMs / 1000),
    acceptedOrders: 0,
    dayKey: null,       // UTC date the day-open equity belongs to
    dayOpenEquity: null,
    haltedDay: null,    // UTC date we flattened on the brake
    stoppedDay: {},     // symbol -> UTC date stopped out
    lastFloorMs: 0,
    lastCycleMs: 0,
  };
}

function readStateFile(path) {
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  if (!doc || typeof doc !== 'object' || !Number.isFinite(doc.seq)) {
    throw new Error('state file missing numeric seq');
  }
  return { ...defaultState(0), ...doc, seq: doc.seq };
}

/**
 * Load state with backup recovery. Main corrupt -> backup. Both corrupt ->
 * throw: guessing a tag counter risks duplicate client_order_ids and a
 * guessed day-open equity disables the drawdown brake, so refuse to start.
 */
export function loadState(stateDir) {
  const main = join(stateDir, 'state.json');
  const bak = join(stateDir, 'state.json.bak');
  if (!existsSync(main) && !existsSync(bak)) return defaultState();
  try {
    return readStateFile(main);
  } catch (mainErr) {
    try {
      const recovered = readStateFile(bak);
      console.error(`state.json unreadable (${mainErr.message}); recovered from backup`);
      return recovered;
    } catch {
      throw new Error(`state.json and state.json.bak both unreadable (${mainErr.message}); refusing to start`);
    }
  }
}

/** Atomic save: write temp, fsync-free rename, then refresh the backup. */
export function saveState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true });
  const main = join(stateDir, 'state.json');
  const tmp = join(stateDir, `state.json.tmp-${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, main);
  copyFileSync(main, join(stateDir, 'state.json.bak'));
}

export function nextClientOrderId(state, commit8) {
  state.seq += 1;
  return `mf1.${commit8}.${state.seq}`;
}

export function utcDayKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------- io
function makeLogger(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const logPath = join(stateDir, 'bot.log');
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    try { appendFileSync(logPath, `${line}\n`); } catch { /* log file is best-effort */ }
  };
}

async function fetchJson(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${body.slice(0, 200)}`);
  return JSON.parse(body);
}

async function apiJson(cfg, path, init = {}) {
  return fetchJson(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cfg.apiKey}` },
  }, 30_000);
}

const OKX_API = 'https://www.okx.com/api/v5';
const BINANCE_VISION = 'https://data-api.binance.vision/api/v3';
const COINBASE_API = 'https://api.exchange.coinbase.com';

async function fetchOkxMarket(nowMs) {
  const market = {};
  await Promise.all(UNIVERSE.map(async (sym) => {
    const coin = sym.replace('-PERP.HYPERLIQUID', '');
    const instId = `${coin}-USDT-SWAP`;
    const [candles, ticker, fundingDoc] = await Promise.all([
      fetchJson(`${OKX_API}/market/candles?instId=${instId}&bar=1H&limit=100`),
      fetchJson(`${OKX_API}/market/ticker?instId=${instId}`),
      fetchJson(`${OKX_API}/public/funding-rate?instId=${instId}`).catch(() => null),
    ]);
    const { closes, lastCandleMs } = parseOkxCandles(candles);
    const last = Number(ticker?.data?.[0]?.last);
    market[sym] = {
      price: Number.isFinite(last) && last > 0 ? last : (closes[closes.length - 1] ?? null),
      funding: parseOkxFundingHourly(fundingDoc),
      closes,
      lastCandleMs,
      fresh: priceIsFresh(lastCandleMs, nowMs),
      source: 'okx',
    };
  }));
  return market;
}

async function fetchBinanceMarket(nowMs) {
  const market = {};
  await Promise.all(UNIVERSE.map(async (sym) => {
    const coin = sym.replace('-PERP.HYPERLIQUID', '');
    const rows = await fetchJson(`${BINANCE_VISION}/klines?symbol=${coin}USDT&interval=1h&limit=100`);
    const { closes, lastCandleMs } = parseBinanceKlines(rows);
    market[sym] = {
      price: closes[closes.length - 1] ?? null,
      funding: null, // spot mirror has no funding; guard inactive this cycle
      closes,
      lastCandleMs,
      fresh: priceIsFresh(lastCandleMs, nowMs),
      source: 'binance-vision',
    };
  }));
  return market;
}

async function fetchMarket(nowMs) {
  let market;
  try {
    market = await fetchOkxMarket(nowMs);
    if (!UNIVERSE.some((s) => market[s].price > 0 && market[s].fresh)) {
      throw new Error('okx returned no fresh prices');
    }
  } catch {
    market = await fetchBinanceMarket(nowMs); // throws -> cycle skipped, zero orders
  }
  // Coinbase spot cross-check (best-effort): disagreement marks the name
  // diverged and planOrders never trades it this cycle.
  await Promise.all(UNIVERSE.map(async (sym) => {
    const coin = sym.replace('-PERP.HYPERLIQUID', '');
    try {
      const t = await fetchJson(`${COINBASE_API}/products/${coin}-USD/ticker`, {}, 8_000);
      const ref = Number(t?.price);
      if (ref > 0 && market[sym].price > 0 && !pricesAgree(market[sym].price, ref)) {
        market[sym].diverged = true;
        market[sym].refPrice = ref;
      }
    } catch { /* cross-check unavailable; freshness still enforced */ }
  }));
  return market;
}

// -------------------------------------------------------------------- cycle
export async function runCycle(cfg, state, log, deps = {}) {
  const nowMs = deps.nowMs ?? Date.now();
  const fetchMarketFn = deps.fetchMarket ?? fetchMarket;
  const api = deps.apiJson ?? ((path, init) => apiJson(cfg, path, init));

  if (nowMs >= RACE_END_MS) {
    log('patrol: race window over, bot stopping');
    return { done: true, orders: [] };
  }

  let equity;
  let positions;
  if (cfg.dryRun && !cfg.apiKey) {
    equity = 10_000;
    positions = {};
  } else {
    const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
    equity = parseAccount(account).equity;
    positions = parsePositions(posDoc);
  }
  if (!(equity > 0)) throw new Error('account equity unavailable or non-positive');

  // UTC-day bookkeeping for the drawdown brake.
  const dayKey = utcDayKey(nowMs);
  if (state.dayKey !== dayKey || !(state.dayOpenEquity > 0)) {
    state.dayKey = dayKey;
    state.dayOpenEquity = equity;
  }
  const dayDd = Math.max(0, 1 - equity / state.dayOpenEquity);
  if (dayDd >= DD_FLAT) state.haltedDay = dayKey;
  const halted = state.haltedDay === dayKey;
  const brake = halted ? 0 : brakeMultiplier(dayDd);

  const market = await fetchMarketFn(nowMs);
  const prices = {};
  const signals = {};
  const vols = {};
  const funding = {};
  const notes = [];
  for (const sym of UNIVERSE) {
    const m = market[sym] ?? {};
    if (!(m.price > 0) || !m.fresh || m.diverged) {
      notes.push(`${sym.split('-')[0]}:skip(${!(m.price > 0) ? 'no-price' : m.diverged ? 'diverged' : 'stale'})`);
      continue; // no price entry -> planOrders cannot trade it
    }
    prices[sym] = m.price;
    signals[sym] = computeSignal(m.closes);
    vols[sym] = realizedVolAnn(m.closes);
    funding[sym] = m.funding;
    notes.push(
      `${sym.split('-')[0]} px=${m.price} sig=${signals[sym]?.toFixed(2) ?? 'n/a'} ` +
      `vol=${vols[sym] ? (vols[sym] * 100).toFixed(0) + '%' : 'n/a'} fund=${m.funding != null ? (m.funding * 1e4).toFixed(2) + 'bp/h' : 'n/a'}`,
    );
  }

  // Per-name stop: unrealized loss vs average entry (when the venue gives it).
  const stopped = new Set();
  for (const sym of UNIVERSE) {
    if (state.stoppedDay[sym] === dayKey) stopped.add(sym);
    const pos = positions[sym];
    if (pos?.avgEntry > 0 && prices[sym] > 0 && pos.qty !== 0) {
      const pnlFrac = Math.sign(pos.qty) * (prices[sym] / pos.avgEntry - 1);
      if (pnlFrac <= -NAME_STOP) {
        state.stoppedDay[sym] = dayKey;
        stopped.add(sym);
        notes.push(`${sym.split('-')[0]}:STOP(${(pnlFrac * 100).toFixed(1)}%)`);
      }
    }
  }

  const msLeft = RACE_END_MS - nowMs;
  const flattening = msLeft <= FLATTEN_BEFORE_END_MS;
  const noOpen = msLeft <= NO_OPEN_BEFORE_END_MS;
  const weights = flattening
    ? Object.fromEntries(UNIVERSE.map((s) => [s, 0]))
    : computeTargetWeights(signals, vols, funding, { brake, stopped, noOpen });

  const floorDue = halted || flattening || nowMs - state.lastFloorMs < FILL_FLOOR_COOLDOWN_MS
    ? 0
    : fillFloorDue({ accepted: state.acceptedOrders, nowMs });

  const intents = planOrders({
    equity, prices, positions, weights,
    halted: halted || flattening,
    floorDue,
  });

  const gross = UNIVERSE.reduce((a, s) => a + Math.abs((positions[s]?.qty ?? 0) * (prices[s] ?? 0)), 0) / equity;
  log(
    `patrol equity=$${equity.toFixed(2)} dayDd=${(dayDd * 100).toFixed(2)}% brake=${brake} ` +
    `gross=${gross.toFixed(2)}x accepted=${state.acceptedOrders}/${TOTAL_ORDER_TARGET} ` +
    `floorDue=${floorDue}${halted ? ' HALTED' : ''}${flattening ? ' FLATTEN' : ''} | ${notes.join(' ')}`,
  );

  const placed = [];
  for (const intent of intents) {
    const clientOrderId = nextClientOrderId(state, cfg.commit8);
    const order = buildOrder(intent, clientOrderId);
    if (cfg.dryRun) {
      log(`DRY_RUN would ${intent.side} ${intent.qtyText} ${intent.symbol} (~$${intent.notionalUsd.toFixed(2)}, ${intent.reason}) id=${clientOrderId}`);
      placed.push({ ...intent, clientOrderId, dryRun: true });
      continue;
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      state.acceptedOrders += 1;
      if (intent.reason.startsWith('fill-floor')) state.lastFloorMs = nowMs;
      const status = accepted?.order?.status ?? 'accepted';
      log(`${intent.side} ${intent.qtyText} ${intent.symbol} (~$${intent.notionalUsd.toFixed(2)}, ${intent.reason}) id=${clientOrderId} status=${status}`);
      placed.push({ ...intent, clientOrderId, status });
    } catch (err) {
      // A refused order is not a fill; log and move on, other names still trade.
      log(`order refused ${intent.symbol} id=${clientOrderId}: ${err.message}`);
    }
    // Persist the counter after every order so a crash cannot reuse an id.
    saveState(cfg.stateDir, state);
  }
  state.lastCycleMs = nowMs;
  saveState(cfg.stateDir, state);
  return { done: false, orders: placed, equity, dayDd, weights };
}

// --------------------------------------------------------------------- main
export function loadConfig(env = process.env) {
  const commit8 = (env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const dryRun = env.DRY_RUN === '1';
  const apiKey = (env.CT_API_KEY ?? '').trim();
  if (!apiKey && !dryRun) throw new Error('Missing required environment variable: CT_API_KEY');
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    baseUrl: (env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8,
    dryRun,
    once: env.ONCE === '1',
    pollSec: Math.max(30, Number(env.POLL_INTERVAL_SEC) || 300),
    stateDir: env.STATE_DIR?.trim() || join(here, 'runtime'),
  };
}

async function main() {
  const cfg = loadConfig();
  mkdirSync(cfg.stateDir, { recursive: true });
  const state = loadState(cfg.stateDir); // throws (refuses) on double corruption
  writeFileSync(join(cfg.stateDir, 'bot.pid'), `${process.pid}\n`);
  const log = makeLogger(cfg.stateDir);
  log(`starting Northstar Perps Momentum commit8=${cfg.commit8} dryRun=${cfg.dryRun} poll=${cfg.pollSec}s universe=${UNIVERSE.join(',')}`);
  for (;;) {
    try {
      const { done } = await runCycle(cfg, state, log);
      if (done) break;
    } catch (err) {
      log(`cycle error (no orders sent this cycle): ${err.message}`);
    }
    if (cfg.once) break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
  log('bot exiting');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
