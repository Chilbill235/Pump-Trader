"use client";

import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { useEffect, useMemo } from "react";
import { useSettings } from "./SettingsProvider";
import { WindowWalletAdapter } from "@/lib/wallets/window-wallet";

/**
 * We build a WindowWalletAdapter per supported brand (Phantom, Solflare,
 * Trust, Coinbase). They are real `BaseSignerWalletAdapter` instances, so
 * the wallet-adapter-react context (useWallet, signTransaction,
 * sendTransaction, etc.) works uniformly for every view in the app.
 *
 * This avoids both:
 *   - The "registered as a Standard Wallet" warning you get when you stack
 *     the Wallet Standard adapter on top of an already-registered Standard
 *     wallet, and
 *   - The "wallet disconnected / null publicKey" race that happens when
 *     components read `useWallet().publicKey` while the picker is calling
 *     `window.solana.connect()` directly.
 */
export function AppWalletProvider({ children }: { children: React.ReactNode }) {
  const { settings } = useSettings();
  const wallets = useMemo(
    () => [
      new WindowWalletAdapter("Phantom"),
      new WindowWalletAdapter("Solflare"),
      new WindowWalletAdapter("Trust Wallet"),
      new WindowWalletAdapter("Coinbase Wallet"),
    ],
    [],
  );
  return (
    <ConnectionProvider endpoint={settings.rpcUrl}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletSync wallets={wallets} />
        {children}
      </WalletProvider>
    </ConnectionProvider>
  );
}

/**
 * Keeps `useWallet()` in step with the extension.
 *
 * The wallet is the source of truth, and it can change state while this page
 * is open: the user connects from the extension popup, switches accounts, or
 * locks the wallet. Polling `sync()` (a local read, no RPC) plus rescanning on
 * focus / visibility change means the app notices immediately instead of
 * showing "Connect" until the page is reloaded.
 */
function WalletSync({ wallets }: { wallets: WindowWalletAdapter[] }) {
  useEffect(() => {
    const syncAll = () => {
      for (const w of wallets) {
        try {
          w.rescan();
          w.sync();
        } catch {
          // A misbehaving provider must not break the app.
        }
      }
    };
    syncAll();
    const id = window.setInterval(syncAll, 4_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") syncAll();
    };
    window.addEventListener("focus", syncAll);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("focus", syncAll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [wallets]);
  return null;
}