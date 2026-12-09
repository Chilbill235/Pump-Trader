"use client";

import { useEffect, useRef, useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { appendBotLog } from "@/lib/bot-log";
import { useSettings } from "./SettingsProvider";
import { useActiveAccountId } from "./AccountsProvider";
import {
  MIN_SOL_RESERVED_FOR_FEES,
  validateBotStart,
} from "@/lib/trade-limits";
import { resetPeakEquity, setStartBankroll } from "@/lib/stats";
import { setSolUsdPrice } from "@/lib/currency";
import { BOT_DRAFT_KEY, BOT_SESSION_KEY } from "@/lib/constants";
import { safeReadScoped, safeWriteScoped } from "@/lib/accounts";
import { getBalanceWithFallback } from "@/lib/connection";
import { computeTradePlan, type TradePlan } from "@/lib/risk-sizing";

type Props = {
  open: boolean;
  onClose: () => void;
};

const HOURS = [1, 4, 8, 24];

export function StartBotModal({ open, onClose }: Props) {
  const { settings, update } = useSettings();
  const wallet = useWallet();
  const { connection } = useConnection();
  const accountId = useActiveAccountId();
  const [durationH, setDurationH] = useState<number>(4);
  const [maxTrades, setMaxTrades] = useState<number>(10);
  const [perCoinCap, setPerCoinCap] = useState<number>(settings.maxPositionSol);
  const [maxOpenPos, setMaxOpenPos] = useState<number>(settings.maxOpenPositions);
  const [dailyLoss, setDailyLoss] = useState<number>(settings.dailyLossLimit);
  const [slippage, setSlippage] = useState<number>(settings.slippagePct);
  const [tpPct, setTpPct] = useState<number>(20);
  const [slPct, setSlPct] = useState<number>(15);
  const [simulate, setSimulate] = useState<boolean>(settings.simulateMode);
  const [currency, setCurrency] = useState<"SOL" | "USD" | "USDC">(settings.currency ?? "SOL");
  const [confirmAck, setConfirmAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [balanceLamports, setBalanceLamports] = useState<number | null>(null);
  const [solUsd, setSolUsd] = useState<number | null>(null);
  const [plan, setPlan] = useState<TradePlan | null>(null);
  const autoSeededRef = useRef(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Rehydrate the user's previous bot config when the modal opens. We pull
  // from a per-account draft so the modal "remembers" what they typed last
  // time (and across bot starts/stops) instead of resetting to defaults.
  useEffect(() => {
    if (!open || !accountId) return;
    const draft = safeReadScoped<{
      durationH?: number;
      maxTrades?: number;
      perCoinCap?: number;
      maxOpenPos?: number;
      dailyLoss?: number;
      slippage?: number;
      tpPct?: number;
      slPct?: number;
      simulate?: boolean;
      currency?: string;
    } | null>(accountId, BOT_DRAFT_KEY, null);
    if (draft) {
      if (typeof draft.durationH === "number") setDurationH(draft.durationH);
      if (typeof draft.maxTrades === "number") setMaxTrades(draft.maxTrades);
      if (typeof draft.perCoinCap === "number") setPerCoinCap(draft.perCoinCap);
      if (typeof draft.maxOpenPos === "number") setMaxOpenPos(draft.maxOpenPos);
      if (typeof draft.dailyLoss === "number") setDailyLoss(draft.dailyLoss);
      if (typeof draft.slippage === "number") setSlippage(draft.slippage);
      if (typeof draft.tpPct === "number") setTpPct(draft.tpPct);
      if (typeof draft.slPct === "number") setSlPct(draft.slPct);
      if (typeof draft.simulate === "boolean") setSimulate(draft.simulate);
      if (draft.currency === "USD" || draft.currency === "USDC") setCurrency(draft.currency);
    } else {
      setPerCoinCap(settings.maxPositionSol);
      setMaxOpenPos(settings.maxOpenPositions);
      setDailyLoss(settings.dailyLossLimit);
      setSlippage(settings.slippagePct);
      setSimulate(settings.simulateMode);
      setCurrency(settings.currency ?? "SOL");
    }
    setConfirmAck(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, accountId]);

  // Autosave every field the user changes so closing/cancelling still keeps
  // their choices for next time. This fires after the first rehydrate too.
  useEffect(() => {
    if (!accountId || !open) return;
    safeWriteScoped(accountId, BOT_DRAFT_KEY, {
      durationH,
      maxTrades,
      perCoinCap,
      maxOpenPos,
      dailyLoss,
      slippage,
      tpPct,
      slPct,
      simulate,
      currency,
    });
  }, [
    accountId,
    open,
    durationH,
    maxTrades,
    perCoinCap,
    maxOpenPos,
    dailyLoss,
    slippage,
    tpPct,
    slPct,
    simulate,
    currency,
  ]);

  useEffect(() => {
    if (!open || !wallet.publicKey) {
      setBalanceLamports(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { lamports } = await getBalanceWithFallback(connection, wallet.publicKey!);
        if (!cancelled) setBalanceLamports(lamports);
      } catch {
        if (!cancelled) setBalanceLamports(null);
      }
    })();
    fetch("/api/sol-price", { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { usd?: number | null }) => {
        if (!cancelled) setSolUsd(j.usd ?? null);
        setSolUsdPrice(j.usd ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, wallet.publicKey, connection]);

  // Fee-aware plan for the current balance. On a first run it seeds the form,
  // so a small wallet is not handed the static 0.1 SOL cap (which is larger
  // than the whole wallet) and a sub-$1 per-coin size.
  useEffect(() => {
    if (!open) {
      autoSeededRef.current = false;
      return;
    }
    if (balanceLamports == null) return;
    const p = computeTradePlan({
      balanceSol: balanceLamports / LAMPORTS_PER_SOL,
      profile: "balanced",
      solUsd,
    });
    setPlan(p);
    if (autoSeededRef.current || !p.ok) return;
    autoSeededRef.current = true;
    if (currency !== "SOL" && (solUsd == null || solUsd <= 0)) return;
    const draft = accountId
      ? safeReadScoped<Record<string, unknown> | null>(accountId, BOT_DRAFT_KEY, null)
      : null;
    if (draft) return;
    applyPlan(p);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, balanceLamports, solUsd, accountId, currency]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
      previouslyFocused?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  const live = !simulate;
  // A USD/USDC limit can only be converted to SOL with a real price. Never
  // guess one — a $101 fallback silently over/under-sizes every bot trade.
  const priceMissing =
    currency !== "SOL" &&
    (solUsd == null || !Number.isFinite(solUsd) || solUsd <= 0);
  const gateError =
    validateBotStart({
      walletConnected: wallet.connected,
      balanceLamports,
      solUsd,
      currency,
    }) ??
    (priceMissing
      ? "SOL price unavailable — can't convert your USD limits to SOL. Retry in a moment or switch the spend currency to SOL."
      : null);
  const walletMissing = !wallet.connected;
  const canStart = !!wallet.connected && !gateError && confirmAck;

  const configuredCapSol = convertToSol(perCoinCap);
  const spendableSol =
    balanceLamports != null
      ? Math.max(0, balanceLamports / LAMPORTS_PER_SOL - MIN_SOL_RESERVED_FOR_FEES)
      : null;
  // Never size a bot buy above what the wallet can actually spend after
  // rent + fees. On a $4 wallet the 0.1 SOL default cap is the entire balance,
  // so every buy would fail on-chain.
  const capSol =
    spendableSol != null &&
    Number.isFinite(configuredCapSol) &&
    configuredCapSol > spendableSol
      ? spendableSol
      : configuredCapSol;
  const capClamped =
    Number.isFinite(capSol) &&
    Number.isFinite(configuredCapSol) &&
    capSol < configuredCapSol - 1e-12;

  function convertToSol(value: number): number {
    if (currency === "SOL") return value;
    const price = solUsd;
    if (price == null || !Number.isFinite(price) || price <= 0) return Number.NaN;
    return value / price;
  }

  function convertFromSol(sol: number): number {
    if (currency === "SOL") return sol;
    const price = solUsd;
    if (price == null || !Number.isFinite(price) || price <= 0) return Number.NaN;
    return sol * price;
  }

  function applyPlan(p: TradePlan) {
    if (!p.ok) return;
    const cap = convertFromSol(p.perPositionSol);
    const loss = convertFromSol(p.dailyLossLimitSol);
    if (Number.isFinite(cap) && cap > 0) setPerCoinCap(Number(cap.toFixed(4)));
    if (Number.isFinite(loss) && loss >= 0) setDailyLoss(Number(loss.toFixed(4)));
    setMaxOpenPos(Math.max(1, p.maxOpenPositions));
    setTpPct(p.recommendedTpPct);
    setSlPct(p.recommendedSlPct);
  }

  function formatCurrency(value: number): string {
    if (!Number.isFinite(value)) return "—";
    if (currency === "SOL") return `${value.toFixed(4)} SOL`;
    if (currency === "USD" || currency === "USDC") return `$${value.toFixed(2)}`;
    return `${value.toFixed(4)} SOL`;
  }

  async function start() {
    setBusy(true);
    try {
      update({
        simulateMode: simulate,
        autoTrade: true,
        autoSell: true,
        pipelineEnabled: true,
        slippagePct: slippage,
        maxPositionSol: capSol,
        maxOpenPositions: maxOpenPos,
        dailyLossLimit: convertToSol(dailyLoss),
        takeProfitPct: tpPct,
        stopLossPct: slPct,
        requireMetadata: true,
      });
      if (accountId && balanceLamports != null && balanceLamports > 0) {
        // Drawdown must be measured from the peak of THIS session, otherwise a
        // high-water mark left over from a bigger past balance trips the kill
        // switch immediately on a smaller account.
        resetPeakEquity(accountId);
        setStartBankroll(accountId, balanceLamports / LAMPORTS_PER_SOL);
      }
      if (accountId) {
        safeWriteScoped(accountId, BOT_DRAFT_KEY, {
          durationH,
          maxTrades,
          perCoinCap,
          maxOpenPos,
          dailyLoss,
          slippage,
          tpPct,
          slPct,
          simulate,
          currency,
        });
      }
      const currencyLabel = currency === "SOL" ? "SOL" : currency === "USD" ? "USD" : "USDC";
      appendBotLog(accountId, {
        kind: "start",
        simulate,
        message: `started (${simulate ? "paper" : "LIVE"}) — ${durationH}h window · cap ${maxTrades} trades · ${perCoinCap} ${currencyLabel}/coin · TP ${tpPct}% / SL ${slPct}% · daily loss ${dailyLoss} ${currencyLabel} · slip ${slippage}%`,
      });
      safeWriteScoped(accountId, BOT_SESSION_KEY, {
        startedAt: Date.now(),
        durationHours: durationH,
        maxTrades,
        perCoinCapSol: capSol,
        maxOpenPos,
        dailyLossSol: convertToSol(dailyLoss),
        slippage,
        tpPct,
        slPct,
        simulate,
        currency,
      });
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[90] flex items-stretch justify-center overflow-hidden bg-ink-950/85 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="start-bot-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative flex w-full max-w-lg flex-col overflow-hidden rounded-t-xl border border-line glass-strong shadow-2xl sm:rounded-xl">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-24 -right-24 h-44 w-44 rounded-full bg-neon/15 blur-3xl"
        />
        <div
          aria-hidden
          className="pointer-events-none absolute -bottom-20 -left-20 h-36 w-36 rounded-full bg-info/10 blur-3xl"
        />
        <div className="relative flex shrink-0 items-start justify-between gap-3 border-b border-line-soft bg-ink-850/80 px-4 py-3 backdrop-blur">
          <div>
            <h2 id="start-bot-title" className="font-mono text-sm font-semibold tracking-widest text-neon">
              START AUTO-TRADE BOT
            </h2>
            <p className="mt-0.5 text-[11px] text-mute">
              Configure your run, then confirm. The bot watches new launches and auto-buys scoring
              candidates. It will not exceed any of the limits below.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="press shrink-0 rounded-md border border-line bg-ink-800 p-1 text-mute hover:border-danger hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger"
            aria-label="Close"
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
              <path d="M2 2L12 12M12 2L2 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div
          ref={panelRef}
          tabIndex={-1}
          className="relative min-h-0 flex-1 space-y-4 overflow-y-auto p-4 scroll-thin"
        >
          <section className="relative overflow-hidden rounded-xl border border-line bg-ink-900 p-3">
            <header className="flex items-center justify-between">
              <h3 className="font-mono text-[10px] uppercase tracking-widest text-mute">
                Wallet balance
              </h3>
              {solUsd != null ? (
                <span className="font-mono text-[11px] text-mute">SOL ≈ <span className="text-info">${solUsd.toFixed(2)}</span></span>
              ) : (
                <span className="font-mono text-[11px] text-mute">SOL price …</span>
              )}
            </header>
            <p className="mt-1 break-all font-mono text-base text-white">
              {walletMissing ? (
                <span className="text-warn">Wallet not connected — connect to start.</span>
              ) : balanceLamports == null ? (
                "—"
              ) : (
                <>
                  <span className="text-neon">{formatCurrency(convertFromSol(balanceLamports / LAMPORTS_PER_SOL))}</span>
                  {gateError ? (
                    <span className="ml-2 text-warn">· {gateError}</span>
                  ) : null}
                </>
              )}
            </p>
            {gateError ? (
              <p className="mt-2 rounded-md border border-danger/40 bg-danger/5 p-2 text-[11px] text-danger">
                {gateError}
              </p>
            ) : balanceLamports != null && solUsd != null && !walletMissing ? (
              <p className="mt-2 rounded-md border border-neon/40 bg-neon/5 p-2 text-[11px] text-neon">
                Balance OK. Bot can start.
              </p>
            ) : null}
          </section>

          <Section title="Currency">
            <label className="block space-y-1">
              <span className="font-mono text-[10px] uppercase tracking-widest text-mute">Spend currency</span>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value as "SOL" | "USD" | "USDC")}
                className="w-full rounded-md border border-line bg-ink-850 px-3 py-2 font-mono text-sm focus:border-neon focus:outline-none"
              >
                <option value="SOL">SOL</option>
                <option value="USD">USD ($)</option>
                <option value="USDC">USDC</option>
              </select>
              <p className="text-[11px] text-mute">The bot converts limits to SOL internally. Prices are approximate.</p>
            </label>
          </Section>

          <Section title="Run length">
            <div className="flex flex-wrap gap-2">
              {HOURS.map((h) => (
                <button
                  type="button"
                  key={h}
                  onClick={() => setDurationH(h)}
                  className={`press rounded-md px-3 py-1.5 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon ${
                    durationH === h
                      ? "border border-neon/50 bg-neon/10 text-neon"
                      : "border border-line bg-ink-850 text-mute hover:border-neon/60"
                  }`}
                >
                  {h}h
                </button>
              ))}
            </div>
            <p className="mt-1 text-[11px] text-mute">
              Bot runs continuously until you STOP. This is just a suggested duration — no auto-stop.
            </p>
          </Section>

          <Section title="Risk caps">
            <p className="mb-2 text-[11px] text-mute">
              Type any value. Each field has a sensible minimum; there is no maximum cap so
              you can size trades the way you want.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field
                label="Max trades this run"
                value={maxTrades}
                step={1}
                min={1}
                onChange={(v) => setMaxTrades(Math.max(1, Math.round(v)))}
              />
              <Field
                label={`Per-coin cap (${currency === "SOL" ? "SOL" : currency === "USD" ? "USD" : "USDC"})`}
                value={perCoinCap}
                step={currency === "SOL" ? 0.0001 : 0.01}
                min={0.0001}
                onChange={(v) => setPerCoinCap(Math.max(0.0001, v))}
              />
              <Field
                label="Max open positions"
                value={maxOpenPos}
                step={1}
                min={1}
                onChange={(v) => setMaxOpenPos(Math.max(1, Math.round(v)))}
              />
              <Field
                label={`Daily loss limit (${currency === "SOL" ? "SOL" : currency === "USD" ? "USD" : "USDC"})`}
                value={dailyLoss}
                step={currency === "SOL" ? 0.0001 : 0.01}
                min={0}
                onChange={(v) => setDailyLoss(Math.max(0, v))}
              />
              <Field
                label="Slippage %"
                value={slippage}
                step={0.1}
                min={0.1}
                onChange={(v) => setSlippage(Math.max(0.1, v))}
              />
              <Field
                label="Take profit %"
                value={tpPct}
                step={0.5}
                min={0.1}
                onChange={(v) => setTpPct(Math.max(0.1, v))}
              />
              <Field
                label="Stop loss %"
                value={slPct}
                step={0.5}
                min={0.1}
                onChange={(v) => setSlPct(Math.max(0.1, v))}
              />
            </div>
            {capClamped ? (
              <p className="mt-2 rounded-md border border-warn/40 bg-warn/5 p-2 text-[11px] text-warn">
                Per-coin cap was lowered to {capSol.toFixed(4)} SOL — that is your whole spendable
                balance after rent + fees. Fund the wallet, or run one coin at a time.
              </p>
            ) : null}
            <div className="mt-3 space-y-1 rounded-md border border-neon/30 bg-neon/5 p-2">
              <div className="flex items-center justify-between gap-2">
                <p className="font-mono text-[10px] uppercase tracking-widest text-neon">
                  Fee-aware sizing
                </p>
                <button
                  type="button"
                  disabled={!plan?.ok}
                  onClick={() => {
                    if (plan) applyPlan(plan);
                  }}
                  className="press rounded border border-neon/40 px-2 py-1 font-mono text-[10px] text-neon hover:bg-neon/10 disabled:opacity-40"
                >
                  use for my balance
                </button>
              </div>
              {plan ? (
                plan.ok ? (
                  <p className="break-words text-[11px] text-mute">
                    {plan.perPositionSol.toFixed(4)} SOL/coin · up to {plan.maxOpenPositions}{" "}
                    open · fees ≈{" "}
                    <span className={plan.roundTripCostPct > 15 ? "text-warn" : "text-white"}>
                      {plan.roundTripCostPct.toFixed(1)}%
                    </span>{" "}
                    per round trip (break-even +{plan.breakEvenPct.toFixed(1)}%) · TP{" "}
                    {plan.recommendedTpPct}% / SL {plan.recommendedSlPct}%
                  </p>
                ) : (
                  plan.warnings.map((w) => (
                    <p key={w} className="text-[11px] text-danger">
                      {w}
                    </p>
                  ))
                )
              ) : (
                <p className="text-[11px] text-mute">Reading balance…</p>
              )}
            </div>
          </Section>

          <Section title="Mode">
            <label className={`flex items-start gap-3 rounded-md border p-3 transition-colors ${
              simulate
                ? "border-neon/30 bg-neon/5"
                : "border-danger/30 bg-danger/5"
            }`}>
              <input
                type="checkbox"
                checked={simulate}
                onChange={(e) => setSimulate(e.target.checked)}
                className="mt-1 h-4 w-4 accent-neon"
              />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2 text-sm text-white">
                  {simulate ? "Simulate / paper mode" : "Live mainnet mode"}
                </span>
                <span className="mt-0.5 block text-xs text-mute">
                  {simulate
                    ? "ON. No transactions broadcast. Use this for tuning the bot."
                    : "OFF. The bot will spend real SOL using your connected wallet."}
                </span>
              </span>
              <span
                className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-widest ${
                  simulate
                    ? "border-neon/30 bg-neon/5 text-neon"
                    : "border-danger/30 bg-danger/5 text-danger"
                }`}
              >
                {simulate ? "paper" : "live"}
              </span>
            </label>
            {live ? (
              <p className="mt-2 rounded-md border border-danger/40 bg-danger/10 p-2 text-[11px] text-danger">
                <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-danger align-middle live-pulse" />
                LIVE mode. Real SOL will be spent. The wallet still has to sign every transaction —
                keep Phantom open.
              </p>
            ) : (
              <p className="mt-2 rounded-md border border-warn/40 bg-warn/10 p-2 text-[11px] text-warn">
                <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-warn align-middle live-pulse" />
                SIMULATE mode. No transaction is broadcast. Use this for tuning.
              </p>
            )}
          </Section>

          <label className="flex items-start gap-3 rounded-md border border-line bg-ink-900 p-3">
            <input
              type="checkbox"
              checked={confirmAck}
              onChange={(e) => setConfirmAck(e.target.checked)}
              className="mt-1 h-4 w-4 accent-danger"
            />
            <span className="text-xs text-mute">
              I understand: most pump.fun coins go to zero. The default checker stance is NO. This
              bot will still skip coins that fail filters, but it WILL buy any candidate that passes
              the score bar (&ge; {settings.minScore.toFixed(2)}). I am responsible for any loss.
            </span>
          </label>
        </div>

        <div className="safe-bottom sticky bottom-0 flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line-soft bg-ink-850/90 px-4 py-3 backdrop-blur">
          <p className="mr-auto max-w-[60%] font-mono text-[11px] text-mute">
            {!wallet.connected
              ? "Connect wallet to start."
              : gateError
                ? "Resolve the warning to start."
                : !confirmAck
                  ? "Tick the acknowledgement to enable start."
                  : simulate
                    ? "Paper trade. No SOL at risk."
                    : "LIVE mainnet. Wallet will sign."}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="press rounded-md border border-line bg-ink-800 px-3 py-1.5 font-mono text-xs text-mute hover:border-danger hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-danger"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void start()}
            disabled={busy || !canStart}
            className={`press relative overflow-hidden rounded-md border px-4 py-1.5 font-mono text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 disabled:opacity-40 ${
              live
                ? "border-danger/50 bg-gradient-to-r from-danger to-rose-400 text-white focus-visible:ring-danger"
                : "border-neon/50 bg-gradient-to-r from-neon to-emerald-400 text-ink-950 focus-visible:ring-neon"
            }`}
          >
            {busy
              ? "Starting…"
              : !wallet.connected
                ? "CONNECT WALLET"
                : gateError
                  ? "CAN'T START"
                  : live
                    ? "START LIVE BOT"
                    : "START PAPER BOT"}
          </button>
        </div>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="mb-2 font-mono text-[10px] uppercase tracking-widest text-mute">{title}</h3>
      {children}
    </div>
  );
}

function Field({
  label,
  value,
  step,
  min,
  onChange,
}: {
  label: string;
  value: number;
  step: number;
  min: number;
  onChange: (v: number) => void;
}) {
  // Keep the raw text as a draft while the field is focused. Committing on
  // every keystroke made values like "0.0266" impossible to type: "0." parses
  // to 0, got clamped to the minimum, and the field jumped away from the user.
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  return (
    <label className="block space-y-1">
      <span className="font-mono text-[10px] uppercase tracking-widest text-mute">{label}</span>
      <input
        type="number"
        value={draft}
        step={step}
        min={min}
        inputMode="decimal"
        onFocus={() => setFocused(true)}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          if (raw === "" || raw === "-" || raw === ".") return;
          const n = Number(raw);
          if (!Number.isFinite(n) || n < min) return;
          onChange(n);
        }}
        onBlur={() => {
          setFocused(false);
          const n = Number(draft);
          const next = draft !== "" && Number.isFinite(n) ? Math.max(min, n) : value;
          setDraft(String(next));
          if (next !== value) onChange(next);
        }}
        className="min-h-11 w-full rounded-md border border-line bg-ink-850 px-3 py-2 font-mono text-base focus:border-neon focus:bg-ink-900 focus:outline-none sm:text-sm"
      />
    </label>
  );
}