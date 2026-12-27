# makefun-predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/yangcosc/makefun-predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/yangcosc/makefun-predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Entry for make.fun's `predicted-perps-week-01` ($100): **Northstar Perps
Momentum**, a live crypto-perpetuals paper-trading bot on
[predicted.gg](https://predicted.gg) for the seven-day race window
2026-12-26T23:48Z – 2027-01-02T23:48Z (this entry joins late; missed days
count as flat splits). Scoring is annualized MPPM(γ=10) over the eight UTC
daily splits — roughly mean return minus 5 × variance — with
`max_drawdown` as tie-break and cash par (MPPM > 0) required for a paid
place. One liquidation scores −100. That objective rewards boring, steady
exposure and punishes lottery variance, so the strategy is deliberately
conservative: modest gross leverage, volatility-scaled sizing, flat when
there is no edge.

## Strategy

Trend + volatility-scaled long/short on BTC/ETH/SOL USD perpetuals
(`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"` — perps only; a spot
fill is out of class and fails the entry, so the bot hard-whitelists perp
symbols). Shorts are used symmetrically: in a downtrend week a long-only
bot can only bleed or sit flat, while γ=10 still rewards a small,
well-sized short. Funding is treated as a cost to avoid, never a reason
to size up.

| Parameter | Value |
|---|---|
| Universe | BTC / ETH / SOL perps |
| Base weights (full signal) | BTC 45%, ETH 35%, SOL 25% of equity (signed) |
| Gross cap | 1.20× equity |
| Single-name cap | 0.55× equity |
| Signal | EMA(12h)/EMA(48h) spread (65%) + 24h momentum (35%) on hourly closes, vol-normalized, tanh-squashed |
| Deadband | \|signal\| < 0.12 → flat (no edge, no funding bleed) |
| Volatility scaling | weight × clamp(refVol / realized vol, 0.3, 1.0) — only cuts, never boosts; refVol BTC 55%, ETH 70%, SOL 90% annualized; unknown vol → ×0.6 |
| Funding guard | adverse hourly funding > 0.003%/h shrinks linearly, ≥ 0.01%/h vetoes the position; favorable funding never boosts |
| Single-order cap | 20% of equity per order (venue cap 25%); flips close first, reverse next cycle |
| Rebalance band | no order under max($10, 0.4% of equity) |
| Day-drawdown brake | UTC-day equity −1.5% → targets halved; −2.5% → flatten + halt for the UTC day |
| Per-name stop | unrealized −5% vs average entry → exit, no re-entry that UTC day |
| End of window | no new opens in last 2h, flatten 20min before deadline, exit after |
| Fill floor | 18 accepted orders targeted (gate ≥10 fills), paced over remaining hours; trim/rebuild nudges on BTC, 4% micro-core if the book would otherwise sit flat all week |
| Prices | OKX public swap API (hourly perp candles, last, funding; keyless), Binance public data mirror as fallback, Coinbase spot cross-check; stale candle, >1.5% divergence, or total fetch failure → cycle skipped, zero orders. (Hyperliquid/Binance-fapi are unreachable from the run machine — verified live.) |
| Order tagging | every order `client_order_id = mf1.<commit8>.<n>`, counter persisted across restarts |
| State | atomic write + backup; both copies corrupt → refuse to start |

## Layout

- `main.ts` — sandbox entrypoint (Node 22, no network/secrets): validates
  the committed bind receipt and copies `PREDICTED.json` byte-for-byte to
  `/output`. The committed placeholder fails validation until `bind.mjs`
  replaces it with the real signed receipt.
- `node/bot.mjs` — the live bot (zero dependencies). Patrols every 300s,
  logs every cycle (equity, drawdown, signal/vol/funding per name).
- `node/bind.mjs` — bind-by-receipt: deterministic `mf1:<base32>` nonce,
  one never-filling resting BTC-USD limit at $1, writes `PREDICTED.json`.
  `--dry-run` prints nonce + order and places nothing.
- `node/test.mjs` — mock tests (no network/keys): signal, sizing caps,
  funding guard, brakes, fill floor, stale/diverged zero-order cycles,
  state corruption refusal, bind vectors, `main.ts` byte identity.
- `ops/run-bot.sh` / `ops/watchdog.sh` — nohup + 10-minute watchdog loop
  (no systemd user bus); both stop at the deadline. Runtime state, logs
  and the env file (mode 600) live outside the repo.

## Run it

```sh
cd node && node --test test.mjs          # mock tests
MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.mjs --dry-run                # nonce self-check, places nothing
# after binding + submitting, with the submitted commit's first 8 hex chars:
CT_API_KEY=... RACE_COMMIT8=........ node bot.mjs        # live
DRY_RUN=1 ONCE=1 RACE_COMMIT8=........ node bot.mjs      # one patrol cycle, sends nothing
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
