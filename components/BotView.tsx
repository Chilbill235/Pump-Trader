"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import BN from "bn.js";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import {
  appendBotLog,
  botLogKindLabel,
  loadBotLog,
  type BotLogEntry,
} from "@/lib/bot-log";
import { getBalanceWithFallback } from "@/lib/connection";
import {
  computeStats,
  loadClosedTrades,
  loadEquityCurve,
  pushEquityPoint,
  bnToSol,
  getPeakEquity,
  updatePeakEquity,
  appendClosedTrade,
  updateClosedTradeNote,
  getStartBankroll,
  setStartBankroll,
  resetStatsForNewSession,
  type EquityPoint,
  type ClosedTrade,
  type Stats,
} from "@/lib/stats";
import { recordPipelineLoss } from "@/lib/pipeline-log";
import {
  DEFAULT_BANKROLL_CONFIG,
  evaluateBankroll,
  loadBankrollConfig,
  saveBankrollConfig,
  type BankrollConfig,
} from "@/lib/bankroll";
import { loadLearningSnapshot, recomputeLearningNow, type LearningSnapshot } from "@/lib/learning";
import { BOT_SESSION_KEY } from "@/lib/constants";
import { safeReadScoped, removeScoped } from "@/lib/accounts";
import { loadPositions, pnlPct } from "@/lib/positions";
import { quoteTokenToSol } from "@/lib/token-value";
import { CoinImage } from "./CoinImage";
import { ConfirmDialog } from "./ConfirmDialog";
import { notify } from "./NotificationProvider";
import { useSettings } from "./SettingsProvider";
import { useActiveAccountId } from "./AccountsProvider";
import { useWalletData } from "./WalletDataProvider";
import { fetchJupiterUsdPrice } from "@/lib/jupiter";
import { formatSolUnits, setSolUsdPrice } from "@/lib/currency";

const POLL_MS = 12_000;

type BotSession = {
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
};

export function BotView() {
  const wallet = useWallet();
  const { connection } = useConnection();
  const { settings, update } = useSettings();
  const accountId = useActiveAccountId();
  const walletData = useWalletData();
  const [log, setLog] = useState<BotLogEntry[]>([]);
  const [session, setSession] = useState<BotSession | null>(null);
  const [positionsPnl, setPositionsPnl] = useState<
    Array<{ mint: string; symbol: string; name: string; pnlPct: number | null; valueSol: number | null; costSol: number }>
  >([]);
  const [bankrollSol, setBankrollSol] = useState<number | null>(null);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [totalHoldingsUsd, setTotalHoldingsUsd] = useState<number | null>(null);
  const [closedTrades, setClosedTrades] = useState<ClosedTrade[]>([]);
  const [equityCurve, setEquityCurve] = useState<EquityPoint[]>([]);
  const [bankrollCfg, setBankrollCfg] = useState<BankrollConfig>(DEFAULT_BANKROLL_CONFIG);
  const [learning, setLearning] = useState<LearningSnapshot>(loadLearningSnapshot(null));
  const [resetOpen, setResetOpen] = useState(false);
  const realizedLossRef = useRef<number>(0);
  const lastEquitiesRef = useRef<{ mint: string; qty: number; cost: number }[]>([]);

  const reload = useCallback(() => {
    if (!accountId) return;
    setLog(loadBotLog(accountId));
    try {
      const raw = safeReadScoped<BotSession | null>(accountId, BOT_SESSION_KEY, null);
      setSession(raw);
    } catch {
      setSession(null);
    }
    setClosedTrades(loadClosedTrades(accountId));
    setEquityCurve(loadEquityCurve(accountId));
    setBankrollCfg(loadBankrollConfig(accountId));
    setLearning(recomputeLearningNow(accountId));
  }, [accountId]);

  useEffect(() => {
    reload();
    const onStorage = () => reload();
    window.addEventListener("storage", onStorage);
    const t = setInterval(reload, 3000);
    return () => {
      window.removeEventListener("storage", onStorage);
      clearInterval(t);
    };
  }, [reload]);

  const refreshLive = useCallback(async () => {
    try {
      if (wallet.publicKey) {
        const { lamports } = await getBalanceWithFallback(connection, wallet.publicKey);
        setBankrollSol(lamports / 1e9);
      } else {
        setBankrollSol(null);
      }
    } catch {
      // ignore
    }
    try {
      const res = await fetch("/api/sol-price", { cache: "no-store" });
      const j = (await res.json()) as { usd?: number | null };
      setSolUsd(j.usd ?? null);
      setSolUsdPrice(j.usd ?? null);
    } catch {
      // ignore
    }
  }, [connection, wallet.publicKey]);

  useEffect(() => {
    void refreshLive();
    const id = setInterval(() => void refreshLive(), POLL_MS);
    return () => clearInterval(id);
  }, [refreshLive]);

  useEffect(() => {
    let cancelled = false;
    const compute = async () => {
      if (!walletData.holdings.length) {
        setTotalHoldingsUsd(null);
        return;
      }
      const mints = walletData.holdings.map((h) => h.mint);
      const prices = await fetchJupiterUsdPrice(mints);
      let total = 0;
      for (const h of walletData.holdings) {
        const p = prices[h.mint];
        if (p != null && Number.isFinite(p) && p > 0) {
          total += h.uiAmount * p;
        }
      }
      if (!cancelled) setTotalHoldingsUsd(total);
    };
    void compute();
    const id = setInterval(compute, 30_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [walletData.holdings]);

  const refreshPositions = useCallback(async () => {
    if (!accountId) return;
    const positions = loadPositions(accountId);
    const enriched = await Promise.all(
      positions.map(async (p) => {
        const costSol = bnToSol(new BN(p.costLamports));
        try {
          const q = await quoteTokenToSol({
            connection,
            mint: p.mint,
            tokenAmountRaw: p.tokenAmountRaw,
            user: wallet.publicKey,
            slippagePct: settings.slippagePct,
            solUsd: solUsd,
          });
          if (q.solLamports) {
            const valueSol = Number(new BN(q.solLamports).toString()) / 1e9;
            const pct = pnlPct(new BN(p.costLamports), new BN(q.solLamports));
            return {
              mint: p.mint,
              symbol: p.symbol,
              name: p.name,
              pnlPct: pct,
              valueSol,
              costSol,
            };
          }
          return { mint: p.mint, symbol: p.symbol, name: p.name, pnlPct: null, valueSol: null, costSol };
        } catch {
          return { mint: p.mint, symbol: p.symbol, name: p.name, pnlPct: null, valueSol: null, costSol };
        }
      }),
    );
    setPositionsPnl(enriched);

    const previous = new Map(lastEquitiesRef.current.map((e) => [e.mint, e]));
    const current = enriched.map((e) => ({ mint: e.mint, qty: 0, cost: e.costSol }));
    current.forEach((c) => {
      const prev = previous.get(c.mint);
      if (prev && prev.cost > 0 && c.cost === 0) {
        // realized PnL is recomputed in the closed-trade effect below
      }
    });
    lastEquitiesRef.current = current;
  }, [connection, wallet.publicKey, settings.slippagePct, accountId, solUsd]);

  useEffect(() => {
    void refreshPositions();
    const id = setInterval(() => void refreshPositions(), POLL_MS);
    return () => clearInterval(id);
  }, [refreshPositions]);

  useEffect(() => {
    if (!accountId) return;
    if (bankrollSol == null) return;
    const positionsValueSol = positionsPnl.reduce((s, p) => s + (p.valueSol ?? 0), 0);
    const equity = bankrollSol + positionsValueSol;
    const realizedPnlSol = closedTrades.reduce((s, t) => s + t.pnlSol, 0);
    const last = equityCurve[equityCurve.length - 1];
    if (!last || Date.now() - last.ts > POLL_MS - 1000) {
      const point: EquityPoint = {
        ts: Date.now(),
        bankrollSol,
        positionsValueSol,
        equitySol: equity,
        realizedPnlSol,
      };
      const next = pushEquityPoint(accountId, point);
      setEquityCurve(next);
      updatePeakEquity(accountId, equity);
      const start = getStartBankroll(accountId);
      if (start <= 0) setStartBankroll(accountId, bankrollSol);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bankrollSol, positionsPnl, accountId]);

  const realizedPnlSol = useMemo(
    () => closedTrades.reduce((s, t) => s + t.pnlSol, 0),
    [closedTrades],
  );
  realizedLossRef.current = useMemo(
    () => Math.max(0, closedTrades.filter((t) => t.pnlSol < 0).reduce((s, t) => s + t.pnlSol, 0) * -1),
    [closedTrades],
  );

  const stats: Stats = useMemo(() => {
    const positionsValueSol = positionsPnl.reduce((s, p) => s + (p.valueSol ?? 0), 0);
    const startBankrollSol = getStartBankroll(accountId) || bankrollSol || 0;
    return computeStats({
      closedTrades,
      bankrollSol: bankrollSol ?? 0,
      positionsValueSol,
      realizedPnlSol,
      startBankrollSol,
      peakEquitySol: getPeakEquity(accountId),
    });
  }, [closedTrades, bankrollSol, positionsPnl, realizedPnlSol, accountId]);

  // Kill-switch check. The drawdown threshold combines the user setting with
  // the bot's learned adjustment (tightens when cold, loosens when hot).
  const realizedLossRefValue = realizedLossRef.current;
  useEffect(() => {
    if (!session || !accountId) return;
    const learnedDrawdown = Math.max(
      0.05,
      Math.min(0.95, bankrollCfg.drawdownPct + learning.drawdownAddPct),
    );
    const result = evaluateBankroll({
      accountId,
      bankrollSol: bankrollSol ?? 0,
      positionsValueSol: positionsPnl.reduce((s, p) => s + (p.valueSol ?? 0), 0),
      realizedLossSessionSol: realizedLossRefValue,
      cfg: { ...bankrollCfg, drawdownPct: learnedDrawdown },
    });
    if (result.killSwitch && result.killSwitchReason) {
      appendBotLog(accountId, {
        kind: "error",
        message: `KILL SWITCH: ${result.killSwitchReason}`,
      });
      try {
        // Only disable this account's settings. Go through the provider so the
        // in-memory settings (and every mounted view) stop showing the bot as
        // armed immediately, instead of waiting for a reload.
        update({ autoTrade: false, autoSell: false, pipelineEnabled: false });
        removeScoped(accountId, BOT_SESSION_KEY);
      } catch {
        // ignore
      }
      setSession(null);
      reload();
    }
  }, [
    bankrollSol,
    positionsPnl,
    realizedLossRefValue,
    bankrollCfg,
    learning,
    session,
    accountId,
    reload,
    update,
  ]);

  const seenTradeIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!accountId) return;
    const sells = log.filter(
      (e) =>
        e.kind === "sell_live" ||
        e.kind === "sell_paper" ||
        e.kind === "auto_sell_paper" ||
        e.kind === "auto_sell_live",
    );
    for (const e of sells) {
      if (!e.mint) continue;
      if (seenTradeIdsRef.current.has(e.id)) continue;
      seenTradeIdsRef.current.add(e.id);
      const pos = loadPositions(accountId).find((p) => p.mint === e.mint);
      if (!pos) continue;
      const costSol = bnToSol(new BN(pos.costLamports));
      const solOut = e.sizeSol ?? 0;
      // A partial take-profit sells half the position, so the remaining
      // position's cost basis is no longer the basis of this fill. Reconstruct
      // the sold cost from the realized % the watcher logged.
      const isPartial = /partial take-profit/i.test(e.message);
      const solIn =
        isPartial && e.pnlPct != null && e.pnlPct > -100
          ? Math.max(1e-9, solOut / (1 + e.pnlPct / 100))
          : costSol;
      const pnlSol = solOut - solIn;
      const pnlPct = solIn > 0 ? (pnlSol / solIn) * 100 : 0;
      appendClosedTrade(accountId, {
        mint: e.mint,
        symbol: pos.symbol,
        ts: e.ts,
        solIn,
        solOut,
        pnlSol,
        pnlPct,
        paper: e.kind === "sell_paper" || e.kind === "auto_sell_paper",
        holdingMinutes: Math.max(0, (e.ts - pos.updatedAt) / 60000),
        creator: pos.creator,
      });
      // Feed the hard daily-loss breaker with real realized losses.
      if (pnlSol < 0) recordPipelineLoss(accountId, -pnlSol, e.ts);
      // Notify on closed trade
      const isTp = pos.takeProfitPct != null && pnlPct >= pos.takeProfitPct;
      const isSl = pos.stopLossPct != null && pnlPct <= -pos.stopLossPct;
      const title = isTp ? "Take profit hit" : isSl ? "Stop loss hit" : "Position closed";
      const body = `$${pos.symbol}: ${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(1)}% (${pnlSol >= 0 ? "+" : ""}${pnlSol.toFixed(4)} SOL)`;
      // Determine level: danger for SL, success for TP, info for others
      const level: "success" | "danger" | "info" = isSl ? "danger" : isTp ? "success" : "info";
      // We use a custom event since notify is not directly imported here
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("pump-trader:notification", {
            detail: {
              key: `close-${e.mint}-${e.ts}`,
              title,
              body,
              level,
              category: "position",
              persistent: true,
            },
          }),
        );
      }
    }
    setClosedTrades(loadClosedTrades(accountId));
    if (accountId) setLearning(recomputeLearningNow(accountId));
  }, [log, accountId]);

  function exportLog() {
    if (!accountId) return;
    const blob = new Blob([JSON.stringify({ log, closedTrades, equityCurve }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pump-trader-bot-${accountId}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function resetSessionStats() {
    if (!accountId) return;
    resetStatsForNewSession(accountId);
    setClosedTrades([]);
    setEquityCurve([]);
    reload();
    appendBotLog(accountId, { kind: "stop", message: "stats reset (new session)" });
  }

  function updateCfg(patch: Partial<BankrollConfig>) {
    if (!accountId) return;
    const next = { ...bankrollCfg, ...patch };
    setBankrollCfg(next);
    saveBankrollConfig(accountId, next);
  }

  function stopSession() {
    if (!accountId || !session) return;
    appendBotLog(accountId, { kind: "stop", message: "Bot stopped manually from the Bot page." });
    try {
      // Disable auto-trading for this account so the pipeline halts too.
      update({ autoTrade: false, autoSell: false });
      removeScoped(accountId, BOT_SESSION_KEY);
    } catch {
      removeScoped(accountId, BOT_SESSION_KEY);
    }
    setSession(null);
    notify({
      level: "info",
      category: "bot",
      title: "Bot stopped",
      body: "Auto-trading disabled. Open positions are kept.",
    });
    reload();
  }

  const walletOk = wallet.connected;
  const sessionActive = !!session;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="kicker text-neon">Autonomous</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight sm:text-[1.75rem]">
            <span className="text-gradient">Bot</span>
          </h1>
          <p className="max-w-2xl text-xs text-mute sm:text-sm">
            Real-time P&amp;L, equity curve, kill-switch, and full activity stream. Bankroll
            protection auto-stops the bot on drawdown or session loss. Scoped to this account only.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={exportLog}
            className="press rounded-md border border-line bg-ink-850 px-3 py-1.5 font-mono text-[11px] text-mute hover:border-neon hover:text-neon focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon"
          >
            Export
          </button>
          <button
            type="button"
            onClick={() => setResetOpen(true)}
            className="press rounded-md border border-line bg-ink-850 px-3 py-1.5 font-mono text-[11px] text-mute hover:border-danger hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger"
          >
            Reset session
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Session"
          value={
            sessionActive
              ? `running ${humanizeAge(Date.now() - session!.startedAt)}`
              : walletOk
                ? "idle"
                : "connect wallet"
          }
          tone={sessionActive ? "neon" : "mute"}
          sub={sessionActive ? (session.simulate ? "SIMULATE" : "LIVE MAINNET") : undefined}
        />
        <StatCard
          label="Equity"
          value={formatSolUnits(stats.equitySol, settings.currency ?? "SOL", 4)}
          sub={
            solUsd != null
              ? `≈ $${(stats.equitySol * solUsd).toFixed(2)} · SOL $${solUsd.toFixed(2)}`
              : bankrollSol != null
                ? `${bankrollSol.toFixed(4)} SOL bankroll`
                : walletOk
                  ? "loading…"
                  : "connect wallet to load"
          }
          tone={stats.equitySol >= (getStartBankroll(accountId) || 0) ? "neon" : "danger"}
        />
        {totalHoldingsUsd != null ? (
          <StatCard
            label="Total holdings"
            value={`≈ $${totalHoldingsUsd.toFixed(2)}`}
            sub={
              solUsd != null && bankrollSol != null
                ? `${bankrollSol.toFixed(4)} SOL · ${walletData.holdings.length} tokens`
                : walletData.holdings.length > 0
                  ? `${walletData.holdings.length} tokens`
                  : "loading…"
            }
            tone="mute"
          />
        ) : (
          <StatCard
            label="Wallet"
            value={walletOk ? "connected" : "disconnected"}
            sub={walletData.error ?? walletData.holdings.length > 0 ? `${walletData.holdings.length} tokens` : "loading…"}
            tone={walletOk ? "neon" : "danger"}
          />
        )}
        <StatCard
          label="Realized PnL"
          value={formatSolUnits(stats.realizedPnlSol, settings.currency ?? "SOL", 4)}
          sub={`${(stats.realizedPnlPct * 100).toFixed(2)}% from start · drawdown ${(stats.drawdownPct * 100).toFixed(1)}%`}
          tone={stats.realizedPnlSol > 0 ? "neon" : stats.realizedPnlSol < 0 ? "danger" : "mute"}
        />
      </div>

      {closedTrades.length > 0 ? (
        <section className="panel">
          <header className="panel-head">
            <h2 className="font-mono text-[11px] uppercase tracking-widest text-mute">
              Performance
            </h2>
            <span className="kicker">{closedTrades.length} closed</span>
          </header>
          <div className="grid grid-cols-2 gap-2 p-3 sm:grid-cols-3 lg:grid-cols-6">
            <PerfTile
              label="Profit factor"
              value={stats.profitFactor > 0 ? stats.profitFactor.toFixed(2) : "—"}
              tone={
                stats.profitFactor >= 1.5
                  ? "text-neon"
                  : stats.profitFactor > 0 && stats.profitFactor < 1
                    ? "text-danger"
                    : "text-white"
              }
              hint="gross wins / gross losses"
            />
            <PerfTile
              label="Expectancy"
              value={`${stats.expectancySol >= 0 ? "+" : ""}${stats.expectancySol.toFixed(4)}`}
              tone={
                stats.expectancySol > 0
                  ? "text-neon"
                  : stats.expectancySol < 0
                    ? "text-danger"
                    : "text-white"
              }
              hint="avg SOL per trade"
            />
            <PerfTile
              label="Win rate"
              value={`${(stats.winRate * 100).toFixed(0)}%`}
              tone={stats.winRate >= 0.5 ? "text-neon" : "text-warn"}
              hint={`${stats.wins}W / ${stats.losses}L`}
            />
            <PerfTile
              label="Loss streak"
              value={String(stats.consecutiveLosses)}
              tone={
                settings.lossStreakLimit > 0 &&
                stats.consecutiveLosses >= settings.lossStreakLimit
                  ? "text-danger"
                  : "text-white"
              }
              hint={
                settings.lossStreakLimit > 0
                  ? `cooldown at ${settings.lossStreakLimit}`
                  : "cooldown off"
              }
            />
            <PerfTile
              label="Avg hold"
              value={`${Math.round(stats.avgHoldMinutes)}m`}
              tone="text-white"
              hint={`${stats.consecutiveWins} win streak`}
            />
            <PerfTile
              label="Best / worst"
              value={`${stats.bestTradeSol.toFixed(3)} / ${stats.worstTradeSol.toFixed(3)}`}
              tone={stats.bestTradeSol + stats.worstTradeSol >= 0 ? "text-neon" : "text-warn"}
              hint="SOL per trade"
            />
          </div>
        </section>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-line glass">
        <header className="flex items-center justify-between border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-mute">
            Bankroll protection
          </h2>
          <label className="flex items-center gap-2 font-mono text-[11px] text-mute">
            <input
              type="checkbox"
              checked={bankrollCfg.enabled}
              onChange={(e) => updateCfg({ enabled: e.target.checked })}
              className="accent-neon"
            />
            enabled
          </label>
        </header>
        <div className="space-y-2 p-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <CfgField
            label="Equity floor (SOL)"
            value={bankrollCfg.equityFloorSol}
            step={0.01}
            min={0}
            onChange={(v) => updateCfg({ equityFloorSol: v })}
          />
          <CfgField
            label="Max drawdown (%)"
            value={bankrollCfg.drawdownPct * 100}
            step={1}
            min={1}
            max={95}
            onChange={(v) => updateCfg({ drawdownPct: v / 100 })}
          />
          <CfgField
            label="Session loss cap (SOL)"
            value={bankrollCfg.maxLossPerSessionSol}
            step={0.05}
            min={0}
            onChange={(v) => updateCfg({ maxLossPerSessionSol: v })}
          />
        </div>
        <p className="text-[11px] text-mute">
          When the bot is running, the kill-switch stops it automatically if equity drops below the
          floor, drawdown exceeds the cap, or session losses hit the limit. Control per-position
          TP/SL in the Positions view.
        </p>
        </div>
      </section>

      <LearningPanel snap={learning} />

      {session ? (
        <div className="relative overflow-hidden rounded-xl border border-line glass">
          <div
            aria-hidden
            className="pointer-events-none absolute -top-12 -right-12 h-32 w-32 rounded-full bg-info/10 blur-3xl"
          />
          <div className="relative flex flex-wrap items-center justify-between gap-2 border-b border-line-soft bg-ink-850/60 px-3 py-2">
            <p className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-widest text-mute">
              <span
                aria-hidden
                className="inline-block h-2 w-2 animate-pulse rounded-full bg-neon shadow-[0_0_8px_rgba(57,255,136,0.8)]"
              />
              Session running ·{" "}
              <span className="text-white">{humanizeAge(Date.now() - session.startedAt)}</span> ·{" "}
              <span className={session.simulate ? "text-info" : "text-danger"}>
                {session.simulate ? "SIMULATE" : "LIVE"}
              </span>
            </p>
            <button
              type="button"
              onClick={stopSession}
              className="press rounded-md border border-danger/50 bg-danger/10 px-3 py-1.5 font-mono text-xs font-semibold text-danger hover:bg-danger/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger min-h-9"
            >
              ■ Stop bot
            </button>
          </div>
          <div className="relative grid grid-cols-2 gap-2 p-3 font-mono text-[11px] sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: "Trades cap", value: String(session.maxTrades ?? "∞") },
              { label: "Per coin", value: `${session.perCoinCapSol ?? "?"} SOL` },
              { label: "Slippage", value: `${session.slippage ?? "?"}%` },
              { label: "Take profit", value: `${session.tpPct ?? "?"}%` },
              { label: "Stop loss", value: `${session.slPct ?? "?"}%` },
              { label: "Daily loss cap", value: `${session.dailyLossSol ?? "?"} SOL` },
            ].map((c) => (
              <div key={c.label} className="rounded-md border border-line bg-ink-900/60 px-2 py-1.5">
                <p className="text-[9px] uppercase tracking-widest text-mute">{c.label}</p>
                <p className="truncate text-white">{c.value}</p>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {equityCurve.length > 1 ? (
        <EquityCurve points={equityCurve} />
      ) : (
        <div className="rounded-xl border border-dashed border-line bg-ink-850 p-6 text-center text-sm text-mute">
          Equity curve will appear after ~30 seconds of bot activity. Run the bot to populate it.
        </div>
      )}

      <section className="overflow-hidden rounded-xl border border-line bg-ink-900">
        <header className="border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
          <h2 className="font-mono text-xs uppercase tracking-widest text-mute">
            Open positions · <span className="text-neon">{positionsPnl.length}</span>
          </h2>
        </header>
        {positionsPnl.length === 0 ? (
          <p className="p-6 text-center text-sm text-mute">No local positions.</p>
        ) : (
          <ul className="divide-y divide-line-soft">
            {positionsPnl.map((p) => (
              <li key={p.mint} className="flex items-center gap-3 px-3 py-2 transition-colors hover:bg-ink-850/60">
                <CoinImage src={undefined} alt={p.symbol} size={28} className="shadow-neon-sm" />
                <div className="min-w-0 flex-1">
                  <Link href={`/coin/${p.mint}`} className="hover:text-neon">
                    {p.name} <span className="font-mono text-xs text-mute">${p.symbol}</span>
                  </Link>
                  <div className="font-mono text-[11px] text-mute">
                    cost <span className="text-white">{p.costSol.toFixed(4)}</span> SOL · value{" "}
                    {p.valueSol == null ? "…" : <span className="text-white">{p.valueSol.toFixed(4)}</span>} SOL
                  </div>
                </div>
                <span
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-xs ${
                    p.pnlPct == null
                      ? "border-line bg-ink-850 text-mute"
                      : p.pnlPct > 0
                        ? "border-neon/30 bg-neon/5 text-neon"
                        : p.pnlPct < 0
                          ? "border-danger/30 bg-danger/5 text-danger"
                          : "border-line bg-ink-850 text-mute"
                  }`}
                >
                  {p.pnlPct == null ? "—" : `${p.pnlPct.toFixed(2)}%`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {closedTrades.length > 0 ? (
        <section className="overflow-hidden rounded-xl border border-line bg-ink-900">
          <header className="border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
            <h2 className="font-mono text-xs uppercase tracking-widest text-mute">
              Closed trades · <span className="text-info">{closedTrades.length}</span>
            </h2>
            <p className="mt-0.5 text-[11px] text-mute">
              Best <span className="text-neon">{stats.bestTradeSol.toFixed(3)}</span> SOL · Worst <span className="text-danger">{stats.worstTradeSol.toFixed(3)}</span> SOL
            </p>
          </header>
          <ul className="max-h-72 divide-y divide-line-soft overflow-auto scroll-thin">
            {closedTrades.slice(0, 50).map((t, i) => (
              <li key={`${t.mint}-${t.ts}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2 text-xs transition-colors hover:bg-ink-850/40">
                <span className="font-mono text-[11px] text-mute">
                  {new Date(t.ts).toLocaleTimeString()}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  <Link href={`/coin/${t.mint}`} className="hover:text-neon">
                    ${t.symbol}
                  </Link>
                </span>
                <span className="hidden font-mono text-[11px] text-mute sm:inline">
                  in {t.solIn.toFixed(3)} · out {t.solOut.toFixed(3)} · {Math.round(t.holdingMinutes)}m
                </span>
                <span
                  className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
                    t.pnlSol > 0 ? "border-neon/30 bg-neon/5 text-neon" : t.pnlSol < 0 ? "border-danger/30 bg-danger/5 text-danger" : "border-line text-mute"
                  }`}
                >
                  {t.pnlSol >= 0 ? "+" : ""}
                  {t.pnlSol.toFixed(4)} ({t.pnlPct.toFixed(1)}%)
                </span>
                {t.paper ? (
                  <span className="rounded-md border border-warn/30 bg-warn/5 px-1 py-0.5 text-[10px] text-warn">paper</span>
                ) : (
                  <span className="rounded-md border border-neon/30 bg-neon/5 px-1 py-0.5 text-[10px] text-neon">live</span>
                )}
                <TradeNote
                  trade={t}
                  onSave={(notes) => {
                    if (!accountId) return;
                    updateClosedTradeNote(accountId, { mint: t.mint, ts: t.ts, notes });
                    reload();
                  }}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-line bg-ink-900">
        <header className="border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
          <h2 className="font-mono text-xs uppercase tracking-widest text-mute">
            Activity stream · <span className="text-info">{log.length}</span>
          </h2>
        </header>
        {log.length === 0 ? (
          <p className="p-6 text-center text-sm text-mute">No events yet.</p>
        ) : (
          <ul className="max-h-[70vh] divide-y divide-line-soft overflow-auto scroll-thin">
            {log.map((e) => {
              const tone = botLogKindLabel(e.kind);
              const toneClass =
                tone.tone === "ok"
                  ? "border-neon/40 bg-neon/5 text-neon"
                  : tone.tone === "warn"
                    ? "border-warn/40 bg-warn/5 text-warn"
                    : tone.tone === "danger"
                      ? "border-danger/40 bg-danger/5 text-danger"
                      : "border-line bg-ink-850 text-mute";
              return (
                <li key={e.id} className="flex items-baseline gap-3 px-3 py-2 text-sm transition-colors hover:bg-ink-850/40">
                  <span
                    className={`shrink-0 rounded-md border px-2 py-0.5 font-mono text-[10px] uppercase ${toneClass}`}
                  >
                    {tone.label}
                  </span>
                  <span className="font-mono text-[11px] text-mute">
                    {new Date(e.ts).toLocaleTimeString()}
                  </span>
                  <span className="min-w-0 flex-1 break-words font-mono text-xs">
                    {e.mint ? (
                      <Link href={`/coin/${e.mint}`} className="hover:text-neon">
                        {e.symbol ?? e.mint.slice(0, 6)}
                      </Link>
                    ) : (
                      e.symbol
                    )}{" "}
                    {e.message}
                  </span>
                  {e.sizeSol != null ? (
                    <span className="font-mono text-[11px] text-mute">{e.sizeSol} SOL</span>
                  ) : null}
                  {e.pnlPct != null ? (
                    <span
                      className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
                        e.pnlPct > 0
                          ? "border-neon/30 bg-neon/5 text-neon"
                          : e.pnlPct < 0
                            ? "border-danger/30 bg-danger/5 text-danger"
                            : "border-line text-mute"
                      }`}
                    >
                      {e.pnlPct.toFixed(2)}%
                    </span>
                  ) : null}
                  {e.signature ? (
                    <a
                      className="font-mono text-[11px] text-mute underline hover:text-neon"
                      href={`https://solscan.io/tx/${e.signature}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      tx ↗
                    </a>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <ConfirmDialog
        open={resetOpen}
        title="Reset session stats?"
        body={
          <div className="space-y-1">
            <p>
              This clears the bot log, closed trades, equity curve, and learned state. Current
              open positions are left in place. You cannot undo this.
            </p>
            <p className="text-warn">Export the activity stream first if you want a backup.</p>
          </div>
        }
        confirmLabel="Reset session"
        danger
        onCancel={() => setResetOpen(false)}
        onConfirm={() => {
          resetSessionStats();
          setResetOpen(false);
        }}
      />
    </div>
  );
}

function PerfTile({
  label,
  value,
  tone,
  hint,
}: {
  label: string;
  value: string;
  tone: string;
  hint: string;
}) {
  return (
    <div className="rounded-md border border-line bg-ink-850/70 px-2.5 py-2">
      <p className="font-mono text-[9px] uppercase tracking-widest text-mute">{label}</p>
      <p className={`mt-0.5 truncate font-mono text-sm ${tone}`}>{value}</p>
      <p className="truncate text-[10px] text-mute-2">{hint}</p>
    </div>
  );
}

function TradeNote({
  trade,
  onSave,
}: {
  trade: ClosedTrade;
  onSave: (notes: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(trade.notes ?? "");
  useEffect(() => {
    setText(trade.notes ?? "");
  }, [trade.notes]);
  return (
    <span className="basis-full">
      {open ? (
        <span className="mt-1 flex items-center gap-1.5">
          <input
            value={text}
            onChange={(e) => setText(e.target.value.slice(0, 140))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                onSave(text);
                setOpen(false);
              }
              if (e.key === "Escape") {
                setText(trade.notes ?? "");
                setOpen(false);
              }
            }}
            placeholder="Why did this trade work or fail?"
            maxLength={140}
            autoFocus
            className="min-w-0 flex-1 rounded border border-line bg-ink-850 px-2 py-1 font-mono text-[11px] text-white outline-none focus:border-neon"
          />
          <button
            type="button"
            onClick={() => {
              onSave(text);
              setOpen(false);
            }}
            className="press rounded border border-neon/40 bg-neon/10 px-2 py-1 font-mono text-[10px] text-neon"
          >
            save
          </button>
        </span>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-0.5 block max-w-full truncate text-left font-mono text-[10px] text-mute-2 hover:text-neon"
          title={trade.notes ? "Edit journal note" : "Add a journal note"}
        >
          {trade.notes ? `✎ ${trade.notes}` : "+ note"}
        </button>
      )}
    </span>
  );
}

function LearningPanel({ snap }: { snap: LearningSnapshot }) {
  const hasData = snap.sampleSize >= 3;
  const top = Object.entries(snap.narrativeWinRate)
    .filter(([, v]) => v.wins + v.losses >= 2)
    .sort((a, b) => b[1].rate - a[1].rate)
    .slice(0, 6);
  return (
    <section className="overflow-hidden rounded-xl border border-line glass">
      <header className="mb-2 flex items-center justify-between border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
        <h2 className="font-mono text-[11px] uppercase tracking-widest text-mute">
          Adaptive learning · {snap.sampleSize} trade{snap.sampleSize === 1 ? "" : "s"} analyzed
        </h2>
        <span
          className={`rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
            snap.health > 0.7
              ? "border-neon/30 bg-neon/5 text-neon"
              : snap.health < 0.5
                ? "border-danger/30 bg-danger/5 text-danger"
                : "border-warn/30 bg-warn/5 text-warn"
          }`}
          title="Consecutive-loss-adjusted health. 1.0 = full health."
        >
          health {snap.health.toFixed(2)}
        </span>
      </header>
      <div className="p-3">
        {!hasData ? (
          <p className="text-[11px] text-mute">
            Need at least 3 closed trades before the bot can adapt. Until then it uses the
            user&apos;s exact settings without biasing.
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="rounded-md border border-line bg-ink-850 p-2.5">
              <p className="font-mono text-[10px] uppercase tracking-widest text-mute">win rate</p>
              <p className="mt-1 font-mono text-base text-white">{(snap.winRate * 100).toFixed(0)}%</p>
              <p className="mt-1 text-[11px] text-mute">
                Bot is sizing at <span className="text-zinc-200">{(snap.sizeFraction * 100).toFixed(0)}%</span> of the
                per-coin cap right now.
              </p>
            </div>
            <div className="rounded-md border border-line bg-ink-850 p-2.5">
              <p className="font-mono text-[10px] uppercase tracking-widest text-mute">signal weights</p>
              <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-mute">
                <li>momentum ×<span className="text-white">{snap.signalWeights.momentum.toFixed(2)}</span></li>
                <li>age ×<span className="text-white">{snap.signalWeights.age.toFixed(2)}</span></li>
                <li>curve ×<span className="text-white">{snap.signalWeights.curve.toFixed(2)}</span></li>
                <li>holders ×<span className="text-white">{snap.signalWeights.holders.toFixed(2)}</span></li>
              </ul>
            </div>
            <div className="rounded-md border border-line bg-ink-850 p-2.5">
              <p className="font-mono text-[10px] uppercase tracking-widest text-mute">narrative track record</p>
              {top.length === 0 ? (
                <p className="mt-1 text-[11px] text-mute">No repeats yet.</p>
              ) : (
                <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-mute">
                  {top.map(([k, v]) => (
                    <li key={k}>
                      <span className="text-white">{k}</span> · <span className={v.rate >= 0.5 ? "text-neon" : "text-danger"}>{(v.rate * 100).toFixed(0)}%</span> ({v.wins}W / {v.losses}L)
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
        {snap.drawdownAddPct !== 0 ? (
          <p className="mt-2 text-[11px] text-mute">
            {snap.drawdownAddPct > 0
              ? `Adaptive: tightening drawdown by ${(snap.drawdownAddPct * 100).toFixed(0)}% while cold.`
              : `Adaptive: loosening drawdown by ${Math.abs(snap.drawdownAddPct * 100).toFixed(0)}% while hot.`}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function StatCard({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub?: string;
  tone: "neon" | "danger" | "warn" | "mute";
}) {
  const toneClass =
    tone === "neon"
      ? "border-neon/30 bg-gradient-to-br from-neon/10 to-emerald-400/5 text-neon"
      : tone === "danger"
        ? "border-danger/30 bg-gradient-to-br from-danger/10 to-rose-400/5 text-danger"
        : tone === "warn"
          ? "border-warn/30 bg-gradient-to-br from-warn/10 to-amber-400/5 text-warn"
          : "border-line bg-ink-900 text-zinc-100";
  return (
    <div className={`relative overflow-hidden rounded-xl border p-3 ${toneClass}`}>
      <div
        aria-hidden
        className={`pointer-events-none absolute -top-8 -right-8 h-20 w-20 rounded-full blur-2xl ${
          tone === "neon" ? "bg-neon/15" : tone === "danger" ? "bg-danger/15" : tone === "warn" ? "bg-warn/15" : "bg-info/10"
        }`}
      />
      <div className="relative">
        <p className="font-mono text-[10px] uppercase tracking-widest text-mute">{label}</p>
        <p className="mt-1 break-words font-mono text-base text-white sm:text-lg">{value}</p>
        {sub ? <p className="truncate text-[11px] text-mute">{sub}</p> : null}
      </div>
    </div>
  );
}

function CfgField({
  label,
  value,
  step,
  min,
  max = Number.POSITIVE_INFINITY,
  onChange,
}: {
  label: string;
  value: number;
  step: number;
  min: number;
  max?: number;
  onChange: (v: number) => void;
}) {
  // Draft while focused so intermediate values ("0.", "0.02") are typeable.
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  return (
    <label className="block space-y-1">
      <span className="font-mono text-[10px] uppercase tracking-widest text-mute">{label}</span>
      <input
        type="number"
        value={draft}
        step={step}
        min={min}
        max={Number.isFinite(max) ? max : undefined}
        inputMode="decimal"
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          if (raw === "" || raw === "-" || raw === ".") return;
          const n = Number(raw);
          if (!Number.isFinite(n) || n < min) return;
          onChange(clamp(n));
        }}
        onBlur={() => {
          setFocused(false);
          const n = Number(draft);
          const next = draft !== "" && Number.isFinite(n) ? clamp(n) : value;
          setDraft(String(next));
          if (next !== value) onChange(next);
        }}
        className="min-h-11 w-full rounded-md border border-line bg-ink-850 px-3 py-2 font-mono text-base focus:border-neon focus:bg-ink-900 focus:outline-none sm:text-sm"
      />
    </label>
  );
}

function EquityCurve({ points }: { points: EquityPoint[] }) {
  const w = 720;
  const h = 120;
  const padding = 8;
  const min = Math.min(...points.map((p) => p.equitySol));
  const max = Math.max(...points.map((p) => p.equitySol));
  const span = Math.max(0.0001, max - min);
  const xStep = (w - padding * 2) / Math.max(1, points.length - 1);
  const path = points
    .map((p, i) => {
      const x = padding + i * xStep;
      const y = h - padding - ((p.equitySol - min) / span) * (h - padding * 2);
      return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
  const areaPath =
    path +
    ` L ${(padding + (points.length - 1) * xStep).toFixed(1)} ${h - padding}` +
    ` L ${padding} ${h - padding} Z`;
  const start = points[0].equitySol;
  const end = points[points.length - 1].equitySol;
  const delta = end - start;
  const deltaPct = start > 0 ? (delta / start) * 100 : 0;
  const tone = delta >= 0 ? "text-neon" : "text-danger";
  return (
    <section className="overflow-hidden rounded-xl border border-line glass">
      <header className="flex items-center justify-between border-b border-line-soft bg-ink-850/80 px-3 py-2 backdrop-blur">
        <h2 className="font-mono text-[11px] uppercase tracking-widest text-mute">Equity curve</h2>
        <span className={`rounded-md border px-1.5 py-0.5 font-mono text-xs ${
          delta >= 0
            ? "border-neon/30 bg-neon/5 text-neon"
            : "border-danger/30 bg-danger/5 text-danger"
        }`}>
          {delta >= 0 ? "+" : ""}
          {delta.toFixed(4)} SOL ({deltaPct.toFixed(2)}%) · {points.length} pts
        </span>
      </header>
      <div className="p-3">
      <svg viewBox={`0 0 ${w} ${h}`} className="block h-32 w-full">
        <defs>
          <linearGradient id="eq-grad" x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.4" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <g className={tone}>
          <path d={areaPath} fill="url(#eq-grad)" />
          <path
            d={path}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </g>
        <text x={padding} y={h - 1} fontSize="9" fill="currentColor" opacity="0.5" className="font-mono">
          {start.toFixed(4)} SOL
        </text>
        <text
          x={w - padding}
          y={12}
          fontSize="9"
          fill="currentColor"
          opacity="0.5"
          className="font-mono"
          textAnchor="end"
        >
          {end.toFixed(4)} SOL
        </text>
      </svg>
      </div>
    </section>
  );
}

function humanizeAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}