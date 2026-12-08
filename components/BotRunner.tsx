"use client";

import { useEffect, useRef } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { useSettings } from "./SettingsProvider";
import { useActiveAccountId } from "./AccountsProvider";
import { appendBotLog } from "@/lib/bot-log";
import { BOT_SESSION_KEY } from "@/lib/constants";
import { removeScoped } from "@/lib/accounts";
import { getBalanceWithFallback } from "@/lib/connection";
import { loadCandidates } from "@/lib/pipeline-log";
import { loadPositions } from "@/lib/positions";
import { computeTradePlan, liveTradeSizeSol } from "@/lib/risk-sizing";
import { getSolUsd } from "@/lib/token-value";
import { executeBotBuy, loadBotSession } from "@/lib/bot-exec";
import { runPipelineForList } from "@/lib/pipeline-run";
import type { AppSettings } from "@/lib/settings";
import type { PumpCoin } from "@/lib/types";

const TICK_MS = 5_000;
/** Minimum spacing between bot buys: never drain the bankroll in one tick. */
const BUY_PACE_MS = 60_000;
/** A queued candidate older than this is stale and is not bought. */
const CANDIDATE_TTL_MS = 10 * 60_000;

/**
 * Global auto-trade runner.
 *
 * Before this existed the buy loop lived inside the Watch page, so the bot only
 * traded while that page was open — the "Bot running" pill on every other page
 * was decorative. This component is mounted once in Providers and executes the
 * queue from wherever the user is.
 */
export function BotRunner() {
  const wallet = useWallet();
  const { connection } = useConnection();
  const { settings, update } = useSettings();
  const accountId = useActiveAccountId();

  const busyRef = useRef(false);
  const lastBuyAtRef = useRef(0);
  const failedRef = useRef<Map<string, number>>(new Map());

  // Keep the latest context values in a ref so the interval does not have to
  // be torn down and recreated on every settings render.
  const ctxRef = useRef({ settings, update, wallet, connection, accountId });
  ctxRef.current = { settings, update, wallet, connection, accountId };

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;

    const stopBuying = (reason: string) => {
      const ctx = ctxRef.current;
      appendBotLog(accountId, {
        kind: "stop",
        message: `${reason} — buying stopped; open positions keep their TP/SL.`,
      });
      ctx.update({ autoTrade: false });
      removeScoped(accountId, BOT_SESSION_KEY);
    };

    const tick = async () => {
      const ctx = ctxRef.current;
      const s: AppSettings = ctx.settings;
      if (cancelled || busyRef.current) return;
      if (!s.autoTrade || !s.pipelineEnabled) return;
      if (!ctx.wallet.connected || !ctx.wallet.publicKey) return;
      if (Date.now() - lastBuyAtRef.current < BUY_PACE_MS) return;

      const session = loadBotSession(accountId);
      if (!session) return;

      const done = session.tradesDone ?? 0;
      if (session.maxTrades && done >= session.maxTrades) {
        stopBuying(`trade cap reached (${done}/${session.maxTrades})`);
        return;
      }

      const positions = loadPositions(accountId);
      const openLimit = Math.min(
        session.maxOpenPos ?? s.maxOpenPositions,
        s.maxOpenPositions,
      );
      if (openLimit > 0 && positions.length >= openLimit) return;

      const openCost = positions.reduce(
        (sum, p) => sum + Number(p.costLamports) / 1e9,
        0,
      );

      let balanceSol: number;
      try {
        const { lamports } = await getBalanceWithFallback(ctx.connection, ctx.wallet.publicKey);
        balanceSol = lamports / 1e9;
      } catch {
        return;
      }
      if (cancelled) return;

      const solUsd = await getSolUsd();
      const plan = computeTradePlan({ balanceSol, profile: "balanced", solUsd });
      const size = liveTradeSizeSol({
        plan,
        userCapSol: s.maxPositionSol,
        openCostSol: openCost,
      });
      if (size <= 0) return;

      const now = Date.now();
      const next = loadCandidates(accountId)
        .filter((c) => now - c.queuedAt < CANDIDATE_TTL_MS)
        .filter((c) => now - (failedRef.current.get(c.mint) ?? 0) > CANDIDATE_TTL_MS)
        .sort((a, b) => b.totalScore - a.totalScore)[0];
      if (!next) return;

      busyRef.current = true;
      lastBuyAtRef.current = now;
      try {
        const res = await executeBotBuy({
          accountId,
          candidate: next,
          paper: session.simulate,
          settings: s,
          connection: ctx.connection,
          wallet: ctx.wallet,
          solUsd,
        });
        if (!res.ok) {
          failedRef.current.set(next.mint, Date.now());
          if (res.capped || res.killSwitch) {
            stopBuying(res.error ?? "bankroll protection tripped");
          }
        }
      } finally {
        busyRef.current = false;
      }
    };

    void tick();
    const id = setInterval(() => void tick(), TICK_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [accountId]);

  // While the bot is running it also scans new launches, so the pipeline keeps
  // finding candidates when the Watch page is not open.
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    const scan = async () => {
      const ctx = ctxRef.current;
      if (!ctx.settings.autoTrade || !ctx.settings.pipelineEnabled) return;
      if (!loadBotSession(accountId)) return;
      try {
        const res = await fetch("/api/coins?sort=created_timestamp", { cache: "no-store" });
        const json = (await res.json()) as { coins?: PumpCoin[]; error?: string };
        if (cancelled || !res.ok || json.error || !json.coins?.length) return;
        let balanceSol: number | null = null;
        if (ctx.wallet.publicKey) {
          try {
            balanceSol =
              (await getBalanceWithFallback(ctx.connection, ctx.wallet.publicKey)).lamports /
              1e9;
          } catch {
            balanceSol = null;
          }
        }
        const solUsd = await getSolUsd();
        if (cancelled) return;
        runPipelineForList({
          accountId,
          settings: ctx.settings,
          list: json.coins,
          balanceSol,
          solUsd,
        });
      } catch {
        // retry on the next scan
      }
    };
    void scan();
    const id = setInterval(() => void scan(), 20_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [accountId]);

  return null;
}
