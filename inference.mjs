#!/usr/bin/env node
// Paid FLOP testnet Agent inference via the SDK directly.
//
// Why not the CLI: `flop session run` caps the fee multiplier at 50x with no
// override, and the testnet multiplier currently sits at ~100x, so the CLI
// refuses to open. The SDK's runDirectSession accepts maxFeeMultiplierRaw;
// the user approved burning ~1.7 FLOP now, so we cap it at 150x and gate the
// whole opening cost at 2.2 FLOP before anything is signed.
//
// Safety shape:
// - Miner selection mirrors the `inference` workflow action: endpoint
//   directory is discovery only, every candidate is re-verified against the
//   official mailbox signed offers + on-chain facts (active, not
//   blacklisted, settledCount >= 10000, disputes/fraud = 0, paid settlement
//   < 2h, escrow 0.5-0.8 FLOP). MINER/ENDPOINT/MODEL/ESCROW_FLOP env vars
//   override discovery but NOT mailbox verification.
// - Quote first (nothing signed). Abort with zero spend when required
//   (escrow + opening fee) > 2.2 FLOP, miner payout < 0.425 FLOP (faucet
//   refill minimum), or the wallet cannot cover it. The same gate re-runs
//   in onOpeningQuote inside the session, before signing.
// - Exactly one session, via=offer, NON-durable: do NOT pass onPrepared.
//   In SDK 0.18.0 runDirectSession throws "durable direct sessions require
//   via=force" whenever onPrepared is set with via != "force" -- onPrepared
//   is the durable-recovery hook (persist intent incl. session seed before
//   submission), and only force-open knows its channel id pre-submission.
//   Passing it just to capture the channel id broke the first live run
//   (zero spend). Offer-open errors already carry the channel id
//   (DirectSessionError.channelId, incl. the expected id when the open
//   outcome is unknown), so we read it from the error instead.
// - On any error after opening, report the channel id and STOP. Never retry
//   automatically: a second attempt could double the escrow. Inspect the
//   channel/nonce to a final state first.
// - DRY_RUN=1 stops after the quote. Secrets are never printed; the wallet
//   password comes from AGENT_PASWORD_WALLET (spelling as saved by the user).

import { readFile } from "node:fs/promises";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import {
  FlopClient,
  getDirectSessionDiagnostics,
  getFlopNetworkProfile,
  quoteDirectSession,
  runDirectSession,
} from "@flop-labs/sdk";

const RAW = 10n ** 18n;
const MAX_REQUIRED_RAW = 22n * RAW / 10n; // 2.2 FLOP hard cap, user-approved
const MIN_PAYOUT_RAW = 425n * RAW / 1000n; // 0.425 FLOP refill minimum
const MAX_FEE_MULTIPLIER_RAW = 150n * RAW; // cap, not a target
const INDEXER_URL = process.env.FLOP_INDEXER_URL ?? "https://mailbox.testnet.flop.network";
const PROMPT =
  "Write a detailed numbered list from 1 to 200, each item one sentence " +
  "about distributed inference networks. Start with FLOP_AGENT_OK.";
const MODELS = {
  "qwen/qwen3-4b": "0xf2a08aee12ffc0695999ece482a09fc85dd3d6abed479ea7445533f42cc4da21",
  "qwen/qwen3-8b": "0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55",
  "qwen/qwen3-14b": "0x4f8fcb1427199f8eaeaab751b6df123366a5792d021a695223c2c78e9e2634ce",
};

const flop = (raw) => Number(raw) / 1e18;
const out = (obj) => console.log(JSON.stringify(obj, null, 2));

async function getJson(url) {
  let last;
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": "flop-agent-workflow" } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw last;
}

// Verify one miner against official mailbox signed offers + on-chain facts.
// Returns { escrowRaw, settled, timeout } or null when it fails any check.
async function verifyMiner(miner, model) {
  const modelHash = MODELS[model];
  if (!modelHash) return null;
  const body = await getJson(
    `${INDEXER_URL}/api/session-offers?miner=${encodeURIComponent(miner)}&limit=20`,
  );
  for (const r of body.data ?? []) {
    const facts = r.onChainFacts ?? {};
    const rel = facts.reliability ?? {};
    const escrowRaw = BigInt(r.offer.minEscrow);
    if (
      r.offer.modelHash?.toLowerCase() === modelHash &&
      escrowRaw >= RAW / 2n && escrowRaw <= (8n * RAW) / 10n &&
      facts.active && !facts.blacklisted &&
      (rel.settledCount ?? 0) >= 10000 &&
      (rel.disputesOpened ?? 0) === 0 &&
      (rel.fraudUpheld ?? 0) === 0 &&
      (facts.recentPaidSettlementAt ?? 0) > Date.now() - 7200_000
    ) {
      return { escrowRaw, settled: rel.settledCount, timeout: rel.timeoutCount };
    }
  }
  return null;
}

async function selectMiner() {
  if (process.env.MINER && process.env.ENDPOINT && process.env.MODEL) {
    const { MINER: miner, ENDPOINT: endpoint, MODEL: model } = process.env;
    const verified = await verifyMiner(miner, model);
    if (!verified) throw new Error(`env miner ${miner} failed mailbox verification; aborting`);
    return { miner, endpoint, model, ...verified };
  }
  const live = await getJson("https://flopagent.tech/live");
  const cands = (live.miners ?? [])
    .filter((m) =>
      m.endpointVerified && m.planable && m.endpoint &&
      m.model in MODELS &&
      m.minEscrowFlop >= 0.5 && m.minEscrowFlop <= 0.8 &&
      (m.settleRate ?? 0) >= 0.70 &&
      (m.sessions ?? 0) >= 10000)
    .sort((a, b) => a.minEscrowFlop - b.minEscrowFlop || (b.settleRate ?? 0) - (a.settleRate ?? 0));
  for (const m of cands.slice(0, 12)) {
    const verified = await verifyMiner(m.miner, m.model).catch((e) => {
      console.error("mailbox check failed", m.miner, e.message);
      return null;
    });
    if (verified) return { miner: m.miner, endpoint: m.endpoint, model: m.model, ...verified };
    console.error("rejected by mailbox facts:", m.miner);
  }
  throw new Error("no legit miner candidate passed mailbox verification; aborting with zero spend");
}

async function loadWallet() {
  const password = process.env.AGENT_PASWORD_WALLET;
  if (!password) throw new Error("AGENT_PASWORD_WALLET env is unset");
  await cryptoWaitReady();
  const json = JSON.parse(await readFile(process.env.WALLET_PATH ?? "wallet.json", "utf8"));
  const keyring = new Keyring({ type: json.encoding?.content?.[1] ?? "sr25519", ss58Format: 42 });
  const pair = keyring.addFromJson(json);
  try {
    pair.decodePkcs8(password);
  } catch {
    throw new Error("invalid Polkadot keystore or incorrect password");
  }
  return pair;
}

function gateQuote(quote, label) {
  const payout = quote.minimumMinerPaid;
  const problems = [];
  if (quote.required > MAX_REQUIRED_RAW)
    problems.push(`required ${flop(quote.required)} FLOP > cap 2.2`);
  if (payout === undefined || payout < MIN_PAYOUT_RAW)
    problems.push(`miner payout ${payout === undefined ? "unknown" : flop(payout)} FLOP < 0.425`);
  if (quote.free < quote.required)
    problems.push(`balance ${flop(quote.free)} FLOP < required ${flop(quote.required)}`);
  if (problems.length) throw new Error(`${label} gate failed, zero spend: ${problems.join("; ")}`);
}

async function main() {
  const chosen = await selectMiner();
  const escrowRaw = process.env.ESCROW_FLOP
    ? BigInt(Math.round(Number(process.env.ESCROW_FLOP) * 1e18))
    : chosen.escrowRaw;
  console.error(
    `Miner ${chosen.miner} model=${chosen.model} escrow=${flop(escrowRaw)} ` +
    `endpoint=${chosen.endpoint} settled=${chosen.settled} timeout=${chosen.timeout}`,
  );

  const pair = await loadWallet();
  const profile = getFlopNetworkProfile("testnet");
  const client = await FlopClient.createWithKeypair(profile.rpc, pair, {
    expectedGenesisHash: profile.expectedGenesisHash,
  });
  try {
    const session = {
      api: client.api,
      signer: client.signer,
      miner: chosen.miner,
      model: chosen.model,
      prompt: PROMPT,
      maxFlop: escrowRaw,
      maxTokens: 2048,
      maxDurationSeconds: 1200,
      via: "offer",
      endpoint: chosen.endpoint,
      indexerUrl: INDEXER_URL,
      maxFeeMultiplierRaw: MAX_FEE_MULTIPLIER_RAW,
    };

    const quote = await quoteDirectSession(session);
    out({
      quote: true,
      miner: chosen.miner,
      model: chosen.model,
      endpoint: chosen.endpoint,
      settled_count: chosen.settled,
      open_call: quote.method,
      balance_flop: flop(quote.free),
      required_flop: flop(quote.required),
      escrow_flop: flop(quote.escrow),
      max_opening_fee_flop: flop(quote.fee),
      miner_payout_flop: quote.minimumMinerPaid === undefined ? "unknown" : flop(quote.minimumMinerPaid),
      refund_fee_flop: flop(quote.refundFee),
      refund_fee_covered: quote.refundFeeCovered,
      fee_multiplier: quote.feeMultiplierRaw === undefined ? "unknown" : flop(quote.feeMultiplierRaw),
      max_fee_multiplier: flop(quote.maxFeeMultiplierRaw),
    });
    gateQuote(quote, "quote");
    if (process.env.DRY_RUN === "1") {
      out({ dry_run: true, gate: "passed", note: "stopped after quote; nothing signed" });
      return;
    }

    const result = await runDirectSession({
      ...session,
      // Re-gate on the actual opening quote, before signing.
      // NO onPrepared here: it switches the SDK to durable mode, which
      // requires via=force (escrow locked in PendingAck until the miner
      // acks). via=offer non-durable is the safe lane; the channel id
      // comes back on DirectSessionError if anything fails after open.
      onOpeningQuote: (q) => gateQuote(q, "opening"),
    }).catch((e) => {
      const ch = e?.channelId instanceof Uint8Array
        ? `0x${Buffer.from(e.channelId).toString("hex")}` : null;
      out({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        channel: ch,
        diagnostics: getDirectSessionDiagnostics(e),
        recovery: ch
          ? "STOP: inspect this channel/nonce to a final state before any retry; do not re-run automatically (double-escrow risk)"
          : "no channel reported; reconcile before retrying",
      });
      process.exitCode = 1;
      return null;
    });
    if (!result) return;

    const s = result.settlement;
    out({
      ok: true,
      reply: result.reply,
      miner: result.miner,
      model: chosen.model,
      channel: `0x${Buffer.from(result.channelId).toString("hex")}`,
      settle_tx: result.settleTx,
      cooperative: "cooperative" in s ? s.cooperative : undefined,
      miner_paid_flop: "minerPaid" in s ? flop(s.minerPaid) : undefined,
      burned_flop: "burned" in s ? flop(s.burned) : undefined,
      aggregate_gn: s.aggregateGn?.toString(),
      verified_turns: result.receipts.length,
      finish_reason: result.receipts[0]?.finishReason,
      completion_tokens: result.receipts[0]?.completionTokens?.toString(),
    });
  } finally {
    await client.disconnect();
  }
}

main().catch((e) => {
  out({ ok: false, error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
});
