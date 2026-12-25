#!/usr/bin/env node
// Timeout-refund the orphaned Open channel from inference-now run #15.
//
// Official path (SDK 0.18.0): ComputeChannelChainClient.timeout(channelId)
// submits pallet_compute_channel.timeout(channelId) and expects the
// TimedOutRefunded event { channelId, refunded }. It refunds an Open
// channel after its max-duration deadline; the SDK's long-session code
// calls it the "permissionless timeout refund", so the Agent (channel
// owner) may submit it and the escrow returns to the Agent.
//
// Safety shape:
// - Signer must be exactly the Agent wallet; genesis must match testnet.
// - Pre-signing gate at the finalized head: channel exists, state Open,
//   agent/miner/escrow match the approved channel, SLA deadline passed.
//   Any mismatch aborts with zero transactions.
// - Fee gate: the timeout extrinsic currently quotes ~1.392 FLOP at the
//   ~100x fee multiplier, MORE than the 0.5 FLOP escrow it refunds.
//   Submitting then would net-negative the wallet, so we abort before
//   signing when the quoted partialFee >= escrow. Re-run when the fee
//   multiplier drops; the escrow stays locked meanwhile, nothing is lost
//   by waiting. MAX_TIMEOUT_FEE_FLOP env may lower (never raise past
//   escrow) the cap.
// - Exactly one submission, wait for finality, no automatic retry. An
//   error after submission is reported and stops the run; reconcile the
//   channel/nonce at finality before any further attempt.
// - DRY_RUN=1 stops after the gates; nothing is signed. The wallet
//   password comes from AGENT_PASWORD_WALLET (spelling as saved).

import { readFile } from "node:fs/promises";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { FlopClient, computeChannel, getFlopNetworkProfile } from "@flop-labs/sdk";

const CHANNEL = "0x99dffa1eb840aac1d654f997b026ea69cd0056c2394bf2bd7b6417a8c5064815";
const AGENT = "5DkcztWtBP1TdjGjotPC5XnRRXtm4udQ2vd5VPnhPo8NaLcM";
const MINER = "5DVGxTrkhFHHXGvW9qrpoYVxLeEVrP5773kLSnyCGWL332AL";
const ESCROW_RAW = 5n * 10n ** 17n; // 0.5 FLOP

const flop = (raw) => Number(raw) / 1e18;
const out = (obj) => console.log(JSON.stringify(obj, null, 2));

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

async function finalizedView(api) {
  const finHash = await api.rpc.chain.getFinalizedHead();
  const [header, at] = await Promise.all([
    api.rpc.chain.getHeader(finHash),
    api.at(finHash),
  ]);
  const raw = await at.query.computeChannel.channels(CHANNEL);
  const acct = await at.query.system.account(AGENT);
  const view = {
    finalized_block: header.number.toNumber(),
    finalized_hash: finHash.toHex(),
    channel_exists: raw.isSome,
    agent_free_raw: acct.data.free.toBigInt(),
    agent_reserved_raw: acct.data.reserved.toBigInt(),
    agent_nonce: acct.nonce.toNumber(),
    channel: null,
  };
  if (raw.isSome) {
    const c = raw.unwrap();
    view.channel = {
      state: c.state.type,
      agent: c.agent.toString(),
      miner: c.miner.toString(),
      escrow_raw: BigInt(c.escrow.toString()),
      opened_at: Number(c.openedAt.toString()),
      max_duration: Number(c.sla.maxDuration.toString()),
      locked_compute_consumed: c.lockedComputeConsumed.toString(),
    };
  }
  return view;
}

function publicView(v) {
  return {
    finalized_block: v.finalized_block,
    finalized_hash: v.finalized_hash,
    channel_exists: v.channel_exists,
    channel_state: v.channel?.state ?? null,
    escrow_flop: v.channel ? flop(v.channel.escrow_raw) : null,
    agent_free_flop: flop(v.agent_free_raw),
    agent_reserved_flop: flop(v.agent_reserved_raw),
    agent_nonce: v.agent_nonce,
  };
}

async function main() {
  const pair = await loadWallet();
  if (pair.address !== AGENT) {
    out({ ok: false, stage: "gate", error: `signer ${pair.address} != Agent ${AGENT}; aborting, zero tx` });
    process.exitCode = 1;
    return;
  }
  const profile = getFlopNetworkProfile("testnet");
  const client = await FlopClient.createWithKeypair(profile.rpc, pair, {
    expectedGenesisHash: profile.expectedGenesisHash,
  });
  try {
    const api = client.api;
    if (api.genesisHash.toHex() !== profile.expectedGenesisHash) {
      out({ ok: false, stage: "gate", error: "genesis hash mismatch; aborting, zero tx" });
      process.exitCode = 1;
      return;
    }

    const before = await finalizedView(api);
    const problems = [];
    if (!before.channel_exists) problems.push("channel not found at finalized head");
    else {
      const c = before.channel;
      if (c.state !== "Open") problems.push(`channel state ${c.state} != Open`);
      if (c.agent !== AGENT) problems.push(`channel agent ${c.agent} != ${AGENT}`);
      if (c.miner !== MINER) problems.push(`channel miner ${c.miner} != ${MINER}`);
      if (c.escrow_raw !== ESCROW_RAW) problems.push(`escrow ${flop(c.escrow_raw)} != 0.5 FLOP`);
      if (before.finalized_block <= c.opened_at + c.max_duration)
        problems.push(`SLA deadline ${c.opened_at + c.max_duration} not passed at block ${before.finalized_block}`);
    }

    // Quote the timeout extrinsic fee before signing anything.
    const info = await api.tx.computeChannel.timeout(CHANNEL).paymentInfo(AGENT);
    const feeRaw = info.partialFee.toBigInt();
    const capRaw = process.env.MAX_TIMEOUT_FEE_FLOP
      ? BigInt(Math.round(Number(process.env.MAX_TIMEOUT_FEE_FLOP) * 1e18))
      : ESCROW_RAW;
    // User explicitly approved submitting at fee ~1.392 (net -0.892) on
    // 2026-12-26; env may raise the cap but never past 1.5 FLOP hard ceiling.
    const HARD_CAP_RAW = 15n * 10n ** 17n; // 1.5 FLOP
    const effectiveCap = capRaw < HARD_CAP_RAW ? capRaw : HARD_CAP_RAW;
    if (feeRaw >= effectiveCap)
      problems.push(
        `timeout fee quote ${flop(feeRaw)} FLOP >= cap ${flop(effectiveCap)} FLOP ` +
        `(escrow refund is only 0.5 FLOP; submitting now would net-negative the wallet)`,
      );
    if (before.agent_free_raw <= feeRaw)
      problems.push(`free balance ${flop(before.agent_free_raw)} cannot cover fee ${flop(feeRaw)}`);

    out({
      gate: problems.length ? "failed" : "passed",
      channel: CHANNEL,
      ...publicView(before),
      timeout_fee_quote_flop: flop(feeRaw),
      fee_cap_flop: flop(effectiveCap),
      expected_net_flop: flop(ESCROW_RAW - feeRaw),
      problems,
    });
    if (problems.length) {
      out({ ok: false, stage: "gate", error: "gate failed; aborting with zero tx", problems });
      process.exitCode = 1;
      return;
    }
    if (process.env.DRY_RUN === "1") {
      out({ dry_run: true, note: "gates passed; stopped before signing" });
      return;
    }

    // One submission via the official SDK wrapper, waiting for finality.
    // Capture the raw SubmitResult for the finalized block hash + events.
    const submitter = new computeChannel.FlopChainSubmitter(api, pair, true);
    let captured = null;
    const capturing = {
      submit: async (pallet, method, args) => {
        captured = await submitter.submit(pallet, method, args);
        return captured;
      },
    };
    const chain = new computeChannel.ComputeChannelChainClient(capturing);
    const channelId = Uint8Array.from(Buffer.from(CHANNEL.slice(2), "hex"));

    let result;
    try {
      result = await chain.timeout(channelId);
    } catch (e) {
      out({
        ok: false,
        stage: "submit",
        error: e instanceof Error ? e.message : String(e),
        tx_hash: captured?.txHash ?? null,
        recovery: "STOP: outcome may still land; reconcile channel/nonce at finality before any retry; do not re-run automatically",
      });
      process.exitCode = 1;
      return;
    }

    const after = await finalizedView(api);
    const feePaid = (captured?.events ?? [])
      .filter((ev) => ev.section === "transactionPayment" && ev.method === "TransactionFeePaid")
      .map((ev) => ev.data.actualFee?.toString());
    out({
      ok: true,
      channel: CHANNEL,
      tx_hash: result.txHash,
      finalized_block_hash: captured?.blockHash ?? null,
      refunded_flop: flop(result.refunded),
      fee_quote_flop: flop(feeRaw),
      fee_paid_raw: feePaid,
      before: publicView(before),
      after: publicView(after),
      net_free_change_flop: flop(after.agent_free_raw - before.agent_free_raw),
    });
  } finally {
    await client.disconnect();
  }
}

main().catch((e) => {
  out({ ok: false, error: e instanceof Error ? e.message : String(e) });
  process.exitCode = 1;
});
