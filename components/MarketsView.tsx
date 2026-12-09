"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PumpCoin } from "@/lib/types";
import { compactNumber, formatUsd, shortenAddress, timeAgo } from "@/lib/format";
import { CoinImage } from "./CoinImage";
import { CopyButton } from "./CopyButton";
import { QuickTradePanel } from "./QuickTradePanel";
import { MobileTradeSheet } from "./MobileTradeSheet";
import { useWalletData } from "./WalletDataProvider";

type Kind = "trending" | "newest";

export function MarketsView() {
  const [kind, setKind] = useState<Kind>("trending");
  const [q, setQ] = useState("");
  const [coins, setCoins] = useState<PumpCoin[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeMint, setActiveMint] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(false);
  const { holdings, sol, solUsd } = useWalletData();
  const router = useRouter();
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 1023px)");
    const update = () => setIsMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const load = useCallback(async (nextKind: Kind, nextQ: string) => {
    // Abort the previous request so fast tab switches / typing can't leave an
    // old response racing the new one, and cap the wait so the list never
    // sits on a skeleton forever when an upstream is slow.
    requestRef.current?.abort();
    const ctrl = new AbortController();
    requestRef.current = ctrl;
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (nextQ.trim()) params.set("q", nextQ.trim());
      else params.set("kind", nextKind);
      const res = await fetch(`/api/coins?${params.toString()}`, {
        cache: "no-store",
        signal: ctrl.signal,
      });
      const json = (await res.json()) as {
        coins?: PumpCoin[];
        source?: string | null;
        error?: string;
      };
      if (!res.ok || json.error) {
        setCoins(json.coins ?? []);
        setSource(json.source ?? null);
        setError(json.error || `HTTP ${res.status}`);
        return;
      }
      setCoins(json.coins ?? []);
      setSource(json.source ?? null);
    } catch (err) {
      if (ctrl.signal.aborted && requestRef.current !== ctrl) return;
      setError(
        err instanceof Error && err.name === "AbortError"
          ? "Markets API timed out. Switch trending/newest to retry."
          : err instanceof Error
            ? err.message
            : String(err),
      );
      setCoins([]);
    } finally {
      clearTimeout(timer);
      if (requestRef.current === ctrl) setLoading(false);
    }
  }, []);

  useEffect(() => {
    // Debounce typing so searching doesn't fire a request per keystroke.
    const delay = q.trim() ? 400 : 0;
    const id = setTimeout(() => void load(kind, q), delay);
    return () => clearTimeout(id);
  }, [kind, load, q]);

  function onSearch(e: React.FormEvent) {
    e.preventDefault();
    const term = q.trim();
    if (/^[1-9A-HJ-NP-Za-kmz2-9]{32,44}$/.test(term)) {
      router.push(`/coin/${term}`);
      return;
    }
    void load(kind, term);
  }

  const activeCoin = useMemo(
    () => coins.find((c) => c.mint === activeMint) ?? null,
    [coins, activeMint],
  );

  const sourceLabel = useMemo(() => {
    if (!source) return null;
    return source.startsWith("https://")
      ? source.replace(/^https?:\/\//, "").split("/")[0]
      : source;
  }, [source]);

  return (
    <div className="space-y-4">
      <section className="panel relative">
        <div aria-hidden className="pointer-events-none absolute -right-24 -top-28 h-72 w-72 rounded-full bg-neon/10 blur-[90px]" />
        <div aria-hidden className="pointer-events-none absolute -bottom-32 left-1/4 h-64 w-64 rounded-full bg-info/10 blur-[90px]" />
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 opacity-[0.35] [mask-image:radial-gradient(ellipse_at_top,#000_5%,transparent_70%)] grid-bg"
        />
        <div className="relative p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="inline-flex items-center gap-2 rounded-pill border border-neon/30 bg-neon/5 px-2.5 py-1 font-mono text-[10px] uppercase tracking-[0.18em] text-neon">
              <span aria-hidden className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-neon opacity-70" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-neon" />
              </span>
              Live markets
            </p>
            <h1 className="mt-3 text-3xl font-semibold leading-[1.05] tracking-tight text-white sm:text-[2.6rem]">
              Trade <span className="text-gradient">pump.fun</span> like a terminal
            </h1>
            <p className="mt-2 max-w-xl text-sm leading-relaxed text-mute">
              Honest buy/sell client — not a sniper. Click any row to open the trade panel.
              Simulate mode is on by default; switch to live only when you mean it.
            </p>
          </div>
          <form onSubmit={onSearch} className="flex w-full gap-2 sm:w-auto">
            <div className="relative flex-1 sm:w-80 sm:flex-none">
              <span
                aria-hidden
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-mute-2"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <circle cx="7" cy="7" r="4.5" />
                  <path d="M10.5 10.5l3 3" strokeLinecap="round" />
                </svg>
              </span>
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Paste mint, search name or ticker"
                className="field pl-9 pr-12"
              />
              <span
                aria-hidden
                className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-line bg-ink-850 px-1.5 py-0.5 font-mono text-[9px] text-mute-2 sm:block"
              >
                ⏎
              </span>
            </div>
            <button type="submit" className="btn-primary">
              Open
            </button>
          </form>
        </div>

        <div className="relative mt-5 grid grid-cols-2 gap-2 sm:grid-cols-4">
          <HeroStat label="SOL / USD" value={solUsd != null ? `$${solUsd.toFixed(2)}` : "—"} />
          <HeroStat
            label="Wallet"
            value={sol != null ? `${sol.toFixed(4)} SOL` : "not connected"}
            tone={sol != null ? "neon" : "mute"}
          />
          <HeroStat label="Holdings" value={String(holdings.length)} />
          <HeroStat label="Listed" value={String(coins.length)} />
        </div>

        <div className="relative mt-4 flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-line bg-ink-900/70 p-0.5">
            {(["trending", "newest"] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setQ("");
                  setKind(k);
                }}
                className={`press relative rounded-md px-3 py-1.5 font-mono text-[11px] uppercase tracking-wide transition-all duration-150 ${
                  kind === k && !q
                    ? "bg-neon/15 text-neon shadow-[inset_0_0_0_1px_rgba(61,255,154,0.35)]"
                    : "text-mute hover:text-white"
                }`}
              >
                {k}
              </button>
            ))}
          </div>
          {sourceLabel ? (
            <span className="chip truncate max-w-[16rem]">{sourceLabel}</span>
          ) : null}
          <span className="ml-auto hidden items-center gap-1.5 font-mono text-[10px] text-mute-2 sm:flex">
            <kbd className="rounded border border-line bg-ink-900 px-1.5 py-0.5">↵</kbd>
            to open a mint
          </span>
        </div>
        </div>
      </section>

      {error ? (
        <div className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-danger">
          <p className="font-mono font-semibold">Markets API error</p>
          <p className="mt-1 font-mono text-xs text-mute">{error}</p>
          <p className="mt-2 text-xs text-mute">
            Paste a mint above and press Open — on-chain quotes still work without the HTTP list.
          </p>
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[1.4fr_0.9fr]">
        <div className="panel overflow-hidden">
          <div className="panel-head">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex h-6 w-6 items-center justify-center rounded-md border border-line bg-ink-850 text-neon">
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
                  <path d="M2 12l3.5-4 3 2.5L13 4" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M10 4h3v3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              <h2 className="truncate font-mono text-xs font-semibold text-white">Market board</h2>
              <span className="chip">{coins.length}</span>
            </div>
            <span className="kicker hidden sm:block">click a row to trade</span>
          </div>
          {loading ? <MarketsSkeleton /> : coins.length === 0 && !error ? (
            <EmptyMarkets />
          ) : (
            <>
              {/* Mobile cards */}
              <ul className="divide-y divide-line-soft sm:hidden">
                {coins.map((c) => {
                  const active = activeMint === c.mint;
                  return (
                    <li
                      key={c.mint}
                      onClick={() => setActiveMint(c.mint)}
                      className={`relative flex cursor-pointer items-center gap-3 px-3 py-3 transition-colors ${
                        active
                          ? "border-l-2 border-l-neon bg-neon/10 pl-[calc(0.75rem-2px)]"
                          : "border-l-2 border-l-transparent hover:bg-ink-800/80 active:bg-ink-800"
                      }`}
                    >
                      <CoinImage src={c.imageUri ?? null} alt={c.symbol} size={36} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <p className="truncate text-sm font-medium">{c.name}</p>
                          <span className="font-mono text-[11px] text-mute-2">${c.symbol}</span>
                        </div>
                        <p className="truncate font-mono text-[11px] text-mute">
                          {formatUsd(c.usdMarketCap ?? null)} ·{" "}
                          {c.lastTradeAt
                            ? timeAgo(c.lastTradeAt)
                            : c.createdAt
                              ? timeAgo(c.createdAt)
                              : "—"}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide ${
                          c.complete
                            ? "border-warn/40 bg-warn/5 text-warn"
                            : "border-neon/40 bg-neon/5 text-neon"
                        }`}
                      >
                        {c.complete ? "grad" : "curve"}
                      </span>
                      <span aria-hidden className="shrink-0 text-mute-2">›</span>
                    </li>
                  );
                })}
              </ul>
              {/* Desktop table */}
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-sm">
                  <thead className="bg-ink-850/80 font-mono text-[10px] uppercase tracking-widest text-mute backdrop-blur">
                    <tr>
                      <th className="px-3 py-2.5">Coin</th>
                      <th className="hidden px-3 py-2.5 lg:table-cell">Mint</th>
                      <th className="px-3 py-2.5 text-right">MC USD</th>
                      <th className="hidden px-3 py-2.5 text-right md:table-cell">MC SOL</th>
                      <th className="px-3 py-2.5">Status</th>
                      <th className="hidden px-3 py-2.5 md:table-cell">Last</th>
                      <th className="px-2 py-2.5 text-right"><span className="sr-only">Trade</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {coins.map((c) => {
                      const active = activeMint === c.mint;
                      return (
                        <tr
                          key={c.mint}
                          className={`group relative cursor-pointer border-t border-line-soft/40 transition-colors ${
                            active
                              ? "bg-neon/10"
                              : "hover:bg-ink-800/60"
                          }`}
                          onClick={() => setActiveMint(c.mint)}
                        >
                          <td
                            className={`relative px-3 py-2.5 ${
                              active ? "border-l-2 border-l-neon" : "border-l-2 border-l-transparent"
                            }`}
                          >
                            <div className="flex items-center gap-2.5">
                              <CoinImage src={c.imageUri ?? null} alt={c.symbol} size={30} />
                              <div className="min-w-0">
                                <div className="truncate font-medium">{c.name}</div>
                                <div className="font-mono text-[11px] text-mute-2">${c.symbol}</div>
                              </div>
                            </div>
                          </td>
                          <td className="hidden px-3 py-2.5 lg:table-cell">
                            <div className="flex items-center gap-1.5 font-mono text-xs">
                              <span className="text-mute">{shortenAddress(c.mint, 6, 6)}</span>
                              <CopyButton value={c.mint} label="copy" />
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono text-xs">
                            {formatUsd(c.usdMarketCap ?? null)}
                          </td>
                          <td className="hidden px-3 py-2.5 text-right font-mono text-xs md:table-cell">
                            {c.marketCapSol != null ? compactNumber(c.marketCapSol) : "—"}
                          </td>
                          <td className="px-3 py-2.5">
                            {c.complete ? (
                              <span className="rounded border border-warn/40 bg-warn/5 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-warn">
                                graduated
                              </span>
                            ) : (
                              <span className="rounded border border-neon/40 bg-neon/5 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-neon">
                                curve
                              </span>
                            )}
                          </td>
                          <td className="hidden px-3 py-2.5 font-mono text-[11px] text-mute md:table-cell">
                            {c.lastTradeAt
                              ? timeAgo(c.lastTradeAt)
                              : c.createdAt
                                ? timeAgo(c.createdAt)
                                : "—"}
                          </td>
                          <td className="px-2 py-2.5 text-right">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveMint(c.mint);
                              }}
                              className={`press inline-flex h-8 items-center gap-1 rounded-md border px-2.5 font-mono text-[11px] font-semibold transition-colors ${
                                active
                                  ? "border-neon/60 bg-neon/15 text-neon"
                                  : "border-line bg-ink-850 text-mute hover:border-neon hover:bg-neon/10 hover:text-neon"
                              }`}
                              aria-label={`Trade ${c.name} (${c.symbol})`}
                            >
                              Trade
                              <span aria-hidden>›</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        {/* Desktop inline panel */}
        <aside className="hidden lg:sticky lg:top-20 lg:block lg:self-start">
          {activeMint ? (
            activeCoin ? (
              <QuickTradePanel
                mint={activeMint}
                name={activeCoin.name}
                symbol={activeCoin.symbol}
                imageUri={activeCoin.imageUri}
                onClose={() => setActiveMint(null)}
                holdings={holdings}
              />
            ) : (
              <QuickTradePanel
                mint={activeMint}
                onClose={() => setActiveMint(null)}
                holdings={holdings}
              />
            )
          ) : (
            <div className="panel p-6 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl border border-neon/25 bg-neon/5 text-neon shadow-[0_0_24px_-10px_rgba(61,255,154,0.9)]">
                <svg width="20" height="20" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
                  <path d="M2 13l4-4 3 2 4-6 3 3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <p className="mt-3 font-mono text-sm font-semibold text-white">Pick a coin to start</p>
              <p className="mx-auto mt-1 max-w-[24ch] text-[11px] leading-relaxed text-mute">
                Click any row — or paste a mint above — to open the trade panel.
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
                <span className="chip">fee-aware sizing</span>
                <span className="chip">paper by default</span>
              </div>
            </div>
          )}
          {activeCoin ? (
            <div className="mt-3 text-right">
              <Link
                href={`/coin/${activeCoin.mint}`}
                className="press inline-flex items-center gap-1 rounded border border-line bg-ink-900 px-3 py-1.5 font-mono text-[11px] text-mute hover:border-neon hover:text-neon"
              >
                Open full coin page
                <span aria-hidden>↗</span>
              </Link>
            </div>
          ) : null}
        </aside>
      </div>

      {/* Mobile bottom sheet (pops up over the list) */}
      <MobileTradeSheet
        open={!!activeMint && isMobile}
        onClose={() => setActiveMint(null)}
        mint={activeMint}
        name={activeCoin?.name}
        symbol={activeCoin?.symbol}
        imageUri={activeCoin?.imageUri}
        holdings={holdings}
      />
    </div>
  );
}

function HeroStat({
  label,
  value,
  tone = "mute",
}: {
  label: string;
  value: string;
  tone?: "mute" | "neon";
}) {
  return (
    <div className="rounded-xl border border-line/70 bg-ink-950/40 px-3 py-2 backdrop-blur-sm">
      <p className="font-mono text-[9px] uppercase tracking-[0.16em] text-mute-2">{label}</p>
      <p
        className={`mt-1 truncate font-mono text-sm ${
          tone === "neon" ? "text-neon" : "text-zinc-100"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

function MarketsSkeleton() {
  return (
    <div className="divide-y divide-line/40">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-3 py-3">
          <div className="h-9 w-9 shrink-0 rounded-full skeleton" />
          <div className="flex-1 space-y-1.5">
            <div className="h-3 w-1/3 rounded skeleton" />
            <div className="h-2.5 w-1/2 rounded skeleton" />
          </div>
          <div className="h-4 w-12 rounded skeleton" />
        </div>
      ))}
    </div>
  );
}

function EmptyMarkets() {
  return (
    <div className="flex flex-col items-center gap-3 px-4 py-16 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-full border border-line bg-ink-850 text-mute">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <circle cx="9" cy="9" r="6" />
          <path d="M13.5 13.5L17 17" strokeLinecap="round" />
        </svg>
      </div>
      <p className="font-mono text-sm">No coins returned</p>
      <p className="max-w-sm text-[11px] text-mute-2">
        Paste a mint above to load it directly via on-chain. RPCs are rate-limited — get a free
        Helius key at heliums.com and set NEXT_PUBLIC_SOLANA_RPC_URL in .env.local.
      </p>
    </div>
  );
}
