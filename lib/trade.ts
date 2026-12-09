"use client";

import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import BN from "bn.js";
import { quoteTrade, buildTradeInstructions, isLikelyNotPumpCoin } from "./sdk";
import { fetchJupiterQuote, jupiterSimulateAndSend } from "./jupiter";
import type { QuoteResult, TradeReceipt, TradeSide } from "./types";

const WRAPPED_SOL_MINT = "So11111111111111111111111111111111111111112";

async function composeVersionedTx(args: {
  connection: Connection;
  payer: PublicKey;
  ixs: TransactionInstruction[];
}): Promise<{ tx: VersionedTransaction; blockhash: string; lastValidBlockHeight: number }> {
  const { blockhash, lastValidBlockHeight } =
    await args.connection.getLatestBlockhash("confirmed");
  const budget = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_000 }),
  ];
  const message = new TransactionMessage({
    payerKey: args.payer,
    recentBlockhash: blockhash,
    instructions: [...budget, ...args.ixs],
  }).compileToV0Message();
  return {
    tx: new VersionedTransaction(message),
    blockhash,
    lastValidBlockHeight,
  };
}

export async function simulateAndSend(args: {
  connection: Connection;
  wallet: WalletContextState;
  mint: string;
  side: TradeSide;
  solLamports?: BN;
  tokenAmountRaw?: BN;
  slippagePct: number;
  paper: boolean;
  preQuote?: QuoteResult;
}): Promise<{ receipt: TradeReceipt; quote: QuoteResult }> {
  const user = args.wallet.publicKey;
  if (!user) throw new Error("Connect a Solana wallet first. This app never asks for a private key.");

  let quote = args.preQuote;
  if (!quote) {
    quote = await quoteTrade({
      connection: args.connection,
      mint: args.mint,
      user,
      side: args.side,
      solLamports: args.solLamports,
      tokenAmountRaw: args.tokenAmountRaw,
      slippagePct: args.slippagePct,
    });
  }

  if (args.paper) {
    return {
      quote,
      receipt: {
        signature: null,
        simulated: true,
        paper: true,
        side: args.side,
        mint: args.mint,
        solLamports: quote.solLamports,
        tokenAmountRaw: quote.tokenAmountRaw,
      },
    };
  }


  // Pre-flight balance check so we never try to sign an obviously-underfunded tx.
  // pump.fun bonding-curve buys may create an ATA, costing ~0.00203928 SOL rent.
  if (args.side === "buy") {
    const lamports = args.solLamports?.toNumber() ?? 0;
    const bufferLamports = 2_100_000; // 0.0021 SOL: ATA rent + priority fee + base tx fee
    const bal = await args.connection.getBalance(user);
    if (bal < lamports + bufferLamports) {
      const have = (bal / 1e9).toFixed(4);
      const need = ((lamports + bufferLamports) / 1e9).toFixed(4);
      throw new Error(
        `Insufficient SOL: wallet has ${have} SOL, trade needs ~${need} SOL (size + ~0.0021 SOL for ATA rent + fees). Top up the wallet or lower the per-coin cap.`,
      );
    }
  }

  // Either the quote already resolved to Jupiter (any SPL token without a pump
  // curve/pool), or building pump instructions failed because the curve
  // closed. Both cases sign and land through Jupiter's aggregator.
  const jupiterReceipt = async (): Promise<{ receipt: TradeReceipt; quote: QuoteResult }> => {
    const buy = args.side === "buy";
    const amountRaw = (buy ? args.solLamports : args.tokenAmountRaw) ?? new BN(0);
    const jq = await fetchJupiterQuote({
      inputMint: buy ? WRAPPED_SOL_MINT : args.mint,
      outputMint: buy ? args.mint : WRAPPED_SOL_MINT,
      amountRaw: amountRaw.toString(),
      slippageBps: Math.round(args.slippagePct * 100),
      swapMode: "ExactIn",
      taker: user.toBase58(),
    });
    const { signature } = await jupiterSimulateAndSend({
      connection: args.connection,
      wallet: args.wallet,
      quote: jq,
      paper: false,
    });
    const routed: QuoteResult = {
      side: args.side,
      venue: "jupiter",
      solLamports: buy ? amountRaw.toString() : jq.outAmount,
      tokenAmountRaw: buy ? jq.outAmount : amountRaw.toString(),
      feesLamports: "0",
      priceImpactBps: jq.priceImpactPct
        ? Math.round(Number(jq.priceImpactPct) * 100)
        : null,
      slippagePct: args.slippagePct,
      graduated: false,
      progressBps: null,
      marketCapLamports: null,
      notes: ["Routed through Jupiter."],
    };
    return {
      quote: routed,
      receipt: {
        signature,
        simulated: true,
        paper: false,
        side: args.side,
        mint: args.mint,
        solLamports: routed.solLamports,
        tokenAmountRaw: routed.tokenAmountRaw,
      },
    };
  };

  if (quote.venue === "jupiter") {
    return jupiterReceipt();
  }

  let ixs: TransactionInstruction[];
  try {
    ({ ixs } = await buildTradeInstructions({
      connection: args.connection,
      mint: args.mint,
      user,
      side: args.side,
      solLamports:
        args.side === "buy"
          ? args.solLamports
          : new BN(quote.solLamports),
      tokenAmountRaw:
        args.side === "sell"
          ? args.tokenAmountRaw
          : new BN(quote.tokenAmountRaw),
      slippagePct: args.slippagePct,
    }));
  } catch (err) {
    // The curve graduated between quote and build: Jupiter still has a route,
    // so never dead-end an otherwise valid trade here.
    if (!isLikelyNotPumpCoin(err)) throw err;
    return jupiterReceipt();
  }


  const { tx, blockhash, lastValidBlockHeight } = await composeVersionedTx({
    connection: args.connection,
    payer: user,
    ixs,
  });

  const sim = await args.connection.simulateTransaction(tx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
  });
  if (sim.value.err) {
    const logs = sim.value.logs ?? [];
    throw new Error(
      `Simulation failed: ${JSON.stringify(sim.value.err)}\n${logs.slice(-8).join("\n")}`,
    );
  }

  if (!args.wallet.sendTransaction) {
    throw new Error("Wallet does not support sendTransaction.");
  }

  const signature = await args.wallet.sendTransaction(tx, args.connection, {
    skipPreflight: false,
    maxRetries: 3,
  });
  const confirmation = await args.connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed",
  );
  if (confirmation.value.err) {
    throw new Error(
      `Transaction confirmed but failed: ${JSON.stringify(confirmation.value.err)}`,
    );
  }

  return {
    quote,
    receipt: {
      signature,
      simulated: true,
      paper: false,
      side: args.side,
      mint: args.mint,
      solLamports: quote.solLamports,
      tokenAmountRaw: quote.tokenAmountRaw,
      logs: sim.value.logs ?? [],
    },
  };
}
