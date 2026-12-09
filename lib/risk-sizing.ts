/**
 * Fee-aware position sizing.
 *
 * Every pump.fun trade pays real on-chain costs that dwarf the "percent of
 * balance" rules most bots use on a small account:
 *
 *   - ATA rent on the first buy of a mint (~0.00204 SOL, not refunded because
 *     this app never closes the token account)
 *   - base fee + priority fee on both the buy and the sell
 *   - price impact / spread
 *
 * On a 0.03 SOL (~$4) wallet a 0.002 SOL trade pays ~100% of its value in fees.
 * That is why the old auto-tune produced trades that could never be profitable.
 * This module sizes from what the wallet can actually spend, keeps the
 * round-trip cost a small fraction of the trade, and picks a take-profit that
 * clears that cost.
 *
 * Everything here is pure math so it can be used from the UI, the pipeline and
 * the bot without any network calls.
 */

import { MIN_BUY_SOL, MIN_SOL_RESERVED_FOR_FEES, MIN_TRADE_USD } from "./trade-limits";

/** Rent for a new SPL token account (0.00203928 SOL at 2,039,280 lamports). */
export const ATA_RENT_SOL = 0.00203928;
export const BASE_TX_FEE_SOL = 0.000005;
/** 400k CU × 100k microLamports / 1e6. */
export const PRIORITY_FEE_SOL = 0.00004;
/** Round-trip fixed cost: ATA rent + buy fees + sell fees. */
export const ROUND_TRIP_FIXED_SOL =
  ATA_RENT_SOL + 2 * BASE_TX_FEE_SOL + 2 * PRIORITY_FEE_SOL;
/** Spread + price impact we assume on top of the fixed fees. */
export const PRICE_IMPACT_BUFFER_PCT = 2;

/**
 * Target share of a trade consumed by fixed costs. A size whose round-trip
 * fee share is above this cannot realistically be profitable, so the planner
 * scales the size up (concentrating the bankroll) until it is below this.
 */
export const TARGET_FEE_FRACTION = 0.08;
/**
 * Hard ceiling on round-trip costs as a share of one trade. A trade that pays
 * more than this in fees cannot realistically be profitable, so it is treated
 * as "too small to trade" rather than silently opened.
 */
export const MAX_FEE_FRACTION = 0.12;
/** Smallest trade whose round-trip fees stay inside MAX_FEE_FRACTION. */
export const MIN_VIABLE_TRADE_SOL = ROUND_TRIP_FIXED_SOL / MAX_FEE_FRACTION;
/** Never put more than this share of the spendable balance into one coin. */
export const MAX_CONCENTRATION = 0.6;
/** Below this spendable balance the fees force a single position. */
export const SMALL_ACCOUNT_SOL = 0.08;

export type RiskProfile = "safe" | "balanced" | "degen";

type ProfileRules = {
  perPosition: number;
  maxOpen: number;
  tp: number;
  sl: number;
  lossFraction: number;
};

export const PROFILE_RULES: Record<RiskProfile, ProfileRules> = {
  safe: { perPosition: 0.03, maxOpen: 3, tp: 25, sl: 10, lossFraction: 0.1 },
  balanced: { perPosition: 0.07, maxOpen: 5, tp: 35, sl: 15, lossFraction: 0.2 },
  degen: { perPosition: 0.15, maxOpen: 8, tp: 50, sl: 20, lossFraction: 0.3 },
};

export type TradePlan = {
  ok: boolean;
  /** Balance minus the SOL reserved for rent/fees. */
  spendableSol: number;
  /** Recommended size for one buy (never above spendable). */
  perPositionSol: number;
  maxOpenPositions: number;
  dailyLossLimitSol: number;
  /** Fixed on-chain cost of one buy + one sell. */
  roundTripFeeSol: number;
  /** Fees + assumed price impact as a % of the trade. */
  roundTripCostPct: number;
  /** Price gain needed just to break even after costs. */
  breakEvenPct: number;
  recommendedTpPct: number;
  recommendedSlPct: number;
  /** Smallest trade the app/chain will accept at the current SOL price. */
  minTradeSol: number;
  minTradeUsd: number;
  /** One concentrated position instead of several dust trades. */
  smallAccount: boolean;
  notes: string[];
  warnings: string[];
};

export function roundTripCostPctOf(sizeSol: number): number {
  if (!Number.isFinite(sizeSol) || sizeSol <= 0) return 0;
  return (ROUND_TRIP_FIXED_SOL / sizeSol) * 100 + PRICE_IMPACT_BUFFER_PCT;
}

export function breakEvenPctOf(sizeSol: number): number {
  return roundTripCostPctOf(sizeSol);
}

/** Round up to the next 5% step so TP always clears costs with margin. */
function roundUp5(n: number): number {
  return Math.ceil(n / 5) * 5;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function computeTradePlan(args: {
  balanceSol: number | null | undefined;
  profile?: RiskProfile;
  solUsd?: number | null;
}): TradePlan {
  const profile = args.profile ?? "balanced";
  const rules = PROFILE_RULES[profile];
  const notes: string[] = [];
  const warnings: string[] = [];

  const balanceSol =
    args.balanceSol != null && Number.isFinite(args.balanceSol)
      ? Math.max(0, args.balanceSol)
      : 0;
  const spendableSol = Math.max(0, balanceSol - MIN_SOL_RESERVED_FOR_FEES);

  const price =
    args.solUsd != null && Number.isFinite(args.solUsd) && args.solUsd > 0
      ? args.solUsd
      : null;
  // Without a SOL price, fall back to a conservative $0.005 floor (~$0.70)
  // instead of silently sizing a sub-$1 trade. The fee-viability floor is the
  // important one: it is what stops the bot from opening $0.15 trades that
  // pay 100%+ in rent and priority fees.
  const minTradeSol = Math.max(
    MIN_BUY_SOL,
    price ? MIN_TRADE_USD / price : 0.005,
    MIN_VIABLE_TRADE_SOL,
  );

  const smallAccount = spendableSol > 0 && spendableSol < SMALL_ACCOUNT_SOL;
  // Leave room for the ATA rent so the very first buy can still clear.
  const maxSingle = Math.max(0, spendableSol - ATA_RENT_SOL);

  // The profile's percentage, but never a trade that pays more than
  // TARGET_FEE_FRACTION of its value in fixed fees. The concentration cap stops
  // this correction from putting the whole wallet into one coin.
  const planned = spendableSol * rules.perPosition;
  const minViableSize = ROUND_TRIP_FIXED_SOL / TARGET_FEE_FRACTION;
  const concentrationCap = spendableSol * MAX_CONCENTRATION;
  const target = Math.max(planned, Math.min(minViableSize, concentrationCap));

  let perPositionSol = Math.min(Math.max(target, minTradeSol), maxSingle);
  const ok = perPositionSol >= minTradeSol - 1e-12 && perPositionSol >= MIN_BUY_SOL;
  if (!ok) perPositionSol = Math.max(0, perPositionSol);

  const fixedFee = ROUND_TRIP_FIXED_SOL;
  const costPct = roundTripCostPctOf(perPositionSol);
  const breakEvenPct = Number.isFinite(costPct) ? costPct : 0;
  const concentrated = ok && perPositionSol > planned * 1.35;

  if (ok) {
    const sharePct =
      spendableSol > 0 ? Math.round((perPositionSol / spendableSol) * 100) : 0;
    notes.push(`Per-position ${round4(perPositionSol)} SOL (${sharePct}% of spendable).`);
    if (smallAccount) {
      notes.push(
        "Small-balance mode: one concentrated position instead of several dust trades (fees would eat the rest).",
      );
    } else if (concentrated) {
      notes.push(
        `Sized up from ${Math.round(rules.perPosition * 100)}% of balance to keep round-trip costs at ${costPct.toFixed(1)}% — fewer, larger positions.`,
      );
    }
    if (costPct > 20) {
      warnings.push(
        `Fees are ${costPct.toFixed(0)}% of each trade at this size. Profits are unlikely until the wallet is larger.`,
      );
    }
  } else {
    warnings.push(
      `Balance too small to trade: need ~${round4(minTradeSol + ATA_RENT_SOL + MIN_SOL_RESERVED_FOR_FEES)} SOL (min trade ${round4(minTradeSol)} + fees) and the wallet has ${round4(balanceSol)} SOL.`,
    );
  }

  // How many positions fit inside the spendable balance, fees included.
  const perSlot = perPositionSol + ATA_RENT_SOL;
  const affordable = perSlot > 0 ? Math.floor(spendableSol / perSlot) : 0;
  const maxOpenPositions = !ok
    ? 0
    : smallAccount
      ? 1
      : Math.max(1, Math.min(rules.maxOpen, affordable));

  if (ok && !smallAccount) {
    notes.push(
      `Max open positions: ${maxOpenPositions} (${maxOpenPositions} × ${round4(perPositionSol)} SOL + rent fits in ${round4(spendableSol)} SOL spendable).`,
    );
  }

  // TP must clear costs, then some.
  const recommendedTpPct = ok
    ? Math.max(rules.tp, roundUp5(breakEvenPct + 8))
    : rules.tp;
  const recommendedSlPct = rules.sl;

  if (ok) {
    notes.push(
      `Costs ≈ ${round4(fixedFee)} SOL per round trip (${costPct.toFixed(1)}% of the trade) — break-even at +${breakEvenPct.toFixed(1)}%.`,
    );
    notes.push(
      `Take profit ${recommendedTpPct}% / stop loss ${recommendedSlPct}% (asymmetric: memecoins spike harder than they bleed).`,
    );
    if (recommendedTpPct > rules.tp) {
      notes.push(
        `Take profit raised to ${recommendedTpPct}% because a ${rules.tp}% win would not cover fees at this size.`,
      );
    }
  }

  const dailyLossLimitSol = ok
    ? Math.max(0.001, spendableSol * rules.lossFraction)
    : 0;

  return {
    ok,
    spendableSol: round4(spendableSol),
    perPositionSol: round4(perPositionSol),
    maxOpenPositions,
    dailyLossLimitSol: round4(dailyLossLimitSol),
    roundTripFeeSol: round4(fixedFee),
    roundTripCostPct: costPct,
    breakEvenPct,
    recommendedTpPct,
    recommendedSlPct,
    minTradeSol: round4(minTradeSol),
    minTradeUsd: MIN_TRADE_USD,
    smallAccount,
    notes,
    warnings,
  };
}

/**
 * Live buy size for the bot.
 *
 * The user's per-coin cap is authoritative — it is the size they asked for.
 * The only things that reduce it are real cash (balance left after open
 * positions, ATA rent and reserved fees) and the fee-viability floor. This
 * used to also clamp to the plan's recommended 60% concentration, which made
 * a larger cap silently unavailable and shrank bot fills into dust sizes that
 * paid a huge share of their value in fees.
 */
export function liveTradeSizeSol(args: {
  plan: TradePlan;
  userCapSol: number;
  openCostSol: number;
  /**
   * Risk-based sizing: risk this % of the spendable balance on one stop-out.
   * The size is derived from the stop distance plus the round-trip cost, so a
   * wide stop automatically means a smaller position.
   */
  riskPct?: number;
  stopPct?: number;
  sizingMode?: "cap" | "risk";
}): number {
  const freeCash = Math.max(0, args.plan.spendableSol - args.openCostSol - ATA_RENT_SOL);
  const wanted =
    Number.isFinite(args.userCapSol) && args.userCapSol > 0
      ? args.userCapSol
      : args.plan.perPositionSol;
  const cap = Math.min(wanted, freeCash);
  let size = cap;

  if (
    args.sizingMode === "risk" &&
    cap > 0 &&
    args.riskPct != null &&
    Number.isFinite(args.riskPct) &&
    args.riskPct > 0 &&
    args.stopPct != null &&
    Number.isFinite(args.stopPct) &&
    args.stopPct > 0
  ) {
    // Worst-case loss on one position = stop distance + round-trip fees at
    // the cap size. Size so that loss equals riskPct of the spendable balance.
    const feePctAtCap = (args.plan.roundTripFeeSol / cap) * 100 + PRICE_IMPACT_BUFFER_PCT;
    const worstLossPct = args.stopPct + feePctAtCap;
    const riskSol = args.plan.spendableSol * (args.riskPct / 100);
    const riskSized = riskSol / Math.max(0.01, worstLossPct / 100);
    size = Math.min(cap, riskSized);
  }

  const floor = Math.max(args.plan.minTradeSol, MIN_BUY_SOL);
  return size >= floor - 1e-12 ? Math.floor(size * 1e9) / 1e9 : 0;
}
