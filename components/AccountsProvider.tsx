"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  bumpIdleTimer,
  findAccountByUsername,
  getActiveAccountId,
  getStoredAccount,
  importStoredAccount,
  isAccountsCapable,
  listAccounts,
  lockAccount,
  registerIdleLockHandler,
  removeAccount as removeStoredAccount,
  createAccount as createStoredAccount,
  unlockAccount,
  type AccountSummary,
} from "@/lib/accounts";
import {
  cloudAvailable,
  cloudFetchAccount,
  cloudRegisterAccount,
  cloudRestoreSnapshot,
  cloudSyncAccount,
} from "@/lib/cloud";
type AccountsContext = {
  ready: boolean;
  capable: boolean;
  activeId: string | null;
  activeAccount: AccountSummary | null;
  accounts: AccountSummary[];
  create: (args: { username: string; pin: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  unlock: (args: { accountId: string; pin: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  switchTo: (accountId: string) => void;
  lock: () => void;
  remove: (accountId: string) => void;
  /** True when DATABASE_URL is configured and cloud backup is usable. */
  cloudReady: boolean;
  /** Unlock/restore an account that only exists in the cloud (new device). */
  cloudUnlock: (
    args: { username: string; pin: string },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
};

const AccountsContext = createContext<AccountsContext | null>(null);

export function AccountsProvider({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  const [capable, setCapable] = useState(false);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [cloudReady, setCloudReady] = useState(false);

  useEffect(() => {
    setCapable(isAccountsCapable());
    setAccounts(listAccounts());
    setActiveId(getActiveAccountId());
    setHydrated(true);
    void cloudAvailable().then(setCloudReady);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent("pump-trader:account", { detail: { id: activeId } }));
  }, [activeId]);

  const refresh = useCallback(() => {
    setAccounts(listAccounts());
    setActiveId(getActiveAccountId());
  }, []);

  const create = useCallback<AccountsContext["create"]>(async ({ username, pin }) => {
    const r = await createStoredAccount({ username, pin });
    if ("error" in r) return { ok: false, error: r.error };
    refresh();
    // Best effort: publish the PIN-wrapped vault so another device can unlock
    // this account, then push the first encrypted snapshot.
    const stored = getStoredAccount(r.account.id);
    if (stored) {
      void cloudRegisterAccount(stored).then((res) => {
        if (res.ok) void cloudSyncAccount(stored.id, stored.username);
      });
    }
    return { ok: true };
  }, [refresh]);

  const unlock = useCallback<AccountsContext["unlock"]>(async ({ accountId, pin }) => {
    const r = await unlockAccount({ accountId, pin });
    if ("error" in r) return { ok: false, error: r.error };
    refresh();
    void cloudSyncAccount(r.account.id, r.account.username);
    return { ok: true };
  }, [refresh]);

  const cloudUnlock = useCallback<AccountsContext["cloudUnlock"]>(
    async ({ username, pin }) => {
      const record = await cloudFetchAccount(username);
      if (!record) {
        return { ok: false, error: "No cloud backup found for that username." };
      }
      const local = findAccountByUsername(record.username);
      const summary = local
        ? { id: local.id }
        : importStoredAccount({
            id: record.id,
            username: record.username,
            createdAt: record.createdAt,
            lastAt: Date.now(),
            saltB64: record.saltB64,
            iterations: record.iterations,
            wrappedVaultB64: record.wrappedVaultB64,
            wrapIvB64: record.wrapIvB64,
          });
      if (!summary) {
        return { ok: false, error: "Could not install that cloud account." };
      }
      const r = await unlockAccount({ accountId: summary.id, pin });
      if ("error" in r) return { ok: false, error: r.error };
      // First unlock on a new device: pull the encrypted snapshot before the
      // provider starts showing positions.
      await cloudRestoreSnapshot(summary.id, record.username);
      refresh();
      return { ok: true };
    },
    [refresh],
  );

  const switchTo = useCallback((accountId: string) => {
    // Lock first so we don't carry the previous vault key into a different account.
    // Disable auto-trade for the previous account as well — switching means the
    // owner is no longer actively monitoring that account's bot.
    if (typeof window !== "undefined" && activeId && activeId !== accountId) {
      try {
        const key = `pump-trader:acct:${activeId}:settings:v1`;
        const raw = window.localStorage.getItem(key);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        window.localStorage.setItem(
          key,
          JSON.stringify({
            ...parsed,
            autoTrade: false,
            autoSell: false,
            pipelineEnabled: parsed.pipelineEnabled,
          }),
        );
      } catch {
        // ignore
      }
    }
    lockAccount();
    setActiveId(accountId);
  }, [activeId]);

  const lock = useCallback(() => {
    // Disable auto-trade / auto-sell for this account before locking so the bot
    // can't keep running unattended while the device owner is away.
    if (typeof window !== "undefined" && activeId) {
      try {
        const key = `pump-trader:acct:${activeId}:settings:v1`;
        const raw = window.localStorage.getItem(key);
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        window.localStorage.setItem(
          key,
          JSON.stringify({
            ...parsed,
            autoTrade: false,
            autoSell: false,
            pipelineEnabled: parsed.pipelineEnabled,
          }),
        );
      } catch {
        // ignore
      }
    }
    // Last chance to back up while the vault key is still in memory.
    const current = accounts.find((a) => a.id === activeId);
    if (activeId && current) void cloudSyncAccount(activeId, current.username);
    lockAccount();
    setActiveId(null);
  }, [activeId, accounts]);

  const remove = useCallback((accountId: string) => {
    removeStoredAccount(accountId);
    refresh();
  }, [refresh]);

  useEffect(() => {
    const off = registerIdleLockHandler(() => {
      setActiveId(null);
    });
    return off;
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !activeId) return;
    const events = ["mousedown", "keydown", "touchstart", "scroll"];
    const bump = () => bumpIdleTimer();
    for (const e of events) window.addEventListener(e, bump, { passive: true });
    bump();
    return () => {
      for (const e of events) window.removeEventListener(e, bump);
    };
  }, [activeId]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.id === activeId) ?? null,
    [accounts, activeId],
  );

  // Background backup: every minute and whenever the tab is hidden, push an
  // encrypted snapshot so positions/settings survive a cleared browser or a
  // device switch.
  useEffect(() => {
    if (!cloudReady || !activeId || !activeAccount) return;
    const sync = () => void cloudSyncAccount(activeId, activeAccount.username);
    const id = setInterval(sync, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") sync();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cloudReady, activeId, activeAccount]);

  const value = useMemo<AccountsContext>(
    () => ({
      ready: hydrated,
      capable,
      activeId,
      activeAccount,
      accounts,
      create,
      unlock,
      switchTo,
      lock,
      remove,
      cloudReady,
      cloudUnlock,
    }),
    [
      hydrated,
      capable,
      activeId,
      activeAccount,
      accounts,
      create,
      unlock,
      switchTo,
      lock,
      remove,
      cloudReady,
      cloudUnlock,
    ],
  );

  return <AccountsContext.Provider value={value}>{children}</AccountsContext.Provider>;
}

export function useAccounts(): AccountsContext {
  const ctx = useContext(AccountsContext);
  if (!ctx) throw new Error("useAccounts must be used inside AccountsProvider");
  return ctx;
}

/**
 * Tiny hook for components that need to know the active account id (for scoped
 * localStorage reads). Returns null when logged out.
 */
export function useActiveAccountId(): string | null {
  const { activeId } = useAccounts();
  return activeId;
}