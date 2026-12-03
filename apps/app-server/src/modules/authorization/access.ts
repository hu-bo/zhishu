import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { rolePermissions } from "../../../database/schema/index.js";
import { roleActionSql, type PermissionAction } from "./policy.js";

export function subjectActiveSql(principal: { userId: number | SQLWrapper }) {
  return sql<boolean>`exists (select 1 from identity_profiles subject where subject.id=${principal.userId} and subject.active=true)`;
}

export function loadPolicyOverrides(db: Pick<Database, "select">, workspaceId: string) {
  return db
    .select({
      resourceType: rolePermissions.resourceType,
      role: rolePermissions.role,
      actions: rolePermissions.actions,
    })
    .from(rolePermissions)
    .where(and(eq(rolePermissions.workspaceId, workspaceId)));
}

export function spaceActionSql(
  principal: { userId: number | SQLWrapper },
  action: PermissionAction,
  w: Record<"id" | "kind" | "personalOwnerId" | "ownerUserId", SQLWrapper> = {
    id: sql`workspaces.id`,
    kind: sql`workspaces.kind`,
    personalOwnerId: sql`case when workspaces.kind = 'personal' then workspaces.created_by else null end`,
    ownerUserId: sql`workspaces.owner_user_id`,
  },
) {
  const role = sql`case when (${w.kind} = 'personal' and ${w.personalOwnerId} = ${principal.userId}) or (${w.kind} <> 'personal' and ${w.ownerUserId} = ${principal.userId}) then 'owner' else (select a.role from resource_acl a where a.workspace_id = ${w.id} and a.user_id = ${principal.userId} and ${w.kind} <> 'personal') end`;
  return sql<boolean>`(${subjectActiveSql(principal)} and ${roleActionSql(w.id, "space", role, action)})`;
}

type CatalogColumns = Record<"id" | "workspaceId", SQLWrapper>;
export function catalogActionSql(
  principal: { userId: number | SQLWrapper },
  action: PermissionAction,
  c: CatalogColumns = {
    id: sql`catalogs.id`,
    workspaceId: sql`catalogs.workspace_id`,
  },
) {
  const allowed = roleActionSql(c.workspaceId, "catalog", sql`granted.role`, action);
  return sql<boolean>`(${subjectActiveSql(principal)} and exists (select 1 from (
    with recursive parents as (
      select p.id, p.parent_id, p.access_mode, 0 as depth from catalogs p where p.id = ${c.id}
      union all select p.id, p.parent_id, p.access_mode, a.depth + 1 from catalogs p join parents a on a.parent_id = p.id
        where a.access_mode = 'inherit' and a.depth < 17
    )
    select a.role from resource_acl a join parents p on p.id = a.catalog_id where a.user_id = ${principal.userId}
    union select case when (w.kind = 'personal' and w.created_by = ${principal.userId}) or (w.kind <> 'personal' and w.owner_user_id = ${principal.userId}) then 'owner' else a.role end
      from workspaces w left join resource_acl a on a.workspace_id = w.id and a.user_id = ${principal.userId} and w.kind <> 'personal'
      where w.id = ${c.workspaceId} and not exists (select 1 from parents where access_mode = 'restricted')
  ) granted where ${allowed}))`;
}
