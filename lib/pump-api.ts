import { JUP_TOKEN_API_BASE, PUMP_API_BASE, PUMP_API_FALLBACKS } from "./constants";
import type { PumpCoin } from "./types";

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const rec = asRecord(value);
  if (!rec) return [];
  for (const key of ["coins", "data", "results", "items", "tokens"]) {
    if (Array.isArray(rec[key])) return rec[key] as unknown[];
  }
  return [];
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function isoMs(value: unknown): number | null {
  const s = str(value);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const IPFS_HOSTS = [
  "ipfs.io",
  "gateway.pinata.cloud",
  "cloudflare-ipfs.com",
  "nftstorage.link",
  "cf-ipfs.com",
  "dweb.link",
  "ipfs.dweb.link",
];

/** Rewrite a raw image URI to the app's own /api/img proxy so the browser never hits a cross-origin gateway. */
export function proxifyImageUrl(src: string | null | undefined): string | undefined {
  if (!src) return undefined;
  if (src.startsWith("ipfs://")) {
    return `/api/img?u=${encodeURIComponent(src)}`;
  }
  if (src.startsWith("ar://")) {
    return `/api/img?u=${encodeURIComponent(src)}`;
  }
  if (src.startsWith("http://") || src.startsWith("https://")) {
    try {
      const u = new URL(src);
      if (IPFS_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) {
        return `/api/img?u=${encodeURIComponent(src)}`;
      }
    } catch {
      return undefined;
    }
    return src;
  }
  return undefined;
}

export function normalizeCoin(raw: unknown): PumpCoin | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const mint =
    str(rec.mint) ||
    str(rec.mint_address) ||
    str(rec.address) ||
    str(rec.id);
  if (!mint) return null;
  return {
    mint,
    name: str(rec.name) || "Unknown",
    symbol: str(rec.symbol) || str(rec.ticker) || "???",
    description: str(rec.description) ?? undefined,
    imageUri:
      proxifyImageUrl(
        str(rec.image_uri) ||
          str(rec.imageUri) ||
          str(rec.image) ||
          str(rec.thumbnail),
      ),
    usdMarketCap: num(rec.usd_market_cap) ?? num(rec.usdMarketCap),
    marketCapSol: num(rec.market_cap) ?? num(rec.marketCap),
    complete: Boolean(rec.complete ?? rec.raydium_pool),
    createdAt: num(rec.created_timestamp) ?? num(rec.createdAt),
    lastTradeAt: num(rec.last_trade_timestamp) ?? num(rec.lastTradeAt),
    creator: str(rec.creator),
    twitter: str(rec.twitter),
    telegram: str(rec.telegram),
    website: str(rec.website),
    nsfw: Boolean(rec.nsfw),
    virtualSolReserves: num(rec.virtual_sol_reserves) ?? num(rec.virtualSolReserves),
    virtualTokenReserves: num(rec.virtual_token_reserves) ?? num(rec.virtualTokenReserves),
    realSolReserves: num(rec.real_sol_reserves) ?? num(rec.realSolReserves),
    replyCount: num(rec.reply_count) ?? num(rec.replyCount),
    uniqueBuyers:
      num(rec.unique_buyers) ??
      num(rec.uniqueBuyers) ??
      num(rec.num_holders) ??
      num(rec.holder_count) ??
      num(rec.holders),
    username: str(rec.username),
    isCurrentlyLive: Boolean(rec.is_currently_live ?? rec.isCurrentlyLive),
    kingOfTheHillAt: num(rec.king_of_the_hill_timestamp) ?? num(rec.kingOfTheHillAt),
    metadataUri: str(rec.metadata_uri) || str(rec.metadataUri),
    isBanned: Boolean(rec.is_banned ?? rec.isBanned),
    raw: rec,
  };
}

/**
 * A pump.fun bonding curve graduates at 85 real SOL, which (with the 30 SOL
 * virtual reserve) puts the token's market cap at roughly 411 SOL. That number
 * is fixed by the curve math, so it is a reliable yardstick even when the
 * pump.fun HTTP API is unavailable and only USD market cap is exposed.
 */
const GRADUATION_MC_SOL = 411;

/** Normalize a Jupiter Token API v2 record (`lite-api.jup.ag/tokens/v2/*`). */
export function normalizeJupToken(raw: unknown, solUsd: number | null): PumpCoin | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const mint = str(rec.id) || str(rec.address) || str(rec.mint);
  if (!mint) return null;

  const usdMarketCap = num(rec.mcap) ?? num(rec.fdv);
  const marketCapSol =
    usdMarketCap != null && solUsd != null && solUsd > 0 ? usdMarketCap / solUsd : null;
  const complete = marketCapSol != null && marketCapSol >= GRADUATION_MC_SOL;
  const bondingCurvePct =
    marketCapSol == null
      ? null
      : Math.max(0, Math.min(100, (marketCapSol / GRADUATION_MC_SOL) * 100));
  const firstPool = asRecord(rec.firstPool);

  return {
    mint,
    name: str(rec.name) || "Unknown",
    symbol: str(rec.symbol) || "???",
    description: str(rec.description) ?? undefined,
    imageUri: proxifyImageUrl(str(rec.icon) || str(rec.image) || str(rec.logoURI)),
    usdMarketCap,
    marketCapSol,
    complete,
    bondingCurvePct,
    createdAt: isoMs(firstPool?.createdAt) ?? isoMs(rec.createdAt),
    lastTradeAt: isoMs(rec.updatedAt) ?? isoMs(rec.createdAt),
    creator: str(rec.dev),
    twitter: str(rec.twitter),
    telegram: str(rec.telegram),
    website: str(rec.website),
    nsfw: false,
    virtualSolReserves: null,
    virtualTokenReserves: null,
    realSolReserves: null,
    replyCount: null,
    uniqueBuyers: num(rec.holderCount) ?? num(rec.holders),
    username: null,
    isCurrentlyLive: false,
    kingOfTheHillAt: null,
    metadataUri: null,
    isBanned: false,
    raw: rec,
  };
}

function isPumpToken(coin: PumpCoin): boolean {
  return coin.raw?.launchpad === "pump.fun";
}

async function fetchJson(
  url: string,
  init?: RequestInit,
  timeoutMs = 8000,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; body: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: init?.signal ?? ctrl.signal,
      headers: {
        Accept: "application/json",
        Origin: "https://pump.fun",
        "User-Agent": "pump-trader/0.1 (personal dashboard)",
        ...(init?.headers ?? {}),
      },
      cache: "no-store",
    });
    const body = await res.text();
    if (!res.ok) {
      return { ok: false, status: res.status, body: body.slice(0, 500) };
    }
    try {
      return { ok: true, data: JSON.parse(body) as unknown };
    } catch {
      return { ok: false, status: res.status, body: "invalid json" };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, body: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function pumpGet(
  path: string,
): Promise<{ data: unknown; source: string }> {
  const bases = [PUMP_API_BASE, ...PUMP_API_FALLBACKS.filter((b) => b !== PUMP_API_BASE)];
  const errors: string[] = [];
  for (const base of bases) {
    const url = `${base}${path}`;
    try {
      const result = await fetchJson(url);
      if (result.ok) return { data: result.data, source: url };
      errors.push(`${url} -> HTTP ${result.status} ${result.body}`);
    } catch (err) {
      errors.push(`${url} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(
    `pump.fun HTTP APIs failed. Last errors: ${errors.slice(-3).join(" | ")}`,
  );
}

async function jupGet(path: string): Promise<{ data: unknown; source: string }> {
  const url = `${JUP_TOKEN_API_BASE}${path}`;
  const result = await fetchJson(url);
  if (result.ok) return { data: result.data, source: url };
  const detail = result.status ? `HTTP ${result.status} ${result.body}` : result.body;
  throw new Error(`Jupiter token API ${detail}`);
}

/**
 * Newest pump.fun launches and trending pump.fun coins.
 *
 * pump.fun removed its public `/coins*` HTTP endpoints (they return 404 now), so
 * listings come from Jupiter's keyless Token API v2. `tokens/v2/recent` is a
 * live stream of newly indexed mints (most of them pump.fun); `toptrending/5m`
 * is Jupiter's short-window activity ranking. Both carry holder counts,
 * market cap and launchpad, which we filter to pump.fun tokens.
 */
export async function fetchCoinList(kind: "trending" | "newest"): Promise<{
  coins: PumpCoin[];
  source: string;
}> {
  const path =
    kind === "newest" ? "/tokens/v2/recent" : "/tokens/v2/toptrending/5m";
  const [{ data, source }, solUsd] = await Promise.all([
    jupGet(path),
    fetchSolPriceUsd(),
  ]);
  const all = asArray(data)
    .map((t) => normalizeJupToken(t, solUsd))
    .filter((c): c is PumpCoin => c !== null);
  const pump = all.filter(isPumpToken);
  const coins = pump.length > 0 ? pump : all;
  if (coins.length === 0) {
    throw new Error(`Jupiter token API returned no coins (${source}).`);
  }
  return {
    coins,
    source: pump.length > 0 ? `${source} · pump.fun` : source,
  };
}

/** Free-text token search (mint, name or ticker) against Jupiter's token index. */
export async function searchTokens(term: string): Promise<{
  coins: PumpCoin[];
  source: string;
}> {
  const q = term.trim();
  const [{ data, source }, solUsd] = await Promise.all([
    jupGet(`/tokens/v2/search?query=${encodeURIComponent(q)}`),
    fetchSolPriceUsd(),
  ]);
  const all = asArray(data)
    .map((t) => normalizeJupToken(t, solUsd))
    .filter((c): c is PumpCoin => c !== null);
  const pump = all.filter(isPumpToken);
  const rest = all.filter((c) => !isPumpToken(c));
  return {
    coins: [...pump, ...rest],
    source: `${source}${pump.length > 0 ? " · pump.fun first" : ""}`,
  };
}

/**
 * Coin metadata for the coin page. Jupiter indexes mints within seconds, so it
 * is the primary source; pump.fun's old `/coins/{mint}` is kept as a fallback
 * for the day that endpoint comes back.
 */
export async function fetchCoinMeta(mint: string): Promise<{
  coin: PumpCoin | null;
  source: string | null;
  error?: string;
}> {
  const errors: string[] = [];
  try {
    const [{ data, source }, solUsd] = await Promise.all([
      jupGet(`/tokens/v2/search?query=${encodeURIComponent(mint)}`),
      fetchSolPriceUsd(),
    ]);
    const exact = asArray(data)
      .map((t) => normalizeJupToken(t, solUsd))
      .find((c): c is PumpCoin => c !== null && c.mint === mint);
    if (exact) return { coin: exact, source };
    errors.push(`${source} had no exact match`);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  try {
    const { data, source } = await pumpGet(`/coins/${mint}`);
    const coin = normalizeCoin(data);
    if (coin) return { coin, source };
    errors.push(`${source} returned no coin`);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  return { coin: null, source: null, error: errors.slice(-2).join(" | ") };
}

export async function fetchSolPriceUsd(): Promise<number | null> {
  // Tighter budget than the generic fetch: this runs inside every listing
  // request, so a slow/downing upstream must not stall page loads. pump.fun's
  // /sol-price still works, but only the primary host is tried here.
  try {
    const result = await fetchJson(`${PUMP_API_BASE}/sol-price`, undefined, 4000);
    if (result.ok) {
      const rec = asRecord(result.data);
      const price = rec ? num(rec.solPrice) ?? num(rec.price) ?? num(rec.usd) : null;
      if (price != null && price > 0) return price;
    }
  } catch {
    // fall through to CoinGecko
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd",
      { cache: "no-store", signal: ctrl.signal },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { solana?: { usd?: number } };
    return json.solana?.usd ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
