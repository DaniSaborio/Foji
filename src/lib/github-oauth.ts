// GitHub App user-to-server OAuth: cada socio conecta su cuenta y obtenemos un
// user access token. Con ese token creamos el repo en SU cuenta, issues, webhook
// y leemos el progreso. Los tokens se guardan cifrados (AES-GCM) en D1.

import { eq, sql } from "drizzle-orm";
import { dbFromEnv } from "@/db";
import { githubCuentas, usuarios } from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { newId } from "@/lib/ids";

const GH_HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "Foji-ForgeSH",
  "X-GitHub-Api-Version": "2022-11-28",
};

export class GithubApiError extends Error {
  status: number;
  body: string;
  constructor(path: string, status: number, body: string) {
    super(`GitHub ${path} ${status}: ${body}`);
    this.name = "GithubApiError";
    this.status = status;
    this.body = body;
  }
}

export function getGithubClientId(env: CloudflareEnv): string {
  return (env.GITHUB_APP_CLIENT_ID || env.GITHUB_CLIENT_ID || "").trim();
}

export function getGithubClientSecret(env: CloudflareEnv): string {
  return (env.GITHUB_APP_CLIENT_SECRET || env.GITHUB_CLIENT_SECRET || "").trim();
}

export function isGithubOAuthConfigured(env: CloudflareEnv): boolean {
  return Boolean(getGithubClientId(env) && getGithubClientSecret(env));
}

export function getMissingAuthConfigError(env: CloudflareEnv): string | null {
  if (!getGithubClientId(env)) return "config_client_id";
  if (!getGithubClientSecret(env)) return "config_client_secret";
  if (!env.SESSION_SECRET) return "config_session";
  return null;
}

export interface GithubUser {
  login: string;
  id: number;
  avatar_url: string;
  name?: string | null;
  email?: string | null;
}

export function hasAllowedLogins(env: CloudflareEnv): boolean {
  return (env.GITHUB_ALLOWED_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean).length > 0;
}

// ¿Este login de GitHub está en la lista blanca de socios?
export function isAllowed(env: CloudflareEnv, login: string): boolean {
  const allowed = (env.GITHUB_ALLOWED_LOGINS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return allowed.length > 0 && allowed.includes(login.toLowerCase());
}

// Encuentra el usuario ligado a esta cuenta GitHub (o al socio actual si está
// reconectando desde Perfil, o por email existente), o lo crea si es nuevo.
export async function findOrCreateUser(
  env: CloudflareEnv,
  user: GithubUser,
  preferredUserId?: string,
): Promise<{ id: string; nombre: string; email: string }> {
  const db = dbFromEnv(env);

  // 1. Si el socio inició la conexión desde Perfil estando ya autenticado,
  // vinculamos a su usuario actual (a menos que esa cuenta de GitHub ya
  // pertenezca a otro usuario distinto).
  if (preferredUserId) {
    const current = await db
      .select({ id: usuarios.id, nombre: usuarios.nombre, email: usuarios.email })
      .from(usuarios)
      .where(eq(usuarios.id, preferredUserId))
      .get();
    if (current) return current;
  }

  // 2. Buscar por github_user_id en github_cuentas.
  const existing = await db
    .select({ usuarioId: githubCuentas.usuarioId })
    .from(githubCuentas)
    .where(eq(githubCuentas.githubUserId, user.id))
    .get();

  if (existing) {
    const u = await db
      .select({ id: usuarios.id, nombre: usuarios.nombre, email: usuarios.email })
      .from(usuarios)
      .where(eq(usuarios.id, existing.usuarioId))
      .get();
    if (u) return u;
  }

  // 3. Buscar por email (evita colisión UNIQUE si se desconectó GitHub antes
  // o si el socio fue creado mediante seed).
  const normalizedEmail = (
    user.email || `${user.login}@users.noreply.github.com`
  )
    .trim()
    .toLowerCase();

  const byEmail = await db
    .select({ id: usuarios.id, nombre: usuarios.nombre, email: usuarios.email })
    .from(usuarios)
    .where(sql`lower(${usuarios.email}) = ${normalizedEmail}`)
    .get();

  if (byEmail) return byEmail;

  const newUser = {
    id: newId(),
    nombre: user.name || user.login,
    email: normalizedEmail,
    passwordHash: "github", // login por GitHub, sin contraseña
  };
  await db.insert(usuarios).values(newUser);
  return { id: newUser.id, nombre: newUser.nombre, email: newUser.email };
}

export interface TokenResponse {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

// --- OAuth ---

export function authorizeUrl(
  env: CloudflareEnv,
  redirectUri: string,
  state: string,
): string {
  const p = new URLSearchParams({
    client_id: getGithubClientId(env),
    redirect_uri: redirectUri,
    state,
    // OAuth App: pide acceso a repos (crear repo/issues privados) + identidad.
    // GitHub App: ignora `scope` (usa los permisos definidos en la app).
    scope: "read:user user:email repo",
    allow_signup: "false",
  });
  return `https://github.com/login/oauth/authorize?${p.toString()}`;
}

export async function exchangeCode(
  env: CloudflareEnv,
  code: string,
  redirectUri: string,
): Promise<TokenResponse> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": GH_HEADERS["User-Agent"],
    },
    body: JSON.stringify({
      client_id: getGithubClientId(env),
      client_secret: getGithubClientSecret(env),
      code,
      redirect_uri: redirectUri,
    }),
  });
  return (await res.json()) as TokenResponse;
}

async function refreshToken(
  env: CloudflareEnv,
  refresh: string,
): Promise<TokenResponse> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": GH_HEADERS["User-Agent"],
    },
    body: JSON.stringify({
      client_id: getGithubClientId(env),
      client_secret: getGithubClientSecret(env),
      grant_type: "refresh_token",
      refresh_token: refresh,
    }),
  });
  return (await res.json()) as TokenResponse;
}

export async function fetchGithubUser(token: string): Promise<GithubUser> {
  const res = await fetch("https://api.github.com/user", {
    headers: { ...GH_HEADERS, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`GET /user ${res.status}`);
  return (await res.json()) as GithubUser;
}

// Guarda (upsert) la cuenta GitHub del socio con tokens cifrados.
export async function saveGithubAccount(
  env: CloudflareEnv,
  usuarioId: string,
  tok: TokenResponse,
  user: GithubUser,
): Promise<void> {
  const db = dbFromEnv(env);
  const nowMs = Date.now();
  const tokenExp = tok.expires_in
    ? new Date(nowMs + tok.expires_in * 1000).toISOString()
    : null;
  const refreshExp = tok.refresh_token_expires_in
    ? new Date(nowMs + tok.refresh_token_expires_in * 1000).toISOString()
    : null;

  const row = {
    usuarioId,
    githubLogin: user.login,
    githubUserId: user.id,
    avatarUrl: user.avatar_url,
    accessTokenEnc: await encryptSecret(tok.access_token, env.SESSION_SECRET),
    tokenExp,
    refreshTokenEnc: tok.refresh_token
      ? await encryptSecret(tok.refresh_token, env.SESSION_SECRET)
      : null,
    refreshExp,
    scope: tok.scope ?? null,
  };

  await db
    .insert(githubCuentas)
    .values(row)
    .onConflictDoUpdate({ target: githubCuentas.usuarioId, set: row });
}

// Devuelve un user access token válido para el socio, refrescándolo si venció.
// null si el socio no conectó GitHub (o el refresh falló).
export async function getUserToken(
  env: CloudflareEnv,
  usuarioId: string,
): Promise<string | null> {
  const db = dbFromEnv(env);
  const account = await db
    .select()
    .from(githubCuentas)
    .where(eq(githubCuentas.usuarioId, usuarioId))
    .get();
  if (!account) return null;

  const expired =
    account.tokenExp != null && new Date(account.tokenExp).getTime() < Date.now();
  if (!expired) {
    return decryptSecret(account.accessTokenEnc, env.SESSION_SECRET);
  }

  // Vencido: intentar refrescar.
  if (!account.refreshTokenEnc) return null;
  const refresh = await decryptSecret(account.refreshTokenEnc, env.SESSION_SECRET);
  if (!refresh) return null;
  const tok = await refreshToken(env, refresh);
  if (!tok.access_token) return null;
  await saveGithubAccount(env, usuarioId, tok, {
    login: account.githubLogin,
    id: account.githubUserId,
    avatar_url: account.avatarUrl ?? "",
  });
  return tok.access_token;
}

// Resuelve un token válido probando en orden los usuarioIds indicados (evita duplicados/nulos).
export async function resolveGithubToken(
  env: CloudflareEnv,
  preferredUserIds: Array<string | null | undefined>,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const uid of preferredUserIds) {
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    const token = await getUserToken(env, uid);
    if (token) return token;
  }
  return null;
}

// Fallback para webhooks sin installationId: devuelve un token válido de cualquier socio conectado.
export async function resolveAnyGithubToken(
  env: CloudflareEnv,
): Promise<string | null> {
  const db = dbFromEnv(env);
  const accounts = await db
    .select({ usuarioId: githubCuentas.usuarioId })
    .from(githubCuentas)
    .all();
  return resolveGithubToken(
    env,
    accounts.map((a) => a.usuarioId),
  );
}

// --- REST helpers con user token ---

async function ghFetch<T>(
  token: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      ...GH_HEADERS,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new GithubApiError(path, res.status, await res.text());
  }
  return (await res.json()) as T;
}

export interface Repo {
  full_name: string; // "owner/repo"
  html_url: string;
  owner: { login: string };
  name: string;
  private?: boolean;
}

export async function createRepo(
  token: string,
  opts: { name: string; description?: string; private?: boolean },
): Promise<Repo> {
  return ghFetch<Repo>(token, "/user/repos", {
    method: "POST",
    body: JSON.stringify({
      name: opts.name,
      description: opts.description ?? "",
      private: opts.private ?? true,
      auto_init: true,
    }),
  });
}

// Lista los repositorios accesibles por el socio, ordenados por actividad reciente.
export async function listUserRepos(token: string): Promise<Repo[]> {
  return ghFetch<Repo[]>(
    token,
    "/user/repos?sort=updated&per_page=50&affiliation=owner,collaborator,organization_member",
  );
}

// Verifica que el token tenga acceso al repo y devuelve sus datos.
// Lanza si no existe o el usuario no tiene permiso.
export async function getRepo(token: string, repo: string): Promise<Repo> {
  return ghFetch<Repo>(token, `/repos/${repo}`);
}

export async function createIssue(
  token: string,
  repo: string,
  opts: { title: string; body?: string; labels?: string[] },
): Promise<{ number: number; html_url: string }> {
  return ghFetch(token, `/repos/${repo}/issues`, {
    method: "POST",
    body: JSON.stringify({
      title: opts.title,
      body: opts.body ?? "",
      ...(opts.labels?.length ? { labels: opts.labels } : {}),
    }),
  });
}

export async function updateIssueState(
  token: string,
  repo: string,
  issueNumber: number,
  state: "open" | "closed",
): Promise<void> {
  await ghFetch(token, `/repos/${repo}/issues/${issueNumber}`, {
    method: "PATCH",
    body: JSON.stringify({ state }),
  });
}

export async function createWebhook(
  token: string,
  repo: string,
  opts: { url: string; secret: string },
): Promise<void> {
  await ghFetch(token, `/repos/${repo}/hooks`, {
    method: "POST",
    body: JSON.stringify({
      name: "web",
      active: true,
      events: ["issues", "push", "milestone"],
      config: {
        url: opts.url,
        content_type: "json",
        secret: opts.secret,
        insecure_ssl: "0",
      },
    }),
  });
}

// Crea el webhook si no existe todavía (ignora 422 "Hook already exists").
export async function ensureWebhook(
  token: string,
  repo: string,
  opts: { url: string; secret: string },
): Promise<void> {
  try {
    await createWebhook(token, repo, opts);
  } catch (e) {
    if (
      e instanceof GithubApiError &&
      e.status === 422 &&
      e.body.toLowerCase().includes("already exists")
    ) {
      return;
    }
    throw e;
  }
}

export interface GithubIssueLite {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
}

// Lista issues reales del repo (excluye PRs), paginando hasta maxPages. Usa el user token.
export async function listIssues(
  token: string,
  repo: string,
  opts?: { state?: "open" | "closed" | "all"; maxPages?: number },
): Promise<GithubIssueLite[]> {
  const state = opts?.state ?? "open";
  const maxPages = opts?.maxPages ?? 4;
  const out: GithubIssueLite[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const raw = await ghFetch<
      Array<{
        number: number;
        title: string;
        html_url: string;
        state: string;
        pull_request?: unknown;
      }>
    >(token, `/repos/${repo}/issues?state=${state}&per_page=100&page=${page}`);
    out.push(
      ...raw
        .filter((i) => !i.pull_request)
        .map((i) => ({
          number: i.number,
          title: i.title,
          html_url: i.html_url,
          state: i.state as "open" | "closed",
        })),
    );
    if (raw.length < 100) break;
  }
  return out;
}

export interface GithubLabel {
  name: string;
  color: string; // hex sin "#"
}

export interface GithubActor {
  login: string;
  avatar_url: string;
}

export interface GithubIssueDetail {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  body: string | null;
  user: GithubActor | null;
  assignees: GithubActor[];
  labels: GithubLabel[];
  comments: number;
  created_at: string;
  updated_at: string;
}

export interface GithubIssueComment {
  id: number;
  body: string | null;
  user: GithubActor | null;
  created_at: string;
}

// Detalle completo de un issue (para mostrarlo sin salir a GitHub). Usa el user token.
export async function getIssueDetail(
  token: string,
  repo: string,
  number: number,
): Promise<GithubIssueDetail> {
  return ghFetch<GithubIssueDetail>(token, `/repos/${repo}/issues/${number}`);
}

// Comentarios de un issue, en orden cronológico. Usa el user token.
export async function listIssueComments(
  token: string,
  repo: string,
  number: number,
): Promise<GithubIssueComment[]> {
  return ghFetch<GithubIssueComment[]>(
    token,
    `/repos/${repo}/issues/${number}/comments?per_page=100`,
  );
}

// Progreso = issues cerrados / totales (excluye PRs, paginado). Usa el user token.
export async function progressWithToken(
  token: string,
  repo: string,
): Promise<{ pct: number; closed: number; total: number }> {
  const real = await listIssues(token, repo, { state: "all", maxPages: 5 });
  const closed = real.filter((i) => i.state === "closed").length;
  const total = real.length;
  return { closed, total, pct: total === 0 ? 0 : Math.round((closed / total) * 100) };
}
