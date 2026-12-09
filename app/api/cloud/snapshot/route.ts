import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, ensureSchema, getSql } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BLOB = 1_500_000; // ~1.5 MB: enough for positions, settings and logs.

function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

/** Download the encrypted account snapshot (opaque to the server). */
export async function GET(request: NextRequest) {
  if (!dbConfigured()) {
    return NextResponse.json({ error: "cloud_not_configured" }, { status: 503 });
  }
  const username = normalizeUsername(request.nextUrl.searchParams.get("username") ?? "");
  if (!username) {
    return NextResponse.json({ error: "invalid_username" }, { status: 400 });
  }
  try {
    await ensureSchema();
    const sql = getSql();
    const rows = (await sql`
      SELECT blob, updated_at FROM app_snapshots WHERE username = ${username} LIMIT 1
    `) as { blob: string; updated_at: string }[];
    const row = rows[0];
    if (!row) {
      return NextResponse.json({ blob: null }, { status: 404 });
    }
    return NextResponse.json(
      { blob: row.blob, updatedAt: new Date(row.updated_at).getTime() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[cloud/snapshot] GET failed:", err);
    return NextResponse.json({ error: "cloud_unavailable" }, { status: 502 });
  }
}

/** Upload the encrypted snapshot for an existing cloud account. */
export async function POST(request: NextRequest) {
  if (!dbConfigured()) {
    return NextResponse.json({ error: "cloud_not_configured" }, { status: 503 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  const username = normalizeUsername(String(body.username ?? ""));
  const blob = body.blob;
  if (!username) {
    return NextResponse.json({ error: "invalid_username" }, { status: 400 });
  }
  if (typeof blob !== "string" || blob.length === 0 || blob.length > MAX_BLOB) {
    return NextResponse.json({ error: "invalid_blob" }, { status: 400 });
  }
  try {
    await ensureSchema();
    const sql = getSql();
    const account = (await sql`
      SELECT 1 FROM app_accounts WHERE username = ${username} LIMIT 1
    `) as unknown[];
    if (account.length === 0) {
      return NextResponse.json({ error: "unknown_account" }, { status: 404 });
    }
    await sql`
      INSERT INTO app_snapshots (username, blob) VALUES (${username}, ${blob})
      ON CONFLICT (username) DO UPDATE SET blob = EXCLUDED.blob, updated_at = now()
    `;
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[cloud/snapshot] POST failed:", err);
    return NextResponse.json({ error: "cloud_unavailable" }, { status: 502 });
  }
}
