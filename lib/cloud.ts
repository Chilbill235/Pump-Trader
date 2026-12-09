"use client";

/**
 * Optional cloud backup (Neon Postgres behind /api/cloud/*).
 *
 * Privacy model: the PIN never leaves this device. The server stores only the
 * PIN-wrapped vault key (so another device can unlock with the same PIN) and an
 * AES-GCM snapshot that it cannot decrypt. When DATABASE_URL is not configured
 * the routes answer 503 and every helper here fails soft, leaving the app fully
 * local.
 */

import { decryptForAccount, encryptForAccount } from "./crypto-store";
import { getAccountPrefix, type StoredAccount } from "./accounts";

export type CloudAccountRecord = {
  id: string;
  username: string;
  createdAt: number;
  saltB64: string;
  iterations: number;
  wrappedVaultB64: string;
  wrapIvB64: string;
};

export type CloudResult = { ok: true } | { ok: false; error: string };

let statusPromise: Promise<boolean> | null = null;

export function cloudAvailable(): Promise<boolean> {
  if (!statusPromise) {
    statusPromise = fetch("/api/cloud/status", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { enabled?: boolean } | null) => Boolean(json?.enabled))
      .catch(() => false);
  }
  return statusPromise;
}

async function readError(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as { error?: string; message?: string };
    return json.error ?? json.message ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** Register (or refresh) this device's account record in the cloud. */
export async function cloudRegisterAccount(record: StoredAccount): Promise<CloudResult> {
  try {
    const res = await fetch("/api/cloud/account", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: record.id,
        username: record.username,
        saltB64: record.saltB64,
        iterations: record.iterations,
        wrappedVaultB64: record.wrappedVaultB64,
        wrapIvB64: record.wrapIvB64,
      }),
    });
    if (!res.ok) return { ok: false, error: await readError(res) };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Fetch a cloud account record so a new device can unlock with its PIN. */
export async function cloudFetchAccount(username: string): Promise<CloudAccountRecord | null> {
  try {
    const res = await fetch(`/api/cloud/account?username=${encodeURIComponent(username)}`, {
      cache: "no-store",
    });
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const json = (await res.json()) as { account?: CloudAccountRecord | null };
    return json.account ?? null;
  } catch {
    return null;
  }
}

/** Raw localStorage snapshot for one account namespace (relative keys). */
export function snapshotLocal(accountId: string): Record<string, string> {
  if (typeof window === "undefined") return {};
  const prefix = getAccountPrefix(accountId);
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const value = window.localStorage.getItem(key);
      if (value != null) out[key.slice(prefix.length)] = value;
    }
  } catch {
    // private mode / quota — treat as empty
  }
  return out;
}

function restoreLocal(accountId: string, data: Record<string, string>): number {
  if (typeof window === "undefined") return 0;
  const prefix = getAccountPrefix(accountId);
  let restored = 0;
  for (const [relative, value] of Object.entries(data)) {
    if (typeof value !== "string") continue;
    try {
      window.localStorage.setItem(`${prefix}${relative}`, value);
      restored += 1;
    } catch {
      // ignore quota
    }
  }
  return restored;
}

/** Encrypt a snapshot with the in-memory vault key and upload it. */
export async function cloudSyncAccount(
  accountId: string,
  username: string,
): Promise<CloudResult> {
  if (!(await cloudAvailable())) return { ok: false, error: "cloud_not_configured" };
  const local = snapshotLocal(accountId);
  if (Object.keys(local).length === 0) return { ok: true };
  const blob = await encryptForAccount(accountId, { v: 1, at: Date.now(), data: local });
  if (!blob) return { ok: false, error: "account_locked" };
  try {
    const res = await fetch("/api/cloud/snapshot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, blob }),
    });
    if (!res.ok) return { ok: false, error: await readError(res) };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Pull the cloud snapshot into an empty local namespace. Existing local data is
 * never overwritten — the newest local state uploads on the next sync instead.
 */
export async function cloudRestoreSnapshot(
  accountId: string,
  username: string,
): Promise<number> {
  if (!(await cloudAvailable())) return 0;
  if (Object.keys(snapshotLocal(accountId)).length > 0) return 0;
  try {
    const res = await fetch(`/api/cloud/snapshot?username=${encodeURIComponent(username)}`, {
      cache: "no-store",
    });
    if (!res.ok) return 0;
    const json = (await res.json()) as { blob?: string | null };
    if (!json.blob) return 0;
    const payload = await decryptForAccount<{ data?: Record<string, string> }>(
      accountId,
      json.blob,
      {},
    );
    if (!payload?.data) return 0;
    return restoreLocal(accountId, payload.data);
  } catch {
    return 0;
  }
}
