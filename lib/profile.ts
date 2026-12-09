/**
 * Per-account profile data (display name, color, bio, last-used RPC preset).
 * Stored as plain JSON under "profile:v1" in the per-account namespace.
 */

import { useEffect, useState } from "react";
import { safeReadScoped, safeWriteScoped } from "./accounts";

const PROFILE_KEY = "profile:v1";
const PROFILE_CHANGED_EVENT = "pump-trader:profile";

export type AccountProfile = {
  username: string;
  bio?: string;
  /** Optional accent color for the UI (e.g. "#39ff88"). */
  color?: string;
  /** Optional avatar emoji override (falls back to the initial letter). */
  emoji?: string;
  /** Last RPC preset the user picked. Free-form string. */
  lastRpcPreset?: string;
  updatedAt: number;
};

export function loadAccountProfile(accountId: string | null): AccountProfile | null {
  if (!accountId) return null;
  return safeReadScoped<AccountProfile | null>(accountId, PROFILE_KEY, null);
}

export function saveAccountProfile(accountId: string | null, profile: AccountProfile): void {
  if (!accountId) return;
  safeWriteScoped(accountId, PROFILE_KEY, { ...profile, updatedAt: Date.now() });
}

/** Tell every mounted surface (header avatar, drawers) that the profile changed. */
export function announceProfileChange(accountId: string | null): void {
  if (typeof window === "undefined" || !accountId) return;
  window.dispatchEvent(new CustomEvent(PROFILE_CHANGED_EVENT, { detail: { accountId } }));
}

/**
 * Profile for the active account, re-read whenever any component saves one (or
 * another tab does), so avatar color/emoji never go stale.
 */
export function useAccountProfile(accountId: string | null): AccountProfile | null {
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  useEffect(() => {
    setProfile(loadAccountProfile(accountId));
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ accountId?: string }>).detail;
      if (detail?.accountId && detail.accountId !== accountId) return;
      setProfile(loadAccountProfile(accountId));
    };
    window.addEventListener(PROFILE_CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PROFILE_CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [accountId]);
  return profile;
}