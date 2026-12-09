"use client";

import { appendBotLog } from "./bot-log";
import { computeTradePlan, liveTradeSizeSol } from "./risk-sizing";
import { loadPositions } from "./positions";
import { loadLearningSnapshot } from "./learning";
import { loadClosedTrades } from "./stats";
import { recordMomentumSample, type CoinMomentum } from "./momentum";
import {
  appendPipelineLog,
  isStickyStage,
  lastLogByMint,
  loadCandidates,
  loadDailyRisk,
  loadPipelineLog,
  saveCandidates,
  upsertCandidate,
} from "./pipeline-log";
import {
  ageMinutesOf,
  bondingCurvePctOf,
  decisionToCandidate,
  decisionToLog,
  evaluateLaunchBatch,
} from "./pipeline";
import type { AppSettings } from "./settings";
import type { PipelineCandidate, PipelineLogEntry, PumpCoin } from "./types";

function creatorStatsOf(
  accountId: string,
): Record<string, { wins: number; losses: number }> {
  const out: Record<string, { wins: number; losses: number }> = {};
  for (const t of loadClosedTrades(accountId)) {
    if (!t.creator) continue;
    const rec = out[t.creator] ?? { wins: 0, losses: 0 };
    if (t.pnlSol > 0) rec.wins += 1;
    else if (t.pnlSol < 0) rec.losses += 1;
    out[t.creator] = rec;
  }
  return out;
}

function openCostByMint(accountId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of loadPositions(accountId)) {
    out[p.mint] = Number(p.costLamports) / 1e9;
  }
  return out;
}

/**
 * Score one batch of launches and update the stored pipeline log + candidate
 * queue. Pure-ish: reads storage, writes storage, returns the new state so the
 * caller can mirror it into React state.
 *
 * Sizing is fee-aware and cash-aware: the per-trade cap comes from the live
 * balance and is further reduced by open positions and already-queued
 * candidates, so a small wallet cannot over-commit.
 */
export function runPipelineForList(args: {
  accountId: string;
  settings: AppSettings;
  list: PumpCoin[];
  now?: number;
  balanceSol?: number | null;
  solUsd?: number | null;
}): {
  log: PipelineLogEntry[];
  candidates: PipelineCandidate[];
  popping: CoinMomentum[];
} {
  const { accountId, settings, list } = args;
  if (!settings.pipelineEnabled) {
    return {
      log: loadPipelineLog(accountId),
      candidates: loadCandidates(accountId),
      popping: [],
    };
  }
  const now = args.now ?? Date.now();
  const log = loadPipelineLog(accountId);
  const seen = lastLogByMint(log);
  const pending = loadCandidates(accountId);
  const pendingSol = pending.reduce((s, c) => s + c.sizeSol, 0);
  const positions = loadPositions(accountId);
  const openCostSol = positions.reduce(
    (s, p) => s + Number(p.costLamports) / 1e9,
    0,
  );

  const plan = computeTradePlan({
    balanceSol: args.balanceSol,
    profile: "balanced",
    solUsd: args.solUsd,
  });
  const perTradeCap =
    args.balanceSol == null
      ? settings.maxPositionSol
      : liveTradeSizeSol({
          plan,
          userCapSol: settings.maxPositionSol,
          openCostSol,
        });
  const freeCash =
    args.balanceSol == null
      ? undefined
      : Math.max(0, plan.spendableSol - openCostSol - pendingSol);
  const effectiveSettings = { ...settings, maxPositionSol: perTradeCap };

  const popping = recordMomentumSample(list);
  const momentumByMint: Record<string, number> = {};
  for (const m of popping) momentumByMint[m.mint] = m.score;

  const decisions = evaluateLaunchBatch(list, effectiveSettings, {
    // Realized losses today — not cumulative spend, which never resets after a
    // winning round trip.
    dailyAtRiskSol: loadDailyRisk(accountId, now).realizedLossSol,
    openCostByMint: openCostByMint(accountId),
    openPositionsCount: positions.length,
    availableSol: freeCash,
    now,
    momentumByMint,
    creatorStats: settings.blacklistRepeatLosers ? creatorStatsOf(accountId) : undefined,
    learning: loadLearningSnapshot(accountId),
  });

  let nextLog = log;
  let nextCandidates = pending;
  const queuedMints = new Set(nextCandidates.map((c) => c.mint));

  list.forEach((coin, i) => {
    const decision = decisions[i];
    const prev = seen.get(coin.mint);
    if (prev && (prev.stage === "approved" || prev.stage === "rejected")) return;
    if (prev && prev.stage === "queued" && queuedMints.has(coin.mint)) {
      nextCandidates = nextCandidates.map((c) =>
        c.mint === coin.mint
          ? {
              ...c,
              ageMinutes: ageMinutesOf(coin, now),
              bondingCurvePct: bondingCurvePctOf(coin),
            }
          : c,
      );
      return;
    }
    if (prev && isStickyStage(prev.stage, prev.reason) && prev.stage !== "queued") return;

    const entry = decisionToLog(coin, decision, now);
    const shouldWrite =
      !prev ||
      prev.stage !== entry.stage ||
      prev.reason !== entry.reason ||
      entry.stage === "queued";
    if (shouldWrite) {
      nextLog = appendPipelineLog(accountId, entry);
      seen.set(coin.mint, entry);
    }
    if (decision.action === "queue") {
      const cand = decisionToCandidate(coin, decision, now);
      if (cand) {
        nextCandidates = upsertCandidate(accountId, cand);
        queuedMints.add(cand.mint);
        appendBotLog(accountId, {
          kind: "candidate_queued",
          mint: coin.mint,
          symbol: coin.symbol,
          sizeSol: cand.sizeSol,
          message: `queued at score ${cand.totalScore.toFixed(3)} / size ${cand.sizeSol} SOL`,
        });
      }
    } else if (shouldWrite) {
      const skipKind =
        entry.stage === "filter"
          ? "filter_skip"
          : entry.stage === "risk"
            ? "risk_skip"
            : entry.stage === "score"
              ? "score_skip"
              : entry.stage === "risk_limit"
                ? "daily_limit_skip"
                : null;
      if (skipKind) {
        appendBotLog(accountId, {
          kind: skipKind,
          mint: coin.mint,
          symbol: coin.symbol,
          message: entry.reason,
        });
      }
    }
  });

  saveCandidates(accountId, nextCandidates);
  return { log: nextLog, candidates: nextCandidates, popping };
}
