// predicted-perps-week-01 sandbox entrypoint.
//
// The make.fun sandbox has no network access and no secrets, so this
// entrypoint cannot (and must not try to) place a live order. The live
// bot runs on our own infrastructure, where it holds the credentials and
// talks to the venue; before this sandbox run it produced PREDICTED.json
// containing the order it placed plus the venue's signed bind receipt.
//
// All this file does is validate that artifact and copy it, byte for
// byte, into the output directory for scoring:
//   input : $MAKEFUN_BOT_DIR/PREDICTED.json    (default /bot)
//   output: $MAKEFUN_OUTPUT_DIR/PREDICTED.json (default /output)
// Any validation failure prints the reason to stderr, exits 1, and
// writes nothing. Re-running on the same input yields identical output
// bytes because the original file content is copied verbatim.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 16384;
const CLIENT_ORDER_ID_PATTERN = /^mf1:[a-z2-7]{40}$/;

function fail(reason: string): never {
  console.error(`predicted-perps: error: ${reason}`);
  process.exit(1);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A value that was never filled in: missing, blank, still wrapped in
// angle brackets, or literally labelled as a placeholder.
function isPlaceholder(value: unknown): boolean {
  if (typeof value !== "string") return true;
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.includes("<") || trimmed.includes(">")) return true;
  if (/placeholder/i.test(trimmed)) return true;
  return false;
}

function main(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || "/bot";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const inputPath = join(botDir, "PREDICTED.json");
  const outputPath = join(outputDir, "PREDICTED.json");

  let raw: Buffer;
  try {
    raw = readFileSync(inputPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    fail(`cannot read ${inputPath}: ${detail}`);
  }

  if (raw.length === 0) {
    fail(`${inputPath} is empty`);
  }
  if (raw.length > MAX_BYTES) {
    fail(`${inputPath} is ${raw.length} bytes, exceeding the ${MAX_BYTES}-byte limit`);
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    fail(`${inputPath} is not valid UTF-8`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    fail(`${inputPath} is not valid JSON: ${detail}`);
  }

  if (!isRecord(parsed)) {
    fail("top-level value of PREDICTED.json must be an object");
  }

  const handle = parsed.handle;
  if (isPlaceholder(handle)) {
    fail("handle is missing, empty, or still a placeholder");
  }

  const order = parsed.order;
  if (!isRecord(order)) {
    fail("order is missing or is not an object");
  }

  const clientOrderId = order.client_order_id;
  if (typeof clientOrderId !== "string" || !CLIENT_ORDER_ID_PATTERN.test(clientOrderId)) {
    fail("order.client_order_id must match mf1: followed by 40 lowercase base32 characters (a-z, 2-7)");
  }

  if (order.symbol !== "BTC-USD") {
    fail(`order.symbol must be BTC-USD, got ${JSON.stringify(order.symbol)}`);
  }
  if (order.asset_class !== "crypto") {
    fail(`order.asset_class must be crypto, got ${JSON.stringify(order.asset_class)}`);
  }

  const receipt = parsed.receipt;
  if (!isRecord(receipt)) {
    fail("receipt is missing or is not an object");
  }

  if (isPlaceholder(receipt.signature)) {
    fail("receipt.signature is missing, empty, or still a placeholder");
  }

  if (
    "client_order_id" in receipt &&
    receipt.client_order_id !== undefined &&
    receipt.client_order_id !== clientOrderId
  ) {
    fail("receipt.client_order_id does not match order.client_order_id");
  }

  // Everything checked out: copy the original bytes unchanged so the
  // signed receipt survives exactly as the live bot emitted it.
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputPath, raw);

  console.log(
    `predicted-perps: validated PREDICTED.json handle=${handle} symbol=BTC-USD ` +
      `client_order_id=${clientOrderId} bytes=${raw.length} -> ${outputPath}`,
  );
}

main();
