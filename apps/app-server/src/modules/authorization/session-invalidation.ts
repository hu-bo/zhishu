import { and, eq, type SQL } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { documents, documentGenerations } from "../../../database/schema/index.js";
import type { CollaborationSessionRevoker } from "../collaboration/session-revoker.js";

/** Invalidate live authorization after the mutation commits; durable events handle retries. */
export class SessionInvalidator {
  constructor(
    private readonly db: Database,
    private readonly revoker: CollaborationSessionRevoker,
  ) {}

  document(documentId: string) {
    return this.revoke(eq(documents.id, documentId));
  }

  inherited(workspaceId: string, userId: number) {
    return this.revoke(
      and(eq(documents.workspaceId, workspaceId), eq(documents.accessMode, "workspace-inherited"))!,
      userId,
    );
  }

  private async revoke(scope: SQL, userId?: number): Promise<void> {
    const sessions = await this.db
      .select({ documentId: documents.id, generationId: documentGenerations.id })
      .from(documents)
      .innerJoin(
        documentGenerations,
        and(
          eq(documentGenerations.documentId, documents.id),
          eq(documentGenerations.status, "active"),
        ),
      )
      .where(and(scope));
    for (const session of sessions)
      this.revoker.revokeDocumentSessions(session.documentId, session.generationId, userId);
  }
}
