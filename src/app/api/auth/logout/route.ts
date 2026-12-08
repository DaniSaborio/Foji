import { NextRequest, NextResponse } from "next/server";
import { clearCookieString } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const isSecure = new URL(req.url).protocol === "https:";
  const res = NextResponse.json({ ok: true });
  res.headers.set("Set-Cookie", clearCookieString(isSecure));
  return res;
}
