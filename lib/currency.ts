"use client";

import { useMemo } from "react";

export type Currency = "SOL" | "USD" | "USDC";

/**
 * Last known SOL/USD price, kept in module scope so every synchronous
 * formatter below can convert. It is written by whatever fetches
 * /api/sol-price (lib/token-value.ts does it centrally, the trade panel and
 * the bot page also push their value).
 *
 * These helpers used to hardcode $101/SOL, which silently mispriced every
 * USD figure — position sizes, PnL and fees — whenever SOL traded elsewhere.
 */
let solUsdPrice: number | null = null;

export function setSolUsdPrice(usd: number | null | undefined): void {
  solUsdPrice = usd != null && Number.isFinite(usd) && usd > 0 ? usd : null;
}

export function getSolUsdPrice(): number | null {
  return solUsdPrice;
}

function isUsd(currency: Currency): boolean {
  return currency === "USD" || currency === "USDC";
}

/**
 * Format a lamport (or SOL) amount in the user's display currency.
 * USD mode converts at the live SOL price; if the price is unknown it falls
 * back to SOL rather than inventing a dollar figure.
 */
export function formatSol(
  lamports: string | number | bigint,
  currency: Currency = "SOL",
  decimals = 4,
): string {
  const sol = Number(lamports) / 1e9;
  if (!Number.isFinite(sol)) return "0";
  if (isUsd(currency)) {
    if (solUsdPrice == null) return `${sol.toFixed(decimals)} SOL`;
    return `$${(sol * solUsdPrice).toFixed(2)}`;
  }
  return `${sol.toFixed(decimals)} SOL`;
}

/**
 * Format a value already denominated in SOL (equity, PnL, balances) rather
 * than lamports. Passing SOL into formatSol() divides it by 1e9 again and
 * renders every figure as 0.
 */
export function formatSolUnits(
  sol: number,
  currency: Currency = "SOL",
  decimals = 4,
): string {
  if (!Number.isFinite(sol)) return "—";
  return formatSol(Math.round(sol * 1e9), currency, decimals);
}

/** Format a USD value in the display currency (USD → USD, SOL → live conversion). */
export function formatUsd(
  usd: number | null,
  currency: Currency = "SOL",
  decimals = 2,
): string {
  if (usd == null || !Number.isFinite(usd)) return "—";
  if (currency === "SOL") {
    if (solUsdPrice == null) return `$${usd.toFixed(decimals)}`;
    return `≈ ${(usd / solUsdPrice).toFixed(4)} SOL`;
  }
  return `$${usd.toFixed(decimals)}`;
}

/**
 * Format a token amount from raw units. A token *count* is not money, so this
 * never adds a currency prefix — callers append the symbol themselves.
 */
export function formatToken(amount: string | number, decimals: number): string {
  const ui = Number(amount) / Math.pow(10, decimals);
  if (!Number.isFinite(ui)) return "0";
  return ui.toFixed(decimals > 6 ? 4 : 2);
}

/** Convert a lamport/SOL amount into the display currency's numeric value. */
export function convertSolToCurrency(
  lamports: string | number | bigint,
  currency: Currency = "SOL",
): number {
  const sol = Number(lamports) / 1e9;
  if (!Number.isFinite(sol)) return 0;
  if (currency === "SOL") return sol;
  return solUsdPrice != null ? sol * solUsdPrice : sol;
}

export function useCurrency(currency: Currency = "SOL") {
  return useMemo(
    () => ({
      currency,
      formatSol: (lamports: string | number | bigint, decimals = 4): string =>
        formatSol(lamports, currency, decimals),
      formatUsd: (usd: number | null, decimals = 2): string =>
        formatUsd(usd, currency, decimals),
      formatToken: (amount: string | number, decimals: number): string =>
        formatToken(amount, decimals),
      convertSolToCurrency: (lamports: string | number | bigint): number =>
        convertSolToCurrency(lamports, currency),
      symbol: currency === "SOL" ? "SOL" : currency === "USD" ? "USD" : "USDC",
    }),
    [currency],
  );
}
