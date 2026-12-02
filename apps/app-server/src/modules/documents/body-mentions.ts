import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { collectDocumentMentions, type DocumentContent } from "@zhishu/document-contracts";
import type { Database } from "../../../database/index.js";
import {
  documentGenerations,
  documents,
  identityProfiles,
} from "../../../database/schema/index.js";
import { DomainError } from "../../shared/domain-error.js";
import { insertNotifications } from "../notifications/index.js";
import { documentActionSql } from "../authorization/permissions.js";

export async function recordBodyMentionNotifications(
  db: Pick<Database, "select" | "insert">,
  input: {
    tenantId: string;
    documentId: string;
    workspaceId: string;
    generationId: string;
    previousSeq: number;
    durableSeq: number;
    actorId: string;
    content: DocumentContent;
  },
) {
  const current = collectDocumentMentions(input.content);
  if (!current.length) return;
  // The generation still contains the previous durable body under the write lock.
  const previous = await db
    .select({ content: documentGenerations.content })
    .from(documentGenerations)
    .innerJoin(documents, eq(documents.id, documentGenerations.documentId))
    .where(
      and(
        eq(documents.tenantId, input.tenantId),
        eq(documentGenerations.documentId, input.documentId),
        eq(documentGenerations.id, input.generationId),
        eq(documentGenerations.durableSeq, input.previousSeq),
      ),
    )
    .limit(1);
  const priorContent = previous[0]?.content;
  if (!priorContent)
    throw new DomainError("CONFLICT", "正文保存基线暂不可用，请稍后重试；本机草稿已保留。");
  const known = new Set(
    collectDocumentMentions(priorContent).map((m) => JSON.stringify([m.blockId, m.identityId])),
  );
  const recipients = [
    ...new Set(
      current
        .filter(
          (m) =>
            !known.has(JSON.stringify([m.blockId, m.identityId])) && m.identityId !== input.actorId,
        )
        .map((m) => m.identityId),
    ),
  ];
  if (!recipients.length) return;
  if (recipients.length > 100)
    throw new DomainError("VALIDATION_ERROR", "单次修改最多新增 100 位被提及成员");
  const visible = await db
    .select({ identityId: identityProfiles.identityId })
    .from(identityProfiles)
    .where(
      and(
        eq(identityProfiles.tenantId, input.tenantId),
        inArray(identityProfiles.identityId, recipients),
        exists(
          db
            .select({ one: sql`1` })
            .from(documents)
            .where(
              and(
                eq(documents.id, input.documentId),
                documentActionSql(
                  {
                    tenantId: input.tenantId,
                    identityId: identityProfiles.identityId,
                  },
                  "read",
                ),
              ),
            ),
        ),
      ),
    );
  // Imported or retained mentions may reference absent or revoked members. Keep
  // the document intact; never notify them or grant access implicitly.
  await insertNotifications(
    db,
    visible.map((member) => ({
      tenantId: input.tenantId,
      recipientId: member.identityId,
      actorId: input.actorId,
      type: "mention",
      eventKey: `body-mention:${input.documentId}:${input.generationId}:${input.durableSeq}`,
      documentId: input.documentId,
      workspaceId: input.workspaceId,
      message: "有人在文档正文中提及了你",
    })),
  );
}
