import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { verifyState } from "@/lib/oauth-state";
import {
  exchangeCode,
  fetchGithubUser,
  findOrCreateUser,
  getMissingAuthConfigError,
  hasAllowedLogins,
  isAllowed,
  saveGithubAccount,
} from "@/lib/github-oauth";
import { signSession, sessionCookieString } from "@/lib/session";

export const dynamic = "force-dynamic";

// Callback del OAuth de GitHub. Valida el state, canjea el code, aplica la
// lista blanca, crea/encuentra el usuario, guarda su token e inicia sesión.
export async function GET(req: NextRequest) {
  const { env } = getCloudflareContext();
  const url = new URL(req.url);
  const isSecure = url.protocol === "https:";

  const configErr = getMissingAuthConfigError(env);
  if (configErr) {
    console.error("[github/callback] falta configuración:", configErr);
    return NextResponse.redirect(new URL(`/login?error=${configErr}`, req.url));
  }

  const ghError = url.searchParams.get("error");
  if (ghError) {
    console.warn("[github/callback] GitHub devolvió error:", ghError, url.searchParams.get("error_description"));
    return NextResponse.redirect(new URL("/login?error=oauth", req.url));
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  const parsed = await verifyState(state, env.SESSION_SECRET);
  if (!parsed || !code) {
    return NextResponse.redirect(new URL("/login?error=oauth", req.url));
  }

  const isReconnect = Boolean(parsed.uid);
  const errorBase = isReconnect ? "/admin/profile" : "/login";

  const redirectUri = new URL("/api/github/callback", req.url).toString();
  let tok;
  try {
    tok = await exchangeCode(env, code, redirectUri);
  } catch (e) {
    console.error("[github/callback] fallo al canjear code:", e);
    return NextResponse.redirect(new URL(`${errorBase}?error=token`, req.url));
  }

  if (!tok.access_token) {
    console.error("[github/callback] GitHub no devolvió access_token:", tok.error, tok.error_description);
    return NextResponse.redirect(new URL(`${errorBase}?error=token`, req.url));
  }

  let ghUser;
  try {
    ghUser = await fetchGithubUser(tok.access_token);
  } catch (e) {
    console.error("[github/callback] fallo al consultar GET /user:", e);
    return NextResponse.redirect(new URL(`${errorBase}?error=token`, req.url));
  }

  // Lista blanca: solo los socios permitidos entran.
  if (!hasAllowedLogins(env)) {
    console.error("[github/callback] GITHUB_ALLOWED_LOGINS está vacío; bloqueando acceso.");
    return NextResponse.redirect(new URL(`${errorBase}?error=config_allowed`, req.url));
  }
  if (!isAllowed(env, ghUser.login)) {
    console.warn("[github/callback] usuario no autorizado:", ghUser.login);
    return NextResponse.redirect(new URL(`${errorBase}?error=denied`, req.url));
  }

  const user = await findOrCreateUser(env, ghUser, parsed.uid || undefined);
  await saveGithubAccount(env, user.id, tok, ghUser);

  const sessionTok = await signSession(
    { uid: user.id, nombre: user.nombre, email: user.email },
    env.SESSION_SECRET,
  );

  const target = isReconnect ? "/admin/profile?connected=1" : "/admin";
  const res = NextResponse.redirect(new URL(target, req.url));
  res.headers.set("Set-Cookie", sessionCookieString(sessionTok, isSecure));
  return res;
}
