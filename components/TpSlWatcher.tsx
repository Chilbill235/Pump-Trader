"use client";

import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import BN from "bn.js";
import { useEffect, useState } from "react";
import { ALERTS_KEY, TPSL_FIRED_KEY } from "@/lib/constants";
import { safeReadScoped, safeWriteScoped } from "@/lib/accounts";
import { appendBotLog } from "@/lib/bot-log";
import {
  loadPositions,
  pnlPct,
  updatePositionTracker,
  upsertPositionFromFill,
} from "@/lib/positions";
import { quoteTrade, isLikelyNotPumpCoin } from "@/lib/sdk";
import { quoteTokenToSol } from "@/lib/token-value";
import { simulateAndSend } from "@/lib/trade";
import type { AppAlert, Position } from "@/lib/types";
import { useSettings } from "./SettingsProvider";
import { useActiveAccountId } from "./AccountsProvider";
import { useWalletData } from "./WalletDataProvider";
import { notify } from "./NotificationProvider";

function loadAlerts(accountId: string | null): AppAlert[] {
  if (!accountId) return [];
  return safeReadScoped<AppAlert[]>(accountId, ALERTS_KEY, []);
}

function saveAlerts(accountId: string | null, alerts: AppAlert[]): void {
  if (!accountId) return;
  safeWriteScoped(accountId, ALERTS_KEY, alerts.slice(0, 20));
}

function loadFiredKeys(accountId: string | null): Set<string> {
  if (!accountId) return new Set();
  const arr = safeReadScoped<string[]>(accountId, TPSL_FIRED_KEY, []);
  return new Set(arr);
}

function saveFiredKeys(accountId: string | null, keys: Set<string>): void {
  if (!accountId) return;
  safeWriteScoped(accountId, TPSL_FIRED_KEY, [...keys].slice(-100));
}

export function TpSlWatcher() {
  const { connection } = useConnection();
  const wallet = useWallet();
  const { settings } = useSettings();
  const accountId = useActiveAccountId();
  const walletData = useWalletData();
  const [banner, setBanner] = useState<AppAlert | null>(null);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;

    async function tick() {
      // Bot-opened positions must be watched too. They used to be skipped
      // because their own TP/SL is null, which meant the bot never sold.
      const positions = loadPositions(accountId).filter(
        (p) =>
          p.takeProfitPct != null || p.stopLossPct != null || p.managed === true,
      );
      if (positions.length === 0) return;
      for (const p of positions) {
        if (cancelled) return;
        await checkOne(p);
      }
    }

    async function checkOne(p: Position) {
      try {
        let solLamports: string | null = null;
        try {
          const q = await quoteTrade({
            connection,
            mint: p.mint,
            user: wallet.publicKey,
            side: "sell",
            tokenAmountRaw: new BN(p.tokenAmountRaw),
            slippagePct: settings.slippagePct,
          });
          solLamports = q.solLamports;
        } catch (err) {
          if (!isLikelyNotPumpCoin(err)) {
            // transient pump error → skip this tick
            return;
          }
          // non-pump position: try Jupiter price feed for value
          const v = await quoteTokenToSol({
            connection,
            mint: p.mint,
            tokenAmountRaw: p.tokenAmountRaw,
            user: wallet.publicKey,
            slippagePct: settings.slippagePct,
          });
          if (!v.usd || !v.solLamports) {
            return; // not enough data to evaluate TP/SL
          }
          solLamports = v.solLamports;
        }
        if (!solLamports) return;
        // A zero quote means there is no liquidity to price the position. Do
        // not treat that as a -100% move and dump it at the bottom.
        if (new BN(solLamports).isZero()) return;
        const pnl = pnlPct(new BN(p.costLamports), new BN(solLamports));
        // Fall back to the run's defaults for positions the bot opened.
        const tpPct = p.takeProfitPct ?? (p.managed ? settings.takeProfitPct : null);
        const slPct = p.stopLossPct ?? (p.managed ? settings.stopLossPct : null);

        // --- Trailing-stop bookkeeping ---------------------------------
        // Remember the best unrealized gain so the stop can follow the price
        // up instead of only sitting at a fixed loss level.
        const peak = Math.max(p.peakPnlPct ?? pnl, pnl);
        const peakMoved = p.peakPnlPct == null || peak > (p.peakPnlPct ?? -Infinity) + 0.25;
        const armBreakEven =
          settings.breakEvenAtPct > 0 &&
          p.breakEvenArmed !== true &&
          peak >= settings.breakEvenAtPct;
        if (peakMoved || armBreakEven) {
          updatePositionTracker(accountId, p.mint, {
            peakPnlPct: peak,
            ...(armBreakEven ? { breakEvenArmed: true } : {}),
          });
        }

        // --- Partial take-profit ---------------------------------------
        // Bank half at the first target, let the rest run on the trail. It
        // needs auto-sell and a signer; otherwise it is skipped silently.
        if (
          settings.partialTpPct > 0 &&
          p.tp1Done !== true &&
          settings.autoSell &&
          wallet.publicKey &&
          wallet.connected &&
          pnl >= settings.partialTpPct
        ) {
          const half = new BN(p.tokenAmountRaw).divn(2);
          if (half.gtn(0)) {
            try {
              const { receipt } = await simulateAndSend({
                connection,
                wallet,
                mint: p.mint,
                side: "sell",
                tokenAmountRaw: half,
                slippagePct: settings.slippagePct,
                paper: p.paper,
              });
              upsertPositionFromFill({
                accountId,
                mint: p.mint,
                name: p.name,
                symbol: p.symbol,
                decimals: p.decimals,
                side: "sell",
                tokenAmountRaw: new BN(receipt.tokenAmountRaw),
                solLamports: new BN(receipt.solLamports),
                signature: receipt.signature,
                paper: receipt.paper,
              });
              updatePositionTracker(accountId, p.mint, { tp1Done: true });
              appendBotLog(accountId, {
                kind: receipt.paper ? "auto_sell_paper" : "auto_sell_live",
                mint: p.mint,
                symbol: p.symbol,
                signature: receipt.signature ?? undefined,
                sizeSol: Number(new BN(receipt.solLamports).toString()) / 1e9,
                pnlPct: pnl,
                message: `partial take-profit: sold half at ${pnl.toFixed(1)}%`,
              });
              notify({
                level: "success",
                category: "position",
                title: `${p.symbol} partial take-profit`,
                body: `Sold half at +${pnl.toFixed(1)}%. The rest trails the stop.`,
                key: `tpsl:${p.mint}:partial`,
                href: "/positions",
              });
              walletData.refresh();
              return;
            } catch (err) {
              appendBotLog(accountId, {
                kind: "error",
                mint: p.mint,
                symbol: p.symbol,
                message: `partial take-profit failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          }
        }

        // --- Exit decision --------------------------------------------
        const sl = slPct == null ? null : Math.abs(slPct);
        const trailArmed =
          p.breakEvenArmed === true ||
          (settings.breakEvenAtPct > 0 && peak >= settings.breakEvenAtPct);
        let kind: AppAlert["kind"] | null = null;
        let exitLabel = "";
        if (
          trailArmed &&
          settings.trailingStopPct > 0 &&
          peak - pnl >= settings.trailingStopPct
        ) {
          kind = "stop-loss";
          exitLabel = "trailing stop";
        } else if (trailArmed && pnl <= 0) {
          kind = "stop-loss";
          exitLabel = "break-even stop";
        } else if (sl != null && pnl <= -sl) {
          kind = "stop-loss";
          exitLabel = "stop-loss";
        } else if (tpPct != null && pnl >= tpPct) {
          kind = "take-profit";
          exitLabel = "take-profit";
        }
        if (!kind) return;

        const pnlBucket = kind === "take-profit" ? Math.floor(pnl) : Math.ceil(pnl);
        const key = `${p.mint}:${kind}:${pnlBucket}`;
        const fired = loadFiredKeys(accountId);
        if (fired.has(key)) return;
        fired.add(key);
        saveFiredKeys(accountId, fired);

        appendBotLog(accountId, {
          kind: kind === "take-profit" ? "tp_hit" : "sl_hit",
          mint: p.mint,
          symbol: p.symbol,
          sizeSol: Number(new BN(p.costLamports).toString()) / 1e9,
          pnlPct: pnl,
          message: `${exitLabel} (${pnl.toFixed(2)}%)`,
        });
        let autoSold = false;
        // The position's own paper/live flag decides how it closes. Using the
        // global simulate setting here marked live positions as "sold" in paper
        // mode and dropped them from tracking while the tokens stayed.
        const autoSellPaper = p.paper;
        if (settings.autoSell && wallet.publicKey && wallet.connected) {
          try {
            const { receipt } = await simulateAndSend({
              connection,
              wallet,
              mint: p.mint,
              side: "sell",
              tokenAmountRaw: new BN(p.tokenAmountRaw),
              slippagePct: settings.slippagePct,
              paper: autoSellPaper,
            });
            upsertPositionFromFill({
              accountId,
              mint: p.mint,
              name: p.name,
              symbol: p.symbol,
              decimals: p.decimals,
              side: "sell",
              tokenAmountRaw: new BN(receipt.tokenAmountRaw),
              solLamports: new BN(receipt.solLamports),
              signature: receipt.signature,
              paper: receipt.paper,
            });
            autoSold = true;
            appendBotLog(accountId, {
              kind: receipt.paper ? "auto_sell_paper" : "auto_sell_live",
              mint: p.mint,
              symbol: p.symbol,
              signature: receipt.signature ?? undefined,
              sizeSol: Number(new BN(receipt.solLamports).toString()) / 1e9,
              message: receipt.paper
                ? `paper auto-sell at ${pnl.toFixed(2)}%`
                : `live auto-sell at ${pnl.toFixed(2)}%`,
            });
            walletData.refresh();
          } catch (err) {
            autoSold = false;
            // Release the fired key so the next tick retries the exit instead
            // of silently holding a position that hit its stop.
            const keys = loadFiredKeys(accountId);
            keys.delete(key);
            saveFiredKeys(accountId, keys);
            appendBotLog(accountId, {
              kind: "error",
              mint: p.mint,
              symbol: p.symbol,
              message: `auto-sell failed (will retry): ${err instanceof Error ? err.message : String(err)}`,
            });
            console.error(`[TpSlWatcher] auto-sell failed for ${p.mint}:`, err);
          }
        }

        const alert: AppAlert = {
          id: key,
          mint: p.mint,
          symbol: p.symbol,
          kind,
          pnlPct: pnl,
          at: Date.now(),
          autoSold,
          message: autoSold
            ? `${p.symbol} ${exitLabel} hit (${pnl.toFixed(1)}%). Auto-sell ${autoSellPaper ? "paper-filled" : "submitted"}.`
            : `${p.symbol} ${exitLabel} hit (${pnl.toFixed(1)}%). Auto-sell ${settings.autoSell ? "failed" : "is OFF"} — this is an alert only.`,
        };
        const next = [alert, ...loadAlerts(accountId)];
        saveAlerts(accountId, next);
        if (!cancelled) setBanner(alert);
        notify({
          level: kind === "take-profit" ? "success" : "warn",
          category: "position",
          title: `${p.symbol} ${exitLabel} hit`,
          body: `${pnl.toFixed(2)}% · ${
            autoSold
              ? autoSellPaper
                ? "paper auto-sell recorded"
                : "auto-sell submitted"
              : settings.autoSell
                ? "auto-sell failed"
                : "auto-sell is OFF"
          }`,
          key: `tpsl:${p.mint}:${kind}:${pnlBucket}`,
          href: "/positions",
          actions: autoSold
            ? [
                { id: "view", label: "View", href: "/positions", tone: "primary" },
              ]
            : [
                { id: "view", label: "View", href: "/positions", tone: "default" },
                { id: "sell-now", label: "Sell now", href: `/coin/${p.mint}`, tone: "primary" },
              ],
          push: true,
          persistent: true,
        });
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          try {
            new Notification(`${p.symbol} ${exitLabel} hit`, {
              body: `${pnl.toFixed(1)}% ${autoSold ? "· auto-sell submitted" : ""}`,
              tag: `tpsl:${p.mint}:${kind}`,
              icon: "/icons/icon-192.svg",
            });
          } catch {
            // ignore
          }
        }
      } catch (err) {
        console.error("[TpSlWatcher] checkOne error:", err);
      }
    }

    void tick();
    const id = setInterval(() => void tick(), 12_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  // Only re-run when the relevant settings/wallet change. walletData.refresh
  // is stable enough (depends only on the connection) that we ignore it here.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    connection,
    wallet,
    settings.autoSell,
    settings.simulateMode,
    settings.slippagePct,
    settings.partialTpPct,
    settings.trailingStopPct,
    settings.breakEvenAtPct,
    settings.takeProfitPct,
    settings.stopLossPct,
    accountId,
  ]);

  if (!banner) return null;
  return (
    <div className="mb-3 flex items-start justify-between gap-3 rounded border border-warn/40 bg-warn/10 px-3 py-2 text-sm">
      <p>{banner.message}</p>
      <button
        type="button"
        className="font-mono text-[11px] text-mute"
        onClick={() => setBanner(null)}
      >
        dismiss
      </button>
    </div>
  );
}