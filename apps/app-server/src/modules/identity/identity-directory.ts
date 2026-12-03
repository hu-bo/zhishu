import { and, asc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { documents, identityProfiles } from "../../../database/schema/index.js";
import { documentActionSql, hasDocumentPermission } from "../authorization/permissions.js";
import { DomainError } from "../../shared/domain-error.js";
import { readKnowledgeTree } from "../../shared/knowledge-transaction.js";
import type { AuthenticatedIdentity, Principal } from "./identity.types.js";

/** Resolve verified Casdoor identities to stable local user IDs; unchanged profiles need no write. */
export async function rememberIdentities(
  db: Database,
  identities: readonly AuthenticatedIdentity[],
): Promise<Principal[]> {
  if (!identities.length) return [];
  const ids = [...new Set(identities.map((identity) => identity.identityId))];
  let profiles = await db
    .select()
    .from(identityProfiles)
    .where(inArray(identityProfiles.identityId, ids));
  const known = new Map(profiles.map((profile) => [profile.identityId, profile]));
  const changed = identities.filter((identity) => {
    const profile = known.get(identity.identityId);
    return (
      !profile ||
      profile.displayName !== identity.displayName ||
      profile.email !== identity.email ||
      profile.active !== identity.active
    );
  });
  if (changed.length) {
    profiles = await db.transaction(async (tx) => {
      await readKnowledgeTree(tx);
      await tx
        .insert(identityProfiles)
        .values(
          changed.map((identity) => ({
            identityId: identity.identityId,
            displayName: identity.displayName,
            email: identity.email,
            active: identity.active,
          })),
        )
        .onConflictDoUpdate({
          target: identityProfiles.identityId,
          set: {
            displayName: sql`excluded.display_name`,
            email: sql`excluded.email`,
            active: sql`excluded.active`,
            updatedAt: new Date(),
          },
        });
      return tx.select().from(identityProfiles).where(inArray(identityProfiles.identityId, ids));
    });
  }
  const localUsers = new Map(profiles.map((profile) => [profile.identityId, profile.id]));
  return identities.map((identity) => {
    const userId = localUsers.get(identity.identityId);
    if (!userId) throw new DomainError("UNAUTHENTICATED", "Authentication is required");
    return { ...identity, userId };
  });
}

export async function searchIdentities(
  db: Database,
  principal: Principal,
  query: string,
  documentId?: string,
) {
  if (documentId && !(await hasDocumentPermission(db, principal, documentId, "read")))
    throw new DomainError("NOT_FOUND", "文档不存在");
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  return db
    .select({
      userId: identityProfiles.id,
      displayName: identityProfiles.displayName,
      email: identityProfiles.email,
    })
    .from(identityProfiles)
    .where(
      and(
        eq(identityProfiles.active, true),
        or(ilike(identityProfiles.displayName, pattern), ilike(identityProfiles.email, pattern)),
        documentId
          ? sql`exists (select 1 from ${documents} where ${documents.id} = ${documentId} and ${documents.status} = 'active' and ${documentActionSql({ userId: identityProfiles.id }, "read")})`
          : undefined,
      ),
    )
    .orderBy(asc(identityProfiles.displayName), asc(identityProfiles.identityId))
    .limit(20);
}
