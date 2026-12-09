"use client";

import BN from "bn.js";
import type { Connection } from "@solana/web3.js";
import type { WalletContextState } from "@solana/wallet-adapter-react";
import { BOT_SESSION_KEY, TOKEN_DECIMALS } from "./constants";
import { safeReadScoped, safeWriteScoped, removeScoped } from "./accounts";
import { appendBotLog } from "./bot-log";
import { evaluateBankroll, loadBankrollConfig } from "./bankroll";
import {
  loadPositions,
  updatePositionMeta,
  upsertPositionFromFill,
} from "./positions";
import { loadClosedTrades, lossStreak } from "./stats";
import {
  appendPipelineLog,
  loadDailyRisk,
  recordPipelineSpend,
  removeCandidate,
} from "./pipeline-log";
import { getBalanceWithFallback } from "./connection";
import { DUMMY_USER, quoteTrade } from "./sdk";
import { simulateAndSend } from "./trade";
import { computeTradePlan, liveTradeSizeSol } from "./risk-sizing";
import { MIN_SOL_RESERVED_FOR_FEES, validateBuyAmount } from "./trade-limits";
import type { AppSettings } from "./settings";
import type { PipelineCandidate } from "./types";

export type BotSession = {
  startedAt: number;
  durationHours: number;
  simulate: boolean;
  maxTrades?: number;
  perCoinCapSol?: number;
  maxOpenPos?: number;
  dailyLossSol?: number;
  slippage?: number;
  tpPct?: number;
  slPct?: number;
  tradesDone?: number;
  currency?: string;
};

export function loadBotSession(accountId: string | null): BotSession | null {
  if (!accountId) return null;
  return safeReadScoped<BotSession | null>(accountId, BOT_SESSION_KEY, null);
}

function recordTradesDone(accountId: string): {
  done: number;
  capped: boolean;
  maxTrades: number | null;
} {
  const sess = loadBotSession(accountId);
  if (!sess) return { done: 0, capped: false, maxTrades: null };
  const done = (sess.tradesDone ?? 0) + 1;
  safeWriteScoped(accountId, BOT_SESSION_KEY, { ...sess, tradesDone: done });
  const maxTrades = sess.maxTrades ?? null;
  return { done, capped: !!maxTrades && done >= maxTrades, maxTrades };
}

export type BotBuyResult = {
  ok: boolean;
  sizeSol: number;
  paper: boolean;
  signature: string | null;
  error?: string;
  /** The run's trade cap was reached; buying must stop. */
  capped?: boolean;
  /** Bankroll protection tripped; buying must stop. */
  killSwitch?: boolean;
};

/**
 * Execute one bot buy: re-size from live cash, enforce the run cap and the
 * bankroll rails, fill (paper or live), then stamp TP/SL on the position so
 * the exit watcher can close it. Shared by the Watch page's Approve button and
 * the global BotRunner so both behave identically.
 */
export async function executeBotBuy(args: {
  accountId: string;
  candidate: PipelineCandidate;
  paper: boolean;
  settings: AppSettings;
  connection: Connection;
  wallet: WalletContextState;
  solUsd?: number | null;
}): Promise<BotBuyResult> {
  const { accountId, candidate, paper, settings, connection, wallet } = args;
  let sizeSol = candidate.sizeSol;
  let capped = false;
  try {
    const sess = loadBotSession(accountId);
    // The run's own slippage is what the user configured in the start modal.
    // The form setting can differ (it is edited afterwards), and using it
    // silently changed fills mid-run.
    const slippagePct = sess?.slippage ?? settings.slippagePct;
    if (sess?.maxTrades && (sess.tradesDone ?? 0) >= sess.maxTrades) {
      return {
        ok: false,
        sizeSol: 0,
        paper,
        signature: null,
        capped: true,
        error: `Run trade cap reached (${sess.tradesDone}/${sess.maxTrades}). Start a new bot run to buy again.`,
      };
    }

    const positionsNow = loadPositions(accountId);
    const openCostNow = positionsNow.reduce(
      (s, p) => s + Number(p.costLamports) / 1e9,
      0,
    );

    let balanceSol: number | null = null;
    if (wallet.publicKey) {
      try {
        const { lamports } = await getBalanceWithFallback(connection, wallet.publicKey);
        balanceSol = lamports / 1e9;
      } catch {
        balanceSol = null;
      }
    }
    if (balanceSol != null) {
      const planNow = computeTradePlan({
        balanceSol,
        profile: "balanced",
        solUsd: args.solUsd,
      });
      const sized = liveTradeSizeSol({
        plan: planNow,
        // Never spend more than the size the user saw and approved (the
        // candidate's queued size), and never more than their current cap.
        userCapSol: Math.min(candidate.sizeSol, settings.maxPositionSol),
        openCostSol: openCostNow,
        sizingMode: settings.sizingMode,
        riskPct: settings.riskPerTradePct,
        stopPct: settings.stopLossPct,
      });
      if (sized > 0) {
        sizeSol = sized;
      } else {
        const freeCash = Math.max(0, planNow.spendableSol - openCostNow);
        return {
          ok: false,
          sizeSol: 0,
          paper,
          signature: null,
          error: `No room for another position at this risk level: a trade needs ~${planNow.minTradeSol.toFixed(4)} SOL after rent + fees and only ${freeCash.toFixed(4)} SOL is free. Lower the per-coin cap, raise the risk %, close a position, or top up.`,
        };
      }
    }

    // Hard daily-loss circuit breaker. This is enforced here, at execution,
    // not only in the pipeline scan, so a loss that lands after a candidate
    // was queued can never be traded through.
    if (settings.dailyLossLimit > 0) {
      const daily = loadDailyRisk(accountId);
      if (daily.realizedLossSol >= settings.dailyLossLimit) {
        return {
          ok: false,
          sizeSol: 0,
          paper,
          signature: null,
          killSwitch: true,
          error: `Daily loss limit hit (${daily.realizedLossSol.toFixed(4)} ≥ ${settings.dailyLossLimit} SOL). No new buys until tomorrow.`,
        };
      }
    }

    // Loss-streak cooldown: after N consecutive losses, stop buying for a
    // while instead of revenge-trading the rest of the bankroll.
    if (settings.lossStreakLimit > 0 && settings.cooldownMinutes > 0) {
      const streak = lossStreak(loadClosedTrades(accountId));
      if (
        streak.count >= settings.lossStreakLimit &&
        streak.lastLossAt != null &&
        Date.now() - streak.lastLossAt < settings.cooldownMinutes * 60_000
      ) {
        const minsLeft = Math.ceil(
          (settings.cooldownMinutes * 60_000 - (Date.now() - streak.lastLossAt)) / 60_000,
        );
        return {
          ok: false,
          sizeSol: 0,
          paper,
          signature: null,
          error: `Cooling down after ${streak.count} straight losses — buying resumes in ~${minsLeft}m.`,
        };
      }
    }

    const validated = validateBuyAmount(String(sizeSol));
    if (!validated.ok || !validated.lamports) {
      return {
        ok: false,
        sizeSol,
        paper,
        signature: null,
        error: validated.error ?? `Invalid buy size ${sizeSol} SOL.`,
      };
    }
    const solLamports = validated.lamports;

    // Bankroll protection: stop the bot if equity / drawdown / session loss
    // are breached. Open positions are marked at cost so a fresh fill does not
    // look like a 100% loss.
    const cfg = loadBankrollConfig(accountId);
    if (cfg.enabled && settings.autoTrade) {
      const closedTrades = loadClosedTrades(accountId);
      const realizedLoss = Math.max(
        0,
        closedTrades.filter((t) => t.pnlSol < 0).reduce((s, t) => s + t.pnlSol, 0) * -1,
      );
      const result = evaluateBankroll({
        accountId,
        bankrollSol: balanceSol ?? 0,
        positionsValueSol: openCostNow,
        realizedLossSessionSol: realizedLoss,
        cfg,
      });
      if (result.killSwitch && result.killSwitchReason) {
        appendBotLog(accountId, {
          kind: "error",
          message: `KILL SWITCH: ${result.killSwitchReason}`,
        });
        return {
          ok: false,
          sizeSol,
          paper,
          signature: null,
          error: result.killSwitchReason,
          killSwitch: true,
        };
      }
    }

    const preQuote = await quoteTrade({
      connection,
      mint: candidate.mint,
      user: wallet.publicKey ?? DUMMY_USER,
      side: "buy",
      solLamports,
      slippagePct,
    });

    // Price-impact guard: a thin curve can eat the whole edge before the
    // position even opens. Refuse the entry rather than pay for it.
    if (settings.maxPriceImpactPct > 0 && preQuote.priceImpactBps != null) {
      const impactPct = preQuote.priceImpactBps / 100;
      if (impactPct > settings.maxPriceImpactPct) {
        appendBotLog(accountId, {
          kind: "risk_skip",
          mint: candidate.mint,
          symbol: candidate.symbol,
          message: `skipped: price impact ${impactPct.toFixed(1)}% > limit ${settings.maxPriceImpactPct}%`,
        });
        return {
          ok: false,
          sizeSol,
          paper,
          signature: null,
          error: `Price impact ${impactPct.toFixed(1)}% exceeds your ${settings.maxPriceImpactPct}% limit — entry skipped.`,
        };
      }
    }

    let tokenAmountRaw: string;
    let fillLamports: string;
    let signature: string | null = null;

    if (paper) {
      if (wallet.publicKey) {
        const { receipt } = await simulateAndSend({
          connection,
          wallet,
          mint: candidate.mint,
          side: "buy",
          solLamports,
          slippagePct,
          paper: true,
          preQuote,
        });
        tokenAmountRaw = receipt.tokenAmountRaw;
        fillLamports = receipt.solLamports;
        signature = receipt.signature;
      } else {
        tokenAmountRaw = preQuote.tokenAmountRaw;
        fillLamports = preQuote.solLamports;
      }
    } else {
      if (!wallet.publicKey) {
        return {
          ok: false,
          sizeSol,
          paper,
          signature: null,
          error: "Connect a Solana wallet first. This app never asks for a private key.",
        };
      }
      const { lamports: bal } = await getBalanceWithFallback(connection, wallet.publicKey);
      const bufferLamports = Math.round(MIN_SOL_RESERVED_FOR_FEES * 1e9);
      const need = solLamports.toNumber() + bufferLamports;
      if (bal < need) {
        return {
          ok: false,
          sizeSol,
          paper,
          signature: null,
          error: `Insufficient SOL: wallet ${(bal / 1e9).toFixed(4)} SOL, need ~${(need / 1e9).toFixed(4)} SOL (size + ~${MIN_SOL_RESERVED_FOR_FEES} SOL for ATA rent + fees).`,
        };
      }
      const { receipt } = await simulateAndSend({
        connection,
        wallet,
        mint: candidate.mint,
        side: "buy",
        solLamports,
        slippagePct,
        paper: false,
        preQuote,
      });
      tokenAmountRaw = receipt.tokenAmountRaw;
      fillLamports = receipt.solLamports;
      signature = receipt.signature;
    }

    upsertPositionFromFill({
      accountId,
      mint: candidate.mint,
      name: candidate.name,
      symbol: candidate.symbol,
      decimals: TOKEN_DECIMALS,
      side: "buy",
      tokenAmountRaw: new BN(tokenAmountRaw),
      solLamports: new BN(fillLamports),
      signature,
      paper,
      creator: candidate.coin?.creator ?? undefined,
    });

    // Stamp the run's exit rules so TpSlWatcher can close this position.
    const sessNow = loadBotSession(accountId);
    updatePositionMeta(accountId, candidate.mint, {
      takeProfitPct: sessNow?.tpPct ?? settings.takeProfitPct,
      stopLossPct: sessNow?.slPct ?? settings.stopLossPct,
      managed: true,
    });

    const trades = recordTradesDone(accountId);
    capped = trades.capped;
    if (capped) removeScoped(accountId, BOT_SESSION_KEY);

    recordPipelineSpend(accountId, sizeSol);
    appendPipelineLog(accountId, {
      mint: candidate.mint,
      name: candidate.name,
      symbol: candidate.symbol,
      stage: "approved",
      reason: paper
        ? `paper fill ${sizeSol} SOL (simulate mode)`
        : signature
          ? `live buy ${sizeSol} SOL sig ${signature}`
          : `live buy ${sizeSol} SOL`,
      scores: candidate.scores,
      timestamp: Date.now(),
    });
    removeCandidate(accountId, candidate.mint);
    appendBotLog(accountId, {
      kind: signature ? "buy_live" : "buy_paper",
      mint: candidate.mint,
      symbol: candidate.symbol,
      sizeSol,
      signature: signature ?? undefined,
      message: paper
        ? `paper fill ${sizeSol} SOL (simulate mode)`
        : signature
          ? `live buy ${sizeSol} SOL`
          : `paper buy ${sizeSol} SOL`,
    });
    if (capped) {
      appendBotLog(accountId, {
        kind: "stop",
        message: `trade cap reached (${trades.done}/${trades.maxTrades}) — buying stopped; open positions keep their TP/SL.`,
      });
    }

    return { ok: true, sizeSol, paper, signature, capped };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    appendBotLog(accountId, {
      kind: "error",
      mint: candidate.mint,
      symbol: candidate.symbol,
      message: `buy failed: ${message}`,
    });
    return { ok: false, sizeSol, paper, signature: null, error: message, capped };
  }
}
