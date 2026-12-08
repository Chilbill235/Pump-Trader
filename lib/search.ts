import { fetchCoinList, fetchCoinMeta, searchTokens } from "./pump-api";
import type { PumpCoin } from "./types";

function needle(s: string): string {
  return s.trim().toLowerCase();
}

function isMintLike(raw: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw);
}

function matches(coin: PumpCoin, n: string): boolean {
  return (
    coin.mint.toLowerCase().includes(n) ||
    coin.name.toLowerCase().includes(n) ||
    coin.symbol.toLowerCase().includes(n)
  );
}

export async function searchCoins(term: string): Promise<{
  coins: PumpCoin[];
  source: string;
}> {
  const raw = term.trim();
  if (!raw) return fetchCoinList("trending");

  if (isMintLike(raw)) {
    const meta = await fetchCoinMeta(raw);
    if (meta.coin) return { coins: [meta.coin], source: meta.source ?? "mint lookup" };
  }

  try {
    const result = await searchTokens(raw);
    if (result.coins.length > 0) return result;
  } catch {
    // fall through to filtering the live lists
  }

  const [trending, newest] = await Promise.all([
    fetchCoinList("trending").catch(() => ({ coins: [] as PumpCoin[], source: "" })),
    fetchCoinList("newest").catch(() => ({ coins: [] as PumpCoin[], source: "" })),
  ]);
  const seen = new Set<string>();
  const merged: PumpCoin[] = [];
  for (const c of [...trending.coins, ...newest.coins]) {
    if (seen.has(c.mint)) continue;
    seen.add(c.mint);
    merged.push(c);
  }
  const n = needle(raw);
  const hits = merged.filter((c) => matches(c, n));
  return {
    coins: hits,
    source: `${trending.source || newest.source} (filtered locally; token search unavailable)`,
  };
}
