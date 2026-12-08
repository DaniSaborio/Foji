"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { requireSession } from "@/lib/auth";
import { newId } from "@/lib/ids";
import {
  createRepo,
  ensureWebhook,
  getRepo,
  GithubApiError,
  listUserRepos,
  resolveGithubToken,
} from "@/lib/github-oauth";
import { getProjectDetail, refreshProjectProgress } from "@/server/services/project.service";
import { getDb } from "@/db";
import { insertProgressEvent, updateProjectGithubLink, updateProjectRepo } from "@/server/models/project.model";

// Resuelve la URL pública de la app para registrar webhooks en GitHub.
// Usa APP_URL si está configurada; si no, deriva el origen del request actual
// siempre que no sea localhost (GitHub no puede entregar webhooks a localhost).
async function resolvePublicOrigin(env: CloudflareEnv): Promise<string | null> {
  if (env.APP_URL) return env.APP_URL;
  try {
    const h = await headers();
    const host = h.get("x-forwarded-host") || h.get("host");
    if (!host) return null;
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(host)) return null;
    const proto = h.get("x-forwarded-proto") || "https";
    return `${proto}://${host}`;
  } catch {
    return null;
  }
}

async function maybeRegisterWebhook(
  env: CloudflareEnv,
  token: string,
  repoFullName: string,
): Promise<void> {
  if (!env.GITHUB_WEBHOOK_SECRET) return;
  const origin = await resolvePublicOrigin(env);
  if (!origin) return;
  try {
    await ensureWebhook(token, repoFullName, {
      url: new URL("/api/webhooks/github", origin).toString(),
      secret: env.GITHUB_WEBHOOK_SECRET,
    });
  } catch (e) {
    console.error("[github webhook] no se pudo registrar webhook:", e);
  }
}

function friendlyGithubError(e: unknown, fallback: string): string {
  if (e instanceof GithubApiError) {
    if (e.status === 401 || e.status === 403) {
      return "Token de GitHub sin permisos o vencido. Reconecta GitHub en Perfil.";
    }
    if (e.status === 404) {
      return "Repositorio no encontrado o sin permisos de acceso.";
    }
    if (e.status === 422 && e.body.toLowerCase().includes("already exists")) {
      return "Ya existe un repositorio con ese nombre en GitHub. Puedes vincularlo como existente.";
    }
  }
  return fallback;
}

// slug para nombre de repo: minúsculas, alfanumérico + guiones.
function slugRepo(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
  return s || `proyecto-${Date.now()}`;
}

// Acepta "owner/repo", una URL completa de GitHub, o con ".git", y normaliza a
// "owner/repo". Devuelve null si no puede extraer un par válido.
function normalizeRepo(input: string): string | null {
  let s = input.trim();
  if (!s) return null;
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, "");
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "");
  const m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

// Lista los repositorios accesibles por el socio (para el selector rápido).
export async function listMyGithubReposAction(
  projectId: string,
): Promise<{ ok: boolean; repos?: Array<{ fullName: string; isPrivate: boolean }>; error?: string }> {
  const session = await requireSession();
  const { env } = getCloudflareContext();
  const project = await getProjectDetail(projectId);

  const token = await resolveGithubToken(env, [session.uid, project?.createdBy]);
  if (!token) {
    return { ok: false, error: "Conecta tu cuenta de GitHub en Perfil." };
  }

  try {
    const repos = await listUserRepos(token);
    return {
      ok: true,
      repos: repos.map((r) => ({ fullName: r.full_name, isPrivate: Boolean(r.private) })),
    };
  } catch (e) {
    console.error("[listMyGithubReposAction]", e);
    return {
      ok: false,
      error: friendlyGithubError(e, "No se pudieron listar los repositorios de GitHub."),
    };
  }
}

// Vincula un repo YA existente a la idea, usando el user token OAuth del creador
// o del socio autenticado actual. No requiere Installation ID de GitHub App.
export async function linkExistingRepoAction(
  projectId: string,
  repoInput: string,
): Promise<{ ok: boolean; error?: string; repo?: string; url?: string }> {
  const session = await requireSession();
  const { env } = getCloudflareContext();
  const db = getDb();

  const repo = normalizeRepo(repoInput);
  if (!repo)
    return { ok: false, error: "Formato inválido. Usa owner/repo o la URL." };

  const project = await getProjectDetail(projectId);
  if (!project) return { ok: false, error: "Proyecto no encontrado" };

  // Probar primero el socio actual (quien está vinculando) y si no, el creador.
  const token = await resolveGithubToken(env, [session.uid, project.createdBy]);
  if (!token)
    return {
      ok: false,
      error: "Conecta tu cuenta de GitHub en Perfil para vincular repositorios.",
    };

  let info;
  try {
    info = await getRepo(token, repo);
  } catch (e) {
    console.error("[linkExistingRepoAction]", e);
    return {
      ok: false,
      error: friendlyGithubError(
        e,
        "No se pudo acceder al repo (¿existe y tienes acceso en GitHub?)",
      ),
    };
  }

  await updateProjectGithubLink(db, projectId, {
    repoGithub: info.full_name,
    installationId: null,
    milestoneId: null,
    milestoneTitle: null,
  });

  await maybeRegisterWebhook(env, token, info.full_name);

  await insertProgressEvent(db, {
    id: newId(),
    projectId,
    type: "repo",
    description: `Repositorio vinculado: ${info.full_name}.`,
  });

  await refreshProjectProgress(projectId, session.uid);
  revalidatePath(`/admin/proyectos/${projectId}`);
  revalidatePath("/admin/kanban");
  return { ok: true, repo: info.full_name, url: info.html_url };
}

// Crea el repo en la cuenta del creador (o del socio actual si el creador no tiene GitHub).
export async function createRepoForIdeaAction(
  projectId: string,
): Promise<{ ok: boolean; error?: string; repo?: string; url?: string }> {
  const session = await requireSession();
  const { env } = getCloudflareContext();
  const db = getDb();

  const project = await getProjectDetail(projectId);
  if (!project) return { ok: false, error: "Proyecto no encontrado" };
  if (project.repoGithub) return { ok: false, error: "Ya tiene repositorio" };

  const token = await resolveGithubToken(env, [project.createdBy, session.uid]);
  if (!token)
    return {
      ok: false,
      error: "Conecta tu cuenta de GitHub en Perfil antes de crear un repositorio.",
    };

  try {
    const repo = await createRepo(token, {
      name: slugRepo(project.name),
      description: project.description ?? `Proyecto FORGE/SH (Fōji): ${project.name}`,
      private: true,
    });

    await updateProjectRepo(db, projectId, repo.full_name);
    await maybeRegisterWebhook(env, token, repo.full_name);

    await insertProgressEvent(db, {
      id: newId(),
      projectId,
      type: "repo",
      description: `Repositorio creado: ${repo.full_name}.`,
    });

    revalidatePath(`/admin/proyectos/${projectId}`);
    revalidatePath("/admin/kanban");
    return { ok: true, repo: repo.full_name, url: repo.html_url };
  } catch (e) {
    console.error("[createRepoForIdeaAction]", e);
    return {
      ok: false,
      error: friendlyGithubError(e, "Fallo al crear el repo en GitHub"),
    };
  }
}
