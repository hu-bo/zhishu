import { policyEnforcer, accessRoles } from "./policy.js";
import { loadPolicyOverrides } from "./access.js";
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { identityProfiles, resourceAcl, workspaces } from "../../../database/schema/index.js";
import { DomainError } from "../../shared/domain-error.js";
import type { Principal } from "../identity/identity.types.js";

type Executor = Pick<Database, "select">;

/** Single source for the workspace member ceiling; admin grants and invitation accepts share it. */
export const WORKSPACE_MEMBER_LIMIT = 499;

/** Enforce the member ceiling before granting a NEW membership; callers skip it for existing members. */
export async function assertWorkspaceMemberCapacity(
  db: Executor,
  workspaceId: string,
): Promise<void> {
  const [count] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(resourceAcl)
    .where(and(eq(resourceAcl.workspaceId, workspaceId)));
  if ((count?.value ?? 0) >= WORKSPACE_MEMBER_LIMIT)
    throw new DomainError("RESOURCE_LIMIT", "空间成员数量已达上限");
}

export function workspaceRole(
  workspace: Pick<typeof workspaces.$inferSelect, "kind" | "createdBy" | "ownerUserId">,
  userId: number,
  memberRole?: "admin" | "editor" | "viewer" | null,
): "owner" | "admin" | "editor" | "viewer" {
  if (workspace.kind === "personal") return workspace.createdBy === userId ? "owner" : "viewer";
  return workspace.ownerUserId === userId ? "owner" : (memberRole ?? "viewer");
}

// Only an actual member or owner participates in workspace inheritance.
export async function workspaceAccess(
  db: Executor,
  principal: Pick<Principal, "userId">,
  workspaceId: string,
) {
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, workspaceId)))
    .limit(1);
  if (!workspace) throw new DomainError("NOT_FOUND", "空间不存在或无权访问");
  const [profile] = await db
    .select({ active: identityProfiles.active })
    .from(identityProfiles)
    .where(and(eq(identityProfiles.id, principal.userId)))
    .limit(1);
  const active = profile?.active === true;
  const [member] = await db
    .select({ role: resourceAcl.role })
    .from(resourceAcl)
    .where(and(eq(resourceAcl.workspaceId, workspaceId), eq(resourceAcl.userId, principal.userId)))
    .limit(1);
  const role = workspaceRole(
    workspace,
    principal.userId,
    accessRoles.find((role) => role === member?.role),
  );
  const isMember =
    active &&
    (workspace.kind === "personal"
      ? workspace.createdBy === principal.userId
      : workspace.ownerUserId === principal.userId || member !== undefined);
  const engine = await policyEnforcer(await loadPolicyOverrides(db, workspaceId));
  return {
    workspace,
    role,
    isMember,
    canManage: isMember && (await engine.enforce([role], "space", "manage")),
    canOrganize: isMember && (await engine.enforce([role], "space", "write")),
    canRead: isMember && (await engine.enforce([role], "space", "read")),
  };
}

export async function requireWorkspaceOrganizer(
  db: Executor,
  principal: Pick<Principal, "userId">,
  workspaceId: string,
) {
  const access = await workspaceAccess(db, principal, workspaceId);
  if (!access.canOrganize) throw new DomainError("NOT_FOUND", "空间不可编辑，请联系空间管理员");
  return access;
}
