// Mock tests for Northstar Perps Momentum. No network, no keys:
// runCycle is driven with injected account/market/API fakes.
// Run: node --test test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  UNIVERSE, MAX_GROSS, MAX_NAME, MAX_ORDER_FRAC, RACE_END_MS,
  computeSignal, realizedVolAnn, volScale, fundingScale, brakeMultiplier,
  computeTargetWeights, fillFloorDue, planOrders, buildOrder, floorQty,
  parseOkxCandles, parseBinanceKlines, parseOkxFundingHourly, priceIsFresh, pricesAgree,
  parseAccount, parsePositions, defaultState, loadState, saveState,
  nextClientOrderId, runCycle, loadConfig,
} from './bot.mjs';
import { computeBindNonce, buildBindOrder } from './bind.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BTC = 'BTC-PERP.HYPERLIQUID';
const ETH = 'ETH-PERP.HYPERLIQUID';
const SOL = 'SOL-PERP.HYPERLIQUID';
const tmp = () => mkdtempSync(join(tmpdir(), 'perps-test-'));
const ramp = (n, start, step) => Array.from({ length: n }, (_, i) => start * (1 + step) ** i);

// ------------------------------------------------------------------ signal
test('signal: steady uptrend positive, downtrend negative, flat near zero, short history null', () => {
  assert.ok(computeSignal(ramp(96, 100, 0.002)) > 0.3);
  assert.ok(computeSignal(ramp(96, 100, -0.002)) < -0.3);
  assert.ok(Math.abs(computeSignal(Array(96).fill(100))) < 0.01);
  assert.equal(computeSignal(ramp(30, 100, 0.002)), null);
});

test('realized vol and vol scale: wild market shrinks, never boosts', () => {
  const calm = ramp(96, 100, 0.0005);
  const wild = Array.from({ length: 96 }, (_, i) => 100 * (i % 2 ? 1.03 : 0.97));
  assert.ok(realizedVolAnn(wild) > realizedVolAnn(calm));
  assert.equal(realizedVolAnn([1, 2, 3]), null);
  assert.equal(volScale(BTC, 0.1), 1);            // calm: capped at 1, no boost
  assert.ok(volScale(BTC, 2.0) >= 0.3 && volScale(BTC, 2.0) < 0.35);
  assert.equal(volScale(BTC, null), 0.6);         // unknown vol: conservative
});

test('funding scale: adverse funding shrinks then vetoes, favorable never boosts', () => {
  assert.equal(fundingScale(1, 1e-5), 1);         // typical funding: fine
  assert.equal(fundingScale(1, 1e-4), 0);         // rich funding: long vetoed
  assert.equal(fundingScale(1, 2e-4), 0);
  const mid = fundingScale(1, 6.5e-5);
  assert.ok(mid > 0.4 && mid < 0.6);
  assert.equal(fundingScale(-1, 2e-4), 1);        // short collects rich funding
  assert.equal(fundingScale(-1, -2e-4), 0);       // short paying rich funding: vetoed
  assert.equal(fundingScale(1, null), 1);
});

// ------------------------------------------------------------------ sizing
test('target weights: caps hold at full signal, deadband is flat, shorts mirror longs', () => {
  const full = computeTargetWeights(
    { [BTC]: 1, [ETH]: 1, [SOL]: 1 }, { [BTC]: 0.4, [ETH]: 0.5, [SOL]: 0.6 },
    { [BTC]: 0, [ETH]: 0, [SOL]: 0 }, {},
  );
  const gross = Object.values(full).reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= MAX_GROSS + 1e-9, `gross ${gross}`);
  for (const s of UNIVERSE) assert.ok(Math.abs(full[s]) <= MAX_NAME + 1e-9);
  assert.ok(full[BTC] > full[ETH] && full[ETH] > full[SOL]);

  const dead = computeTargetWeights({ [BTC]: 0.05, [ETH]: -0.1, [SOL]: null }, {}, {}, {});
  assert.deepEqual(dead, { [BTC]: 0, [ETH]: 0, [SOL]: 0 });

  const short = computeTargetWeights({ [BTC]: -1, [ETH]: 0, [SOL]: 0 }, { [BTC]: 0.4 }, { [BTC]: 0 }, {});
  assert.ok(short[BTC] < -0.3);

  const richFunding = computeTargetWeights({ [BTC]: 1, [ETH]: 0, [SOL]: 0 }, { [BTC]: 0.4 }, { [BTC]: 2e-4 }, {});
  assert.equal(richFunding[BTC], 0);
});

test('brake multiplier thresholds (1.5% halve, 2.5% flat)', () => {
  assert.equal(brakeMultiplier(0), 1);
  assert.equal(brakeMultiplier(0.0149), 1);
  assert.equal(brakeMultiplier(0.015), 0.5);
  assert.equal(brakeMultiplier(0.0249), 0.5);
  assert.equal(brakeMultiplier(0.025), 0);
  const halved = computeTargetWeights({ [BTC]: 1, [ETH]: 0, [SOL]: 0 }, { [BTC]: 0.4 }, { [BTC]: 0 }, { brake: 0.5 });
  const full = computeTargetWeights({ [BTC]: 1, [ETH]: 0, [SOL]: 0 }, { [BTC]: 0.4 }, { [BTC]: 0 }, {});
  assert.ok(Math.abs(halved[BTC] * 2 - full[BTC]) < 1e-9);
});

// ------------------------------------------------------------------ orders
const PRICES = { [BTC]: 100_000, [ETH]: 3_000, [SOL]: 200 };

test('planOrders: opening order capped at 20% equity, tagged perp market order', () => {
  const orders = planOrders({
    equity: 10_000, prices: PRICES, positions: {},
    weights: { [BTC]: 0.55, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.ok(orders[0].notionalUsd <= 10_000 * MAX_ORDER_FRAC + 1);
  const wire = buildOrder(orders[0], 'mf1.deadbeef.123');
  assert.equal(wire.asset_class, 'crypto');
  assert.equal(wire.symbol, BTC);
  assert.equal(wire.client_order_id, 'mf1.deadbeef.123');
  assert.equal(wire.type, 'market');
  assert.equal(wire.time_in_force, 'gtc');
});

test('planOrders: short open sells, flip closes first, full close sends exact qty', () => {
  const short = planOrders({
    equity: 10_000, prices: PRICES, positions: {},
    weights: { [BTC]: -0.4, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(short[0].side, 'sell');

  const held = { [BTC]: { qty: 0.012345, qtyText: '0.012345' } };
  const flip = planOrders({
    equity: 10_000, prices: PRICES, positions: held,
    weights: { [BTC]: -0.4, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(flip[0].side, 'sell');
  assert.equal(flip[0].qtyText, '0.012345'); // exact close, not floored, no overshoot into short
  assert.equal(flip[0].reason, 'close');

  const trim = planOrders({
    equity: 10_000, prices: PRICES, positions: held,
    weights: { [BTC]: 0.05, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(trim[0].side, 'sell');
  assert.ok(Number(trim[0].qtyText) < 0.012345);
  assert.equal(trim[0].reason, 'trim');
});

test('planOrders: inside band no churn; missing price never trades; spot refused', () => {
  const none = planOrders({
    equity: 10_000, prices: PRICES,
    positions: { [BTC]: { qty: 0.01, qtyText: '0.01' } },
    weights: { [BTC]: 0.101, [ETH]: 0, [SOL]: 0 },
  });
  assert.equal(none.length, 0);

  const noPrice = planOrders({
    equity: 10_000, prices: { [ETH]: 3_000 }, positions: {},
    weights: { [BTC]: 0.5, [ETH]: 0.3, [SOL]: 0.2 },
  });
  assert.deepEqual(noPrice.map((o) => o.symbol), [ETH]);

  assert.throws(
    () => buildOrder({ symbol: 'BTC-USD', side: 'buy', qtyText: '0.1' }, 'mf1.deadbeef.1'),
    /non-perp/,
  );
  assert.equal(floorQty(0.123456789), '0.123456');
  assert.equal(floorQty(1.9999999), '1.999999');
});

test('planOrders: halted flattens everything held (split at cap), buys nothing', () => {
  const orders = planOrders({
    equity: 10_000, prices: PRICES,
    positions: { [BTC]: { qty: 0.01, qtyText: '0.01' }, [ETH]: { qty: -1, qtyText: '-1' } },
    weights: { [BTC]: 0.5, [ETH]: -0.3, [SOL]: 0.2 },
    halted: true,
  });
  assert.equal(orders.length, 2);
  assert.equal(orders.find((o) => o.symbol === BTC).side, 'sell');
  assert.equal(orders.find((o) => o.symbol === ETH).side, 'buy'); // cover short
  for (const o of orders) assert.ok(o.notionalUsd <= 10_000 * MAX_ORDER_FRAC + 1);
});

// --------------------------------------------------------------- fill floor
test('fill floor pacing: quiet when ahead, due when behind, urgent near deadline', () => {
  const day = 24 * 3600_000;
  assert.equal(fillFloorDue({ accepted: 26, nowMs: RACE_END_MS - 3 * day }), 0);
  assert.equal(fillFloorDue({ accepted: 8, nowMs: RACE_END_MS - 6 * day }), 0); // 18 owed over 6d = 1/8h pace, ok
  assert.equal(fillFloorDue({ accepted: 0, nowMs: RACE_END_MS - 6 * day }), 1); // 26 owed over 6d is behind pace
  assert.equal(fillFloorDue({ accepted: 0, nowMs: RACE_END_MS - 2 * day }), 1); // behind pace
  assert.ok(fillFloorDue({ accepted: 0, nowMs: RACE_END_MS - 3 * 3600_000 }) >= 9); // slots running out
  assert.equal(fillFloorDue({ accepted: 0, nowMs: RACE_END_MS + 1 }), 0);
});

test('fill floor orders: micro-core when flat, trim when overweight, off when not due', () => {
  const flat = planOrders({
    equity: 10_000, prices: PRICES, positions: {},
    weights: { [BTC]: 0, [ETH]: 0, [SOL]: 0 }, floorDue: 1,
  });
  assert.equal(flat.length, 1);
  assert.equal(flat[0].reason, 'fill-floor-micro');
  assert.ok(Math.abs(flat[0].notionalUsd - 400) < 1);

  // $30 residual sits inside the $40 rebalance band, so only the floor acts.
  const over = planOrders({
    equity: 10_000, prices: PRICES,
    positions: { [BTC]: { qty: 0.0003, qtyText: '0.0003' } },
    weights: { [BTC]: 0, [ETH]: 0, [SOL]: 0 }, floorDue: 1,
  });
  assert.equal(over[0].side, 'sell');
  assert.ok(over[0].reason.startsWith('fill-floor'));

  const off = planOrders({
    equity: 10_000, prices: PRICES, positions: {},
    weights: { [BTC]: 0, [ETH]: 0, [SOL]: 0 }, floorDue: 0,
  });
  assert.equal(off.length, 0);
});

// ------------------------------------------------------------- price guards
test('OKX/Binance parsing + freshness + divergence guards', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  // OKX rows are newest-first: [ts,o,h,l,c,...]
  const okx = parseOkxCandles({ data: [
    [String(now - 3600_000), '100', '102', '99', '101', '1', '1', '1', '0'],
    [String(now - 2 * 3600_000), '99', '101', '98', '100', '1', '1', '1', '1'],
    [String(now), '101', '101', '101', 'bad', '1', '1', '1', '0'],
  ] });
  assert.deepEqual(okx.closes, [100, 101]);
  assert.equal(priceIsFresh(okx.lastCandleMs, now), true);
  assert.equal(priceIsFresh(now - 5 * 3600_000, now), false);
  assert.equal(priceIsFresh(null, now), false);

  const bin = parseBinanceKlines([
    [now - 2 * 3600_000, '99', '101', '98', '100', '1'],
    [now - 3600_000, '100', '102', '99', '101.5', '1'],
  ]);
  assert.deepEqual(bin.closes, [100, 101.5]);

  // OKX funding settles 8h; bot guards on the hourly equivalent.
  assert.ok(Math.abs(parseOkxFundingHourly({ data: [{ fundingRate: '0.0008' }] }) - 1e-4) < 1e-12);
  assert.equal(parseOkxFundingHourly({ data: [] }), null);
  assert.equal(parseOkxFundingHourly(null), null);

  assert.equal(pricesAgree(100_000, 100_500), true);
  assert.equal(pricesAgree(100_000, 103_000), false);
  assert.equal(pricesAgree(100_000, 0), false);
});

test('account/positions parsing is defensive (signed qty kept)', () => {
  assert.equal(parseAccount({ equity: '12345.6' }).equity, 12345.6);
  assert.equal(parseAccount({}).equity, null);
  const pos = parsePositions({ items: [
    { symbol: BTC, qty: '-0.02', avg_entry_price: '99000' },
    { symbol: ETH, qty: '0' },
    { symbol: '', qty: '5' },
  ] });
  assert.equal(pos[BTC].qty, -0.02);
  assert.equal(pos[BTC].avgEntry, 99000);
  assert.equal(pos[ETH], undefined);
});

// -------------------------------------------------------------------- state
test('state: atomic save, counter persists, backup recovery, double corruption refuses', () => {
  const dir = tmp();
  const s = defaultState(Date.parse('2026-12-28T00:00:00Z'));
  const id1 = nextClientOrderId(s, 'deadbeef');
  assert.match(id1, /^mf1\.deadbeef\.\d+$/);
  s.acceptedOrders = 7;
  saveState(dir, s);
  const loaded = loadState(dir);
  assert.equal(loaded.acceptedOrders, 7);
  assert.notEqual(nextClientOrderId(loaded, 'deadbeef'), id1);

  writeFileSync(join(dir, 'state.json'), '{corrupt');
  const recovered = loadState(dir); // falls back to .bak
  assert.equal(recovered.acceptedOrders, 7);

  writeFileSync(join(dir, 'state.json.bak'), '{also corrupt');
  assert.throws(() => loadState(dir), /refusing to start/);
});

// --------------------------------------------------------------------- bind
test('bind nonce matches independently computed vectors', () => {
  // Vectors computed with Python hashlib+base64.b32encode, not this code.
  assert.equal(
    computeBindNonce('predicted-perps-week-01', 'acct_test123', 'agt_test456'),
    'mf1:mwbzl46vpnda7er57hfk7ug3rmnvzct5fcjuoe6i',
  );
  assert.equal(
    computeBindNonce('predicted-perps-week-01', 'makefun-acct-1', 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa'),
    'mf1:l7z3nna2iewzbe4q7etzl4u6saguahb6xuah4zip',
  );
  assert.match(computeBindNonce('s', 'a', 'b'), /^mf1:[a-z2-7]{40}$/);
});

test('bind order is the never-filling BTC-USD resting limit; --dry-run places nothing', () => {
  const order = buildBindOrder('mf1:' + 'a'.repeat(40));
  assert.deepEqual(order, {
    client_order_id: 'mf1:' + 'a'.repeat(40),
    symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit',
    qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
  });
  const out = execFileSync('node', [join(HERE, 'bind.mjs'), '--dry-run'], {
    env: {
      ...process.env,
      MAKEFUN_ACCOUNT_ID: 'acct_test123',
      PREDICTED_AGENT_ID: 'agt_test456',
      PREDICTED_AGENT_HANDLE: 'northstar-perps',
    },
    encoding: 'utf8',
  });
  const doc = JSON.parse(out);
  assert.equal(doc.dry_run, true);
  assert.equal(doc.nonce, 'mf1:mwbzl46vpnda7er57hfk7ug3rmnvzct5fcjuoe6i');
  assert.equal(doc.order.symbol, 'BTC-USD');
});

// ------------------------------------------------------------- cycle (mock)
function mockDeps({ equity = 10_000, positions = [], market, nowMs }) {
  const sent = [];
  return {
    sent,
    deps: {
      nowMs,
      fetchMarket: async () => market,
      apiJson: async (path, init = {}) => {
        if (path === '/v1/account') return { equity: String(equity) };
        if (path === '/v1/positions') return { items: positions };
        if (path === '/v1/orders') {
          const body = JSON.parse(init.body);
          sent.push(body);
          return { order: { status: 'filled', ...body }, receipt: { order_id: 'ord_x' } };
        }
        throw new Error(`unexpected path ${path}`);
      },
    },
  };
}

function freshMarket(nowMs, { trend = 0.002, funding = 1e-5 } = {}) {
  const mk = (base) => ({
    price: base * (1 + trend) ** 95,
    funding,
    closes: ramp(96, base, trend),
    lastCandleMs: nowMs - 1800_000,
    fresh: true,
  });
  return { [BTC]: mk(100_000), [ETH]: mk(3_000), [SOL]: mk(200) };
}

const CFG = () => ({
  baseUrl: 'https://api.predicted.gg', apiKey: 'test', commit8: 'deadbeef',
  dryRun: false, once: true, pollSec: 300, stateDir: tmp(),
});

test('cycle: uptrend opens tagged perp longs within caps, counter + accepted persist', async () => {
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const cfg = CFG();
  const state = defaultState(nowMs);
  const { sent, deps } = mockDeps({ market: freshMarket(nowMs), nowMs });
  const res = await runCycle(cfg, state, () => {}, deps);
  assert.ok(sent.length >= 1);
  for (const o of sent) {
    assert.match(o.client_order_id, /^mf1\.deadbeef\.\d+$/);
    assert.match(o.symbol, /-PERP\.HYPERLIQUID$/);
    assert.equal(o.asset_class, 'crypto');
    assert.ok(Number(o.qty) > 0);
  }
  const ids = new Set(sent.map((o) => o.client_order_id));
  assert.equal(ids.size, sent.length); // no duplicate tags
  assert.equal(state.acceptedOrders, sent.length);
  assert.equal(loadState(cfg.stateDir).acceptedOrders, sent.length);
  assert.ok(res.weights[BTC] > 0);
});

test('cycle: stale/diverged prices -> zero orders (patrol only)', async () => {
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const market = freshMarket(nowMs);
  market[BTC].fresh = false;
  market[ETH].diverged = true;
  market[SOL].price = null;
  const { sent, deps } = mockDeps({ market, nowMs });
  const logs = [];
  await runCycle(CFG(), defaultState(nowMs), (m) => logs.push(m), deps);
  assert.equal(sent.length, 0);
  assert.ok(logs.some((l) => l.includes('patrol') && l.includes('skip')));
});

test('cycle: day drawdown >2.5% flattens and halts; >1.5% halves', async () => {
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const held = [{ symbol: BTC, qty: '0.01', avg_entry_price: '100000' }];

  const flatState = defaultState(nowMs);
  flatState.dayKey = '2026-12-28';
  flatState.dayOpenEquity = 10_300; // equity 10000 -> -2.9%
  const a = mockDeps({ positions: held, market: freshMarket(nowMs), nowMs });
  await runCycle(CFG(), flatState, () => {}, a.deps);
  assert.equal(flatState.haltedDay, '2026-12-28');
  assert.ok(a.sent.length >= 1 && a.sent.every((o) => o.side === 'sell'));

  const halfState = defaultState(nowMs);
  halfState.dayKey = '2026-12-28';
  halfState.dayOpenEquity = 10_200; // -1.96% -> halve, still trades
  const b = mockDeps({ market: freshMarket(nowMs), nowMs });
  const res = await runCycle(CFG(), halfState, () => {}, b.deps);
  assert.equal(halfState.haltedDay, null);
  assert.ok(res.weights[BTC] > 0 && res.weights[BTC] < 0.3);
});

test('cycle: after deadline stops without trading; flatten window closes book', async () => {
  const after = mockDeps({ market: freshMarket(RACE_END_MS), nowMs: RACE_END_MS + 1000 });
  const res = await runCycle(CFG(), defaultState(RACE_END_MS), () => {}, after.deps);
  assert.equal(res.done, true);
  assert.equal(after.sent.length, 0);

  const nearEnd = RACE_END_MS - 10 * 60_000;
  const held = [{ symbol: BTC, qty: '0.01', avg_entry_price: '100000' }];
  const b = mockDeps({ positions: held, market: freshMarket(nearEnd), nowMs: nearEnd });
  await runCycle(CFG(), defaultState(nearEnd), () => {}, b.deps);
  assert.ok(b.sent.length >= 1 && b.sent.every((o) => o.side === 'sell'));
});

test('cycle: refused order is logged, not counted, other names still trade', async () => {
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const { deps } = mockDeps({ market: freshMarket(nowMs), nowMs });
  const orig = deps.apiJson;
  let calls = 0;
  deps.apiJson = async (path, init) => {
    if (path === '/v1/orders' && ++calls === 1) throw new Error('HTTP 422 refused');
    return orig(path, init);
  };
  const state = defaultState(nowMs);
  await runCycle(CFG(), state, () => {}, deps);
  assert.ok(calls >= 2);
  assert.equal(state.acceptedOrders, calls - 1);
});

test('config: commit8 validated, key required unless dry-run', () => {
  assert.throws(() => loadConfig({ CT_API_KEY: 'x' }), /RACE_COMMIT8/);
  assert.throws(() => loadConfig({ RACE_COMMIT8: 'deadbeef' }), /CT_API_KEY/);
  const cfg = loadConfig({ RACE_COMMIT8: 'DEADBEEF', DRY_RUN: '1' });
  assert.equal(cfg.commit8, 'deadbeef');
  assert.equal(cfg.dryRun, true);
});

test('floorQty floors to venue quantity steps (live qty_increment refusals)', () => {
  assert.equal(floorQty(12.3456789, ETH), '12.3456');
  assert.equal(floorQty(123.456789, SOL), '123.45');
  assert.equal(floorQty(0.4008499, BTC), '0.40084');
  assert.equal(floorQty(0.004, SOL), '0.00'); // below one step: no order
});

// ------------------------------------------------------------------- main.ts
test('main.ts: placeholder PREDICTED.json rejected, valid receipt copied byte-identical', () => {
  const botDir = tmp();
  const outDir = join(tmp(), 'out');
  const env = { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: outDir };
  const mainTs = join(HERE, '..', 'main.ts');

  // A placeholder PREDICTED.json must fail (bind not done yet). Synthetic
  // placeholder: the committed file holds the real receipt after bind.
  writeFileSync(join(botDir, 'PREDICTED.json'), JSON.stringify({
    handle: '<your-agent-handle>',
    order: { client_order_id: 'mf1:<40-char-nonce>', symbol: 'BTC-USD', asset_class: 'crypto' },
    receipt: { signature: '<PLACEHOLDER_SIGNATURE>', client_order_id: 'mf1:<40-char-nonce>' },
  }));
  assert.throws(() => execFileSync('node', [mainTs], { env, encoding: 'utf8' }));
  assert.equal(existsSync(join(outDir, 'PREDICTED.json')), false);

  // A structurally valid receipt copies byte-for-byte, twice identically.
  const valid = JSON.stringify({
    handle: 'northstar-perps',
    order: {
      id: 'ord_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      client_order_id: 'mf1:' + 'a'.repeat(40),
      agent_id: 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit',
      qty: '0.0001', limit_price: '1', time_in_force: 'gtc', status: 'accepted',
    },
    receipt: {
      version: 1, agent_id: 'agt_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      order_id: 'ord_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      client_order_id: 'mf1:' + 'a'.repeat(40),
      signature: 'c2lnbmF0dXJl',
    },
  }, null, 2) + '\n';
  writeFileSync(join(botDir, 'PREDICTED.json'), valid);
  execFileSync('node', [mainTs], { env, encoding: 'utf8' });
  const first = readFileSync(join(outDir, 'PREDICTED.json'));
  execFileSync('node', [mainTs], { env, encoding: 'utf8' });
  const second = readFileSync(join(outDir, 'PREDICTED.json'));
  assert.equal(first.toString('utf8'), valid);
  assert.ok(first.equals(second));
});
