import { NextResponse } from "next/server";
import { dbConfigured } from "@/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Lets the client hide cloud UI when DATABASE_URL is not configured. */
export async function GET() {
  return NextResponse.json(
    { enabled: dbConfigured() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
