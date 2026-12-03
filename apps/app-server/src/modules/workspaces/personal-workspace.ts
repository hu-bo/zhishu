import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { workspaces } from "../../../database/schema/index.js";
import { lockKnowledgeTree } from "../../shared/knowledge-transaction.js";
import { ensureRootCatalog } from "../catalogs/index.js";
import type { Principal } from "../identity/identity.types.js";

type WorkspaceOwner = Pick<Principal, "userId">;
type WorkspaceTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

async function findPersonalWorkspace(db: Pick<Database, "select">, owner: WorkspaceOwner) {
  const [row] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(and(eq(workspaces.kind, "personal"), eq(workspaces.createdBy, owner.userId)))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
    .limit(1);
  return row?.id;
}

export async function ensurePersonalWorkspace(
  tx: WorkspaceTransaction,
  owner: WorkspaceOwner,
): Promise<string> {
  const existing = await findPersonalWorkspace(tx, owner);
  if (existing) return existing;

  await lockKnowledgeTree(tx, owner.userId);
  const provisioned = await findPersonalWorkspace(tx, owner);
  if (provisioned) return provisioned;

  const id = `ws_${randomUUID()}`;
  await tx.insert(workspaces).values({
    id,
    name: "个人空间",
    kind: "personal",
    ownerUserId: owner.userId,
    createdBy: owner.userId,
  });
  await ensureRootCatalog(tx, id, owner.userId);
  return id;
}
