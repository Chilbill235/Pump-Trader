import type { AppSettings } from "./settings";
import {
  computeTradePlan,
  type RiskProfile,
  type TradePlan,
} from "./risk-sizing";

/**
 * Auto-tune: derive sane trading/bot settings from the user's actual balance.
 *
 * Rationale: most users don't know what "max_position_sol" should be. These
 * formulas scale risk to what they actually hold, so a 0.5 SOL wallet and a
 * 20 SOL wallet both get proportionally sane defaults instead of the static
 * 0.1 SOL default (which is 20% risk for the small wallet and 0.5% for the
 * big one).
 *
 * The sizing itself lives in lib/risk-sizing.ts so the Settings page and the
 * Start Bot modal always agree, and so on-chain fees (ATA rent, base fee,
 * priority fee, price impact) are part of the calculation. A size that cannot
 * clear those costs is reported as not viable instead of being applied.
 */

export type TuneProfile = RiskProfile;

export type TuneResult = {
  patch: Partial<AppSettings>;
  rationale: string[];
  plan: TradePlan;
  ok: boolean;
};

const PROFILE_SLIPPAGE: Record<TuneProfile, number> = {
  safe: 4,
  balanced: 6,
  degen: 8,
};

const PROFILE_MIN_SCORE: Record<TuneProfile, number> = {
  safe: 0.6,
  balanced: 0.55,
  degen: 0.5,
};

export function autoTuneSettings(
  balanceSol: number,
  profile: TuneProfile,
  solUsd?: number | null,
): TuneResult {
  const plan = computeTradePlan({ balanceSol, profile, solUsd });
  const rationale: string[] = [];

  if (!plan.ok) {
    return {
      patch: {},
      rationale: plan.warnings.length
        ? plan.warnings
        : ["Wallet balance unavailable — connect a wallet or fund it, then retry."],
      plan,
      ok: false,
    };
  }

  rationale.push(...plan.notes);
  for (const w of plan.warnings) rationale.push(`Warning: ${w}`);

  const slippagePct = PROFILE_SLIPPAGE[profile];
  if (slippagePct > plan.breakEvenPct) {
    rationale.push(
      `Warning: ${slippagePct}% slippage is close to the ${plan.breakEvenPct.toFixed(1)}% break-even. A single bad fill can wipe the edge.`,
    );
  }

  rationale.push(
    `Pipeline min score: ${PROFILE_MIN_SCORE[profile].toFixed(2)} (${profile === "safe" ? "only high-conviction" : profile === "degen" ? "loose" : "moderate"} filter).`,
  );

  return {
    patch: {
      maxPositionSol: plan.perPositionSol,
      maxOpenPositions: Math.max(1, plan.maxOpenPositions),
      dailyLossLimit: plan.dailyLossLimitSol,
      slippagePct,
      takeProfitPct: plan.recommendedTpPct,
      stopLossPct: plan.recommendedSlPct,
      minScore: PROFILE_MIN_SCORE[profile],
    },
    rationale,
    plan,
    ok: true,
  };
}

/** Short human label for what a profile is for. */
export function profileLabel(p: TuneProfile): { title: string; desc: string } {
  switch (p) {
    case "safe":
      return { title: "Safe", desc: "Small bets, tight stops, high bar for entries" };
    case "balanced":
      return { title: "Balanced", desc: "Moderate risk, recommended for most users" };
    case "degen":
      return { title: "Degen", desc: "Full sends, wide limits, low bar for entries" };
  }
}
