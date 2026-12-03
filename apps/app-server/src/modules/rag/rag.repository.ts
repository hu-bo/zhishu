import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import type { DocumentContent, DocumentSnapshot } from "@zhishu/document-contracts";
import type { Database } from "../../../database/index.js";
import { documentGenerations, documentIndexes, documents } from "../../../database/schema/index.js";

export interface IndexJob {
  documentId: string;
  workspaceId: string | null;
  documentTitle: string | null;
  leaseToken: string;
  generationId: string | null;
  durableSeq: string | null;
  metadataRevision: number | null;
  schemaVersion: number;
  extensions: DocumentSnapshot["extensions"];
  content: DocumentContent;
}
export interface PublishedIndex {
  documentId: string;
  activeIndexVersion: string | null;
  generationId: string | null;
  durableSeq: string | null;
  metadataRevision: number | null;
  configFingerprint: string | null;
  snapshotId: string | null;
  lastErrorCode: string | null;
}

/** PostgreSQL has no drizzle operator for `IS DISTINCT FROM` (null-safe inequality). */
const distinctFrom = (a: SQLWrapper, b: SQLWrapper) => sql`${a} is distinct from ${b}`;
const durableSeqAsText = distinctFrom(
  documentIndexes.durableSeq,
  sql`${documentGenerations.durableSeq}::text`,
);

export class RagRepository {
  constructor(private readonly db: Database) {}

  /**
   * Discover one dirty durable projection and take the lease. Edits are debounced: the content
   * branch only becomes claimable once the latest projection has stayed quiet for the window,
   * with the updated_at cap rescuing continuously edited documents. Deletions skip the window;
   * vector removal costs nothing and must be prompt.
   */
  async claim(
    fingerprint: string,
    leaseMs: number,
    quietMs: number,
    maxWaitMs: number,
  ): Promise<IndexJob | undefined> {
    // Register active documents without competing with the document outbox consumer.
    // Drizzle `insert().select()` requires the selected fields to match every table column in
    // order, so a partial column cannot use insert-select here. Register in two steps instead:
    // read unindexed active documents, then insert them and let the primary key conflict fall
    // back to `do nothing` for concurrency. Newly created documents are picked up next poll.
    const unindexed = await this.db
      .select({ documentId: documents.id })
      .from(documents)
      .where(
        and(
          eq(documents.status, "active"),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(documentIndexes)
              .where(eq(documentIndexes.documentId, documents.id)),
          ),
        ),
      )
      .limit(100);
    if (unindexed.length) {
      await this.db.insert(documentIndexes).values(unindexed).onConflictDoNothing();
    }

    const leaseToken = randomUUID();
    const now = new Date();
    // Select-then-update is safe: the row lock held by FOR UPDATE keeps the lease exclusive
    // until commit, and only the lease holder mutates the row afterwards.
    const candidate = await this.db.transaction((tx) =>
      this.takeLease(tx, fingerprint, leaseToken, leaseMs, quietMs, maxWaitMs, now),
    );
    if (!candidate) return;

    // Mirror the published projection onto the job: fields of removed or non-active documents
    // disappear exactly like the previous `case when d.status='active'` projections did.
    const active = candidate.docStatus === "active";
    // The claimable condition guarantees the active generation and its snapshot exist while the
    // document is active; removed-document jobs never consume these fields in the service.
    return {
      documentId: candidate.documentId,
      workspaceId: active ? candidate.workspaceId : null,
      documentTitle: active ? candidate.docTitle : null,
      leaseToken,
      generationId: candidate.generationId,
      durableSeq:
        candidate.generationDurableSeq === null ? null : String(candidate.generationDurableSeq),
      metadataRevision: candidate.docMetadataRevision,
      schemaVersion: candidate.schemaVersion as number,
      extensions: candidate.extensions ?? [],
      content: candidate.content as DocumentContent,
    };
  }

  private async takeLease(
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    fingerprint: string,
    leaseToken: string,
    leaseMs: number,
    quietMs: number,
    maxWaitMs: number,
    now: Date,
  ) {
    const [candidate] = await tx
      .select({
        documentId: documentIndexes.documentId,
        docStatus: documents.status,
        workspaceId: documents.workspaceId,
        docTitle: documents.title,
        docMetadataRevision: documents.metadataRevision,
        generationId: documentGenerations.id,
        generationDurableSeq: documentGenerations.durableSeq,
        schemaVersion: documentGenerations.schemaVersion,
        extensions: documentGenerations.extensions,
        content: documentGenerations.content,
      })
      .from(documentIndexes)
      .leftJoin(documents, and(eq(documents.id, documentIndexes.documentId)))
      .leftJoin(
        documentGenerations,
        and(
          eq(documentGenerations.documentId, documents.id),
          eq(documentGenerations.status, "active"),
        ),
      )
      .where(
        and(
          or(isNull(documentIndexes.leaseUntil), lt(documentIndexes.leaseUntil, now)),
          or(
            lte(documentIndexes.availableAt, now),
            and(
              eq(documentIndexes.lastErrorCode, "DOCUMENT_REMOVED"),
              eq(documents.status, "active"),
            ),
          ),
          or(
            isNull(documents.id),
            ne(documents.status, "active"),
            and(
              sql`${documentGenerations.id} is not null`,
              or(
                isNull(documentIndexes.activeIndexVersion),
                distinctFrom(documentIndexes.generationId, documentGenerations.id),
                durableSeqAsText,
                distinctFrom(documentIndexes.metadataRevision, documents.metadataRevision),
                distinctFrom(documentIndexes.configFingerprint, sql`${fingerprint}`),
              ),
              or(
                lt(documentGenerations.projectedAt, new Date(now.getTime() - quietMs)),
                lt(documentIndexes.updatedAt, new Date(now.getTime() - maxWaitMs)),
              ),
            ),
          ),
        ),
      )
      .orderBy(asc(documentIndexes.availableAt), asc(documentIndexes.updatedAt))
      .limit(1)
      .for("update", { of: documentIndexes, skipLocked: true });
    if (!candidate) return;

    await tx
      .update(documentIndexes)
      .set({ leaseToken, leaseUntil: new Date(now.getTime() + leaseMs), updatedAt: now })
      .where(and(eq(documentIndexes.documentId, candidate.documentId)));
    return candidate;
  }

  async publish(job: IndexJob, fingerprint: string, summary: { snapshotId: string }) {
    // Without a live lease snapshot the publish condition can never match (SQL NULL comparisons).
    if (
      job.workspaceId === null ||
      job.generationId === null ||
      job.durableSeq === null ||
      job.metadataRevision === null
    )
      return false;
    const now = new Date();
    const [row] = await this.db
      .update(documentIndexes)
      .set({
        activeIndexVersion: job.leaseToken,
        generationId: job.generationId,
        durableSeq: job.durableSeq,
        metadataRevision: job.metadataRevision,
        configFingerprint: fingerprint,
        snapshotId: summary.snapshotId,
        leaseToken: null,
        leaseUntil: null,
        attempts: 0,
        lastErrorCode: null,
        availableAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(documentIndexes.documentId, job.documentId),
          eq(documentIndexes.leaseToken, job.leaseToken),
          gt(documentIndexes.leaseUntil, now),
          // Publish only while the lease snapshot is still the active durable projection of an
          // owned document; late publishes of moved or re-modeled content are rejected.
          exists(
            this.db
              .select({ one: sql`1` })
              .from(documents)
              .innerJoin(
                documentGenerations,
                and(
                  eq(documentGenerations.documentId, documents.id),
                  eq(documentGenerations.status, "active"),
                ),
              )
              .where(
                and(
                  eq(documents.id, job.documentId),
                  eq(documents.status, "active"),
                  eq(documents.workspaceId, job.workspaceId),
                  eq(documentGenerations.id, job.generationId),
                  eq(sql`${documentGenerations.durableSeq}::text`, job.durableSeq),
                  eq(documents.metadataRevision, job.metadataRevision),
                ),
              ),
          ),
        ),
      )
      .returning({ documentId: documentIndexes.documentId });
    return Boolean(row);
  }

  async release(job: IndexJob, error: string | null, removed = false) {
    const now = new Date();
    const pk = and(eq(documentIndexes.documentId, job.documentId));
    // Read attempts first: the retry delay is exponential on the persisted attempt count.
    const [current] = await this.db
      .select({ attempts: documentIndexes.attempts })
      .from(documentIndexes)
      .where(and(pk, eq(documentIndexes.leaseToken, job.leaseToken)))
      .limit(1);
    if (!current) return;
    const delayMs = removed
      ? 60_000
      : error === null
        ? 0
        : Math.min(300_000, 1_000 * 2 ** Math.min(current.attempts, 8));
    await this.db
      .update(documentIndexes)
      .set({
        leaseToken: null,
        leaseUntil: null,
        attempts: error === null ? 0 : Math.min(current.attempts + 1, 10),
        lastErrorCode: error,
        availableAt: new Date(now.getTime() + delayMs),
        updatedAt: now,
        ...(removed ? { activeIndexVersion: null } : {}),
      })
      .where(and(pk, eq(documentIndexes.leaseToken, job.leaseToken)));
  }

  async protectedVersions(documentId: string) {
    const [row] = await this.db
      .select({
        activeIndexVersion: documentIndexes.activeIndexVersion,
        leaseToken: documentIndexes.leaseToken,
      })
      .from(documentIndexes)
      .where(and(eq(documentIndexes.documentId, documentId)))
      .limit(1);
    if (!row) return [];
    return [
      ...new Set([row.activeIndexVersion, row.leaseToken].filter((v): v is string => v !== null)),
    ];
  }

  async indexes(ids: readonly string[]): Promise<PublishedIndex[]> {
    if (!ids.length) return [];
    return this.db
      .select({
        documentId: documentIndexes.documentId,
        activeIndexVersion: documentIndexes.activeIndexVersion,
        generationId: documentIndexes.generationId,
        durableSeq: documentIndexes.durableSeq,
        metadataRevision: documentIndexes.metadataRevision,
        configFingerprint: documentIndexes.configFingerprint,
        snapshotId: documentIndexes.snapshotId,
        lastErrorCode: documentIndexes.lastErrorCode,
      })
      .from(documentIndexes)
      .where(and(inArray(documentIndexes.documentId, [...ids])));
  }
}
