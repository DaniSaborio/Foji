import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db";
import { newId } from "@/lib/ids";
import { createIssue, resolveGithubToken, updateIssueState } from "@/lib/github-oauth";
import { getProjectDetail } from "@/server/models/project.model";
import {
  deleteBugById,
  getBugById,
  insertBug,
  listBugs,
  listProjectOptions,
  updateBugFields,
  type ProjectOption,
} from "@/server/models/bug.model";
import { PRIORITY_OPTIONS, STATUS_OPTIONS, type Bug, type Priority, type Status } from "@/entities/bug/model/types";

export interface BugsPageData {
  bugs: Bug[];
  projects: ProjectOption[];
}

export async function getBugsPageData(): Promise<BugsPageData> {
  const db = getDb();
  const [bugList, projects] = await Promise.all([listBugs(db), listProjectOptions(db)]);
  return { bugs: bugList, projects };
}

export async function createBug(
  createdBy: string,
  data: { title: string; description: string | null; priority: string; projectId: string | null },
): Promise<void> {
  const title = data.title.trim();
  if (!title) return;
  const db = getDb();
  const priority = isPriority(data.priority) ? data.priority : "media";
  const description = data.description?.trim() || null;

  let githubIssueNumber: number | null = null;
  let githubIssueUrl: string | null = null;

  if (data.projectId) {
    const project = await getProjectDetail(db, data.projectId);
    if (project?.repoGithub) {
      const { env } = getCloudflareContext();
      const token = await resolveGithubToken(env, [createdBy, project.createdBy]);
      if (token) {
        const bodyParts = [
          `**Prioridad:** ${priority}`,
          description ?? "",
        ].filter(Boolean);
        try {
          const issue = await createIssue(token, project.repoGithub, {
            title: `[Bug] ${title}`,
            body: bodyParts.join("\n\n"),
            labels: ["bug"],
          });
          githubIssueNumber = issue.number;
          githubIssueUrl = issue.html_url;
        } catch {
          // Si la etiqueta "bug" no existe o falla permisos de labels, reintenta sin labels.
          try {
            const issue = await createIssue(token, project.repoGithub, {
              title: `[Bug] ${title}`,
              body: bodyParts.join("\n\n"),
            });
            githubIssueNumber = issue.number;
            githubIssueUrl = issue.html_url;
          } catch (e) {
            console.error("[createBug] no se pudo crear issue en GitHub", e);
          }
        }
      }
    }
  }

  await insertBug(db, {
    id: newId(),
    title,
    description,
    priority,
    projectId: data.projectId || null,
    createdBy,
    githubIssueNumber,
    githubIssueUrl,
  });
}

export async function updateBug(
  id: string,
  data: { status?: string; priority?: string },
  actorUserId?: string,
): Promise<void> {
  const set: Record<string, unknown> = {};
  if (data.priority && isPriority(data.priority)) set.prioridad = data.priority;
  if (data.status && isStatus(data.status)) {
    set.estado = data.status;
    set.resueltoEn = data.status === "resuelto" ? new Date().toISOString() : null;
  }
  if (Object.keys(set).length === 0) return;

  const db = getDb();
  const prev = await getBugById(db, id);
  await updateBugFields(db, id, set);

  if (
    prev &&
    prev.proyectoId &&
    prev.githubIssueNumber != null &&
    data.status &&
    isStatus(data.status)
  ) {
    const wasResolved = prev.estado === "resuelto";
    const isResolved = data.status === "resuelto";
    if (wasResolved !== isResolved) {
      const project = await getProjectDetail(db, prev.proyectoId);
      if (project?.repoGithub) {
        const { env } = getCloudflareContext();
        const token = await resolveGithubToken(env, [actorUserId, prev.creadoPor, project.createdBy]);
        if (token) {
          try {
            await updateIssueState(
              token,
              project.repoGithub,
              prev.githubIssueNumber,
              isResolved ? "closed" : "open",
            );
          } catch (e) {
            console.error("[updateBug] no se pudo sincronizar issue en GitHub", e);
          }
        }
      }
    }
  }
}

export async function deleteBug(id: string): Promise<void> {
  const db = getDb();
  await deleteBugById(db, id);
}

function isPriority(value: string): value is Priority {
  return (PRIORITY_OPTIONS as readonly string[]).includes(value);
}

function isStatus(value: string): value is Status {
  return (STATUS_OPTIONS as readonly string[]).includes(value);
}
