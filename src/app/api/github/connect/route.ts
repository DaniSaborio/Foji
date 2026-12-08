import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getSession } from "@/lib/auth";
import { signState } from "@/lib/oauth-state";
import { authorizeUrl, getMissingAuthConfigError } from "@/lib/github-oauth";

export const dynamic = "force-dynamic";

// Conecta (o reconecta) la cuenta de GitHub del socio actual desde Perfil.
// Si no hay sesión activa, delega al login normal con GitHub.
export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.redirect(new URL("/api/auth/github", req.url));
  }

  const { env } = getCloudflareContext();
  const configErr = getMissingAuthConfigError(env);
  if (configErr) {
    console.error("[github/connect] falta configuración:", configErr);
    return NextResponse.redirect(new URL(`/admin/profile?error=${configErr}`, req.url));
  }

  const redirectUri = new URL("/api/github/callback", req.url).toString();
  const state = await signState(session.uid, env.SESSION_SECRET);
  return NextResponse.redirect(authorizeUrl(env, redirectUri, state));
}
