import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, ensureSchema, getSql } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type AccountRow = {
  username: string;
  account_id: string;
  salt_b64: string;
  iterations: number;
  wrapped_vault_b64: string;
  wrap_iv_b64: string;
  created_at: string;
};

function normalizeUsername(value: string): string {
  return value.trim().toLowerCase();
}

function validUsername(value: string): boolean {
  return value.length >= 2 && value.length <= 24 && /^[a-z0-9 _.-]+$/.test(value);
}

function isB64(value: unknown, max = 4096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export async function GET(request: NextRequest) {
  if (!dbConfigured()) {
    return NextResponse.json({ error: "cloud_not_configured" }, { status: 503 });
  }
  const username = normalizeUsername(request.nextUrl.searchParams.get("username") ?? "");
  if (!validUsername(username)) {
    return NextResponse.json({ error: "invalid_username" }, { status: 400 });
  }
  try {
    await ensureSchema();
    const sql = getSql();
    const rows = (await sql`
      SELECT username, account_id, salt_b64, iterations, wrapped_vault_b64, wrap_iv_b64, created_at
      FROM app_accounts
      WHERE username = ${username}
      LIMIT 1
    `) as AccountRow[];
    const row = rows[0];
    if (!row) {
      return NextResponse.json({ account: null }, { status: 404 });
    }
    return NextResponse.json(
      {
        account: {
          id: row.account_id,
          username: row.username,
          createdAt: new Date(row.created_at).getTime(),
          saltB64: row.salt_b64,
          iterations: Number(row.iterations),
          wrappedVaultB64: row.wrapped_vault_b64,
          wrapIvB64: row.wrap_iv_b64,
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("[cloud/account] GET failed:", err);
    return NextResponse.json({ error: "cloud_unavailable" }, { status: 502 });
  }
}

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
  const accountId = String(body.id ?? "").trim();
  const saltB64 = body.saltB64;
  const wrappedVaultB64 = body.wrappedVaultB64;
  const wrapIvB64 = body.wrapIvB64;
  const iterations = Number(body.iterations);

  if (!validUsername(username)) {
    return NextResponse.json({ error: "invalid_username" }, { status: 400 });
  }
  if (!accountId || accountId.length > 128) {
    return NextResponse.json({ error: "invalid_account_id" }, { status: 400 });
  }
  if (!isB64(saltB64) || !isB64(wrappedVaultB64) || !isB64(wrapIvB64)) {
    return NextResponse.json({ error: "invalid_vault" }, { status: 400 });
  }
  if (!Number.isInteger(iterations) || iterations < 50_000 || iterations > 1_000_000) {
    return NextResponse.json({ error: "invalid_iterations" }, { status: 400 });
  }

  try {
    await ensureSchema();
    const sql = getSql();
    // One username per cloud account. A second device registering the same
    // name with a different vault must not overwrite the first one.
    const existing = (await sql`
      SELECT account_id FROM app_accounts WHERE username = ${username} LIMIT 1
    `) as { account_id: string }[];
    if (existing[0] && existing[0].account_id !== accountId) {
      return NextResponse.json({ error: "username_taken" }, { status: 409 });
    }
    await sql`
      INSERT INTO app_accounts (
        username, account_id, salt_b64, iterations, wrapped_vault_b64, wrap_iv_b64
      ) VALUES (
        ${username}, ${accountId}, ${saltB64}, ${iterations}, ${wrappedVaultB64}, ${wrapIvB64}
      )
      ON CONFLICT (username) DO UPDATE SET
        salt_b64 = EXCLUDED.salt_b64,
        iterations = EXCLUDED.iterations,
        wrapped_vault_b64 = EXCLUDED.wrapped_vault_b64,
        wrap_iv_b64 = EXCLUDED.wrap_iv_b64,
        updated_at = now()
      WHERE app_accounts.account_id = EXCLUDED.account_id
    `;
    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("[cloud/account] POST failed:", err);
    return NextResponse.json({ error: "cloud_unavailable" }, { status: 502 });
  }
}
