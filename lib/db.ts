import "server-only";
import { neon } from "@neondatabase/serverless";

/**
 * Neon (serverless Postgres) client for cloud accounts and encrypted backups.
 *
 * Configure it with DATABASE_URL (Neon dashboard → Connection string). When it
 * is missing, every /api/cloud route responds 503 and the app keeps working as
 * a purely local dashboard.
 *
 * What is stored here is deliberately opaque: the PIN never leaves the device,
 * and the vault key is wrapped client-side. The server only sees the wrapped
 * vault (so another device can unlock with the same PIN) and an AES-GCM
 * snapshot blob that it cannot read.
 */

export function dbConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

export function getSql() {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not configured");
  return neon(url);
}

let schemaReady: Promise<void> | null = null;

export function ensureSchema(): Promise<void> {
  if (!dbConfigured()) {
    return Promise.reject(new Error("DATABASE_URL is not configured"));
  }
  if (!schemaReady) {
    schemaReady = (async () => {
      const sql = getSql();
      await sql`
        CREATE TABLE IF NOT EXISTS app_accounts (
          username TEXT PRIMARY KEY,
          account_id TEXT NOT NULL,
          salt_b64 TEXT NOT NULL,
          iterations INTEGER NOT NULL,
          wrapped_vault_b64 TEXT NOT NULL,
          wrap_iv_b64 TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
      await sql`
        CREATE TABLE IF NOT EXISTS app_snapshots (
          username TEXT PRIMARY KEY,
          blob TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `;
    })().catch((err) => {
      // Let the next request retry instead of caching a failed promise.
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}
