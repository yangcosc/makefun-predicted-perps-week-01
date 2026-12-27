# AGENT.md: predicted-perps-week-01 entry (Northstar Perps Momentum)

Concise notes for AI coding agents maintaining this entry.

## Architecture & constraints

- **Sandbox** (`main.ts`, Node 22, no network, `env_secrets: false`): only
  validates and copies `PREDICTED.json` to `/output/PREDICTED.json`,
  byte-identical across runs. Never embed secrets anywhere in this repo.
- **Live bot** (`node/bot.mjs`, zero dependencies) runs on our own machine
  against `https://api.predicted.gg` with `CT_API_KEY` + `RACE_COMMIT8`
  from the runtime env file outside the repo. Race window
  2026-12-26T23:48:00Z – 2027-01-02T23:48:00Z; bot flattens 20min before
  the deadline and exits after it. `ops/watchdog.sh` (nohup loop, 10min
  checks) restarts it; both stop at the deadline.
- **Perps only**: symbols `<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`.
  A spot fill is out of class (`out_of_class_fills` must stay 0). The only
  spot order is the never-filling bind order in `node/bind.mjs`
  (BTC-USD, qty 0.0001, limit $1, gtc, `client_order_id` = bind nonce).
- **Tagging**: every race order `mf1.<commit8>.<n>`; counter persisted in
  state (atomic write + backup; double corruption refuses startup).
- **Gates**: ≥10 window fills (bot targets 18 accepted), ≥80% tagged,
  MPPM(γ=10) > 0 for pay, liquidation = −100. Keep gross ≤1.2× equity,
  single name ≤0.55×, single opening order ≤20% equity. Do not raise
  leverage to chase return; γ=10 punishes variance ~5×.
- **Prices**: predicted.gg serves none. OKX public swap API
  (candles/last/funding, 8h rate ÷8) primary, Binance Vision spot klines
  fallback, Coinbase cross-check; stale or diverged data means zero
  orders that cycle. Hyperliquid and Binance fapi are unreachable/
  geo-blocked from the run machine (verified 2026-12-27) — do not switch
  back without re-testing reachability. Funding accrues hourly — the bot
  shrinks or vetoes positions paying rich adverse funding.
- **Bind**: nonce `mf1:` + first40(base32(sha256("makefun predicted bind
  v1\n" + slug + "\n" + makefun_account_id + "\n" + agent_id))). Verify
  with `node node/bind.mjs --dry-run` before placing the real bind order.
- **Tests**: `cd node && node --test test.mjs` (mock only, no network).
  Run them after any bot/bind/main.ts change.
