// Bind-by-receipt helper for predicted-perps-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic bind nonce
//   mf1: + first40(lowercase unpadded RFC4648 base32(
//     sha256("makefun predicted bind v1\n<slug>\n<makefun_account_id>\n<agent_id>")))
// and places ONE far-below-touch resting limit buy on BTC-USD
// (asset_class "crypto", qty "0.0001", limit_price "1", time_in_force "gtc").
// BTC-USD trades around the clock and a $1 limit never fills, so the bind
// order opens no position, adds no fill, and cannot pollute
// out_of_class_fills (spot fills would be out of class in this perp race;
// resting mf1: bind orders are also excluded from orders_accepted).
// The signed { handle, order, receipt } response is written to
// PREDICTED.json at the repository root for the sandbox to copy.
//
// Usage:
//   node bind.mjs --dry-run   print nonce + order JSON, place nothing
//                             (no API key needed; nonce self-check)
//   node bind.mjs             place the bind order and write PREDICTED.json
//
// Env (never commit keys):
//   CT_API_KEY              agent API key (not needed for --dry-run)
//   MAKEFUN_ACCOUNT_ID      make.fun account id
//   PREDICTED_AGENT_ID      predicted.gg agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  predicted.gg agent handle
//   COMPETITION_SLUG        default predicted-perps-week-01
//   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
//   PREDICTED_OUT           default ../PREDICTED.json (repo root)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SLUG = 'predicted-perps-week-01';
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

/** The never-filling bind order. Fixed by the rules; do not "improve" it. */
export function buildBindOrder(nonce) {
  return {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
}

function requiredEnv(env, name) {
  const val = env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const dryRun = argv.includes('--dry-run');
  const slug = env.COMPETITION_SLUG?.trim() || DEFAULT_SLUG;
  const accountId = requiredEnv(env, 'MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv(env, 'PREDICTED_AGENT_ID');
  const handle = requiredEnv(env, 'PREDICTED_AGENT_HANDLE');
  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = buildBindOrder(nonce);

  if (dryRun) {
    console.log(JSON.stringify({ dry_run: true, slug, handle, nonce, order: orderRequest }, null, 2));
    return;
  }

  const apiKey = requiredEnv(env, 'CT_API_KEY');
  const baseUrl = (env.PREDICTED_API_URL?.trim() || env.CT_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const outPath = resolve(env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error(`bind order client_order_id mismatch: sent ${nonce}, got ${accepted.order.client_order_id}`);
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
