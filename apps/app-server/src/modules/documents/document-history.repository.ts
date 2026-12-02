import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, isNotNull, lte, or, sql } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import {
  documents,
  documentGenerations,
  documentVersions,
  collaborationUpdates,
} from "../../../database/schema/index.js";
const yjsReplayPageSize = 16;

export type VersionCheckpointInput = {
  versionId: string;
  durableSeq: number;
  stateBytes: Uint8Array;
};

export type YjsCompactionTarget = {
  documentId: string;
  generationId: string;
  durableSeq: number;
  checkpointSeq: number | null;
};

export type PersistedUpdate = {
  updateHash: string;
  updateBytes: Uint8Array;
  durableSeq: number;
};

/** Owns checkpoint selection, contiguous replay and safe history compaction. */
export class DocumentHistoryRepository {
  constructor(private readonly db: Database) {}
  async replayYjsState(
    input: {
      documentId: string;
      generationId: string;
      targetSeq: number;
      versionId?: string;
    },
    applyUpdate: (updateBytes: Uint8Array, durableSeq: number) => void,
    onAppliedSeq?: (durableSeq: number) => void,
  ): Promise<{ checkpointSeq: number }> {
    let checkpointSeq = 0;
    let checkpointBytes: Buffer | undefined;
    if (input.versionId) {
      const [snapshot] = await this.db
        .select({
          stateBytes: documentVersions.checkpointStateBytes,
          stateHash: documentVersions.checkpointStateHash,
        })
        .from(documentVersions)
        .where(
          and(
            eq(documentVersions.id, input.versionId),
            eq(documentVersions.documentId, input.documentId),
            eq(documentVersions.generationId, input.generationId),
            eq(documentVersions.durableSeq, input.targetSeq),
          ),
        )
        .limit(1);
      if (snapshot?.stateBytes) {
        if (createHash("sha256").update(snapshot.stateBytes).digest("hex") !== snapshot.stateHash) {
          throw new Error("Version checkpoint checksum does not match");
        }
        checkpointSeq = input.targetSeq;
        checkpointBytes = snapshot.stateBytes;
      }
    }
    if (!checkpointBytes) {
      const [checkpoint] = await this.db
        .select({
          durableSeq: documentGenerations.checkpointSeq,
          stateBytes: documentGenerations.checkpointStateBytes,
          stateHash: documentGenerations.checkpointStateHash,
        })
        .from(documentGenerations)
        .where(
          and(
            eq(documentGenerations.documentId, input.documentId),
            eq(documentGenerations.id, input.generationId),
            lte(documentGenerations.checkpointSeq, input.targetSeq),
          ),
        )
        .limit(1);
      if (checkpoint?.stateBytes && checkpoint.durableSeq !== null) {
        if (
          createHash("sha256").update(checkpoint.stateBytes).digest("hex") !== checkpoint.stateHash
        ) {
          throw new Error("Generation checkpoint checksum does not match");
        }
        checkpointSeq = checkpoint.durableSeq;
        checkpointBytes = checkpoint.stateBytes;
      }
    }

    if (checkpointSeq > input.targetSeq) throw new Error("Yjs checkpoint is newer than the target");
    if (checkpointBytes) applyUpdate(new Uint8Array(checkpointBytes), checkpointSeq);
    onAppliedSeq?.(checkpointSeq);

    let nextSeq = checkpointSeq + 1;
    while (nextSeq <= input.targetSeq) {
      const rows = await this.db
        .select({
          durableSeq: collaborationUpdates.durableSeq,
          updateBytes: collaborationUpdates.updateBytes,
        })
        .from(collaborationUpdates)
        .where(
          and(
            eq(collaborationUpdates.documentId, input.documentId),
            eq(collaborationUpdates.generationId, input.generationId),
            gte(collaborationUpdates.durableSeq, nextSeq),
            lte(collaborationUpdates.durableSeq, input.targetSeq),
          ),
        )
        .orderBy(asc(collaborationUpdates.durableSeq))
        .limit(yjsReplayPageSize);
      if (rows.length === 0)
        throw new Error(`Yjs update history is incomplete at sequence ${nextSeq}`);
      for (const row of rows) {
        if (row.durableSeq !== nextSeq || !row.updateBytes) {
          throw new Error(`Yjs update history is incomplete at sequence ${nextSeq}`);
        }
        const updateBytes = new Uint8Array(row.updateBytes);
        applyUpdate(updateBytes, row.durableSeq);
        onAppliedSeq?.(row.durableSeq);
        nextSeq += 1;
      }
    }
    if (nextSeq - 1 !== input.targetSeq) {
      throw new Error("Yjs update history does not reach the requested sequence");
    }
    return { checkpointSeq };
  }

  async listYjsCompactionTargets(): Promise<YjsCompactionTarget[]> {
    const rows = await this.db
      .select({
        documentId: documentGenerations.documentId,
        generationId: documentGenerations.id,
        durableSeq: documentGenerations.durableSeq,
        checkpointSeq: documentGenerations.checkpointSeq,
      })
      .from(documentGenerations)
      .orderBy(asc(documentGenerations.documentId), asc(documentGenerations.createdAt));
    return rows;
  }

  async listVersionsNeedingCheckpoint(
    generationId: string,
    throughSeq: number,
  ): Promise<Array<{ versionId: string; durableSeq: number }>> {
    return this.db
      .select({ versionId: documentVersions.id, durableSeq: documentVersions.durableSeq })
      .from(documentVersions)
      .where(
        and(
          eq(documentVersions.generationId, generationId),
          lte(documentVersions.durableSeq, throughSeq),
          isNull(documentVersions.checkpointStateBytes),
        ),
      )
      .orderBy(asc(documentVersions.durableSeq), asc(documentVersions.id));
  }

  async commitYjsCheckpoints(input: {
    documentId: string;
    generationId: string;
    durableSeq: number;
    stateBytes: Uint8Array;
    versionCheckpoints: readonly VersionCheckpointInput[];
  }): Promise<
    | { status: "not-found" | "conflict" | "stale" }
    | { status: "compacted"; prunedUpdates: number; prunedBytes: number; versionSnapshots: number }
  > {
    return this.db.transaction(async (tx) => {
      const [document] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(eq(documents.id, input.documentId))
        .for("update")
        .limit(1);
      if (!document) return { status: "not-found" };

      const [generation] = await tx
        .select({
          durableSeq: documentGenerations.durableSeq,
          checkpointSeq: documentGenerations.checkpointSeq,
        })
        .from(documentGenerations)
        .where(
          and(
            eq(documentGenerations.documentId, input.documentId),
            eq(documentGenerations.id, input.generationId),
          ),
        )
        .for("update")
        .limit(1);
      if (!generation) return { status: "not-found" };
      if (generation.durableSeq !== input.durableSeq) return { status: "conflict" };

      if (generation.checkpointSeq !== null && generation.checkpointSeq > input.durableSeq) {
        return { status: "conflict" };
      }

      const suppliedSnapshots = new Map(
        input.versionCheckpoints.map((checkpoint) => [checkpoint.versionId, checkpoint]),
      );
      const missingVersions = await tx
        .select({ versionId: documentVersions.id })
        .from(documentVersions)
        .where(
          and(
            eq(documentVersions.generationId, input.generationId),
            lte(documentVersions.durableSeq, input.durableSeq),
            isNull(documentVersions.checkpointStateBytes),
          ),
        );
      if (missingVersions.some((version) => !suppliedSnapshots.has(version.versionId))) {
        return { status: "stale" };
      }
      if (input.versionCheckpoints.length > 0) {
        const validVersions = await tx
          .select({ id: documentVersions.id, durableSeq: documentVersions.durableSeq })
          .from(documentVersions)
          .where(
            and(
              eq(documentVersions.generationId, input.generationId),
              lte(documentVersions.durableSeq, input.durableSeq),
              inArray(
                documentVersions.id,
                input.versionCheckpoints.map((item) => item.versionId),
              ),
            ),
          );
        if (
          validVersions.length !== input.versionCheckpoints.length ||
          input.versionCheckpoints.some(
            (snapshot) =>
              validVersions.find((version) => version.id === snapshot.versionId)?.durableSeq !==
              snapshot.durableSeq,
          )
        ) {
          return { status: "stale" };
        }
      }

      const createdAt = new Date();
      for (const checkpoint of input.versionCheckpoints) {
        await tx
          .update(documentVersions)
          .set({
            checkpointStateBytes: Buffer.from(checkpoint.stateBytes),
            checkpointStateHash: createHash("sha256").update(checkpoint.stateBytes).digest("hex"),
            checkpointCreatedAt: createdAt,
          })
          .where(
            and(
              eq(documentVersions.id, checkpoint.versionId),
              isNull(documentVersions.checkpointStateBytes),
            ),
          );
      }
      await tx
        .update(documentGenerations)
        .set({
          checkpointSeq: input.durableSeq,
          checkpointStateBytes: Buffer.from(input.stateBytes),
          checkpointStateHash: createHash("sha256").update(input.stateBytes).digest("hex"),
          checkpointCreatedAt: createdAt,
        })
        .where(eq(documentGenerations.id, input.generationId));

      const [prunable] = await tx
        .select({
          count: sql<string>`count(*)::text`,
          bytes: sql<string>`coalesce(sum(octet_length(${collaborationUpdates.updateBytes})), 0)::text`,
        })
        .from(collaborationUpdates)
        .where(
          and(
            eq(collaborationUpdates.documentId, input.documentId),
            eq(collaborationUpdates.generationId, input.generationId),
            lte(collaborationUpdates.durableSeq, input.durableSeq),
            isNotNull(collaborationUpdates.updateBytes),
          ),
        );
      await tx
        .update(collaborationUpdates)
        .set({ updateBytes: null })
        .where(
          and(
            eq(collaborationUpdates.documentId, input.documentId),
            eq(collaborationUpdates.generationId, input.generationId),
            lte(collaborationUpdates.durableSeq, input.durableSeq),
            isNotNull(collaborationUpdates.updateBytes),
          ),
        );
      return {
        status: "compacted",
        prunedUpdates: Number(prunable?.count ?? 0),
        prunedBytes: Number(prunable?.bytes ?? 0),
        versionSnapshots: input.versionCheckpoints.length,
      };
    });
  }

  async loadUpdates(
    documentId: string,
    generationId: string,
    maxDurableSeq?: number,
  ): Promise<PersistedUpdate[]> {
    const rows = await this.db
      .select({
        updateHash: collaborationUpdates.updateHash,
        updateBytes: collaborationUpdates.updateBytes,
        durableSeq: collaborationUpdates.durableSeq,
      })
      .from(collaborationUpdates)
      .where(
        and(
          eq(collaborationUpdates.documentId, documentId),
          eq(collaborationUpdates.generationId, generationId),
          ...(maxDurableSeq === undefined
            ? []
            : [lte(collaborationUpdates.durableSeq, maxDurableSeq)]),
        ),
      )
      .orderBy(asc(collaborationUpdates.durableSeq));
    if (rows.some((row) => row.updateBytes === null)) {
      throw new Error("Compacted Yjs history must be replayed with replayYjsState");
    }
    return rows.map((row) => ({
      updateHash: row.updateHash,
      durableSeq: row.durableSeq,
      updateBytes: new Uint8Array(row.updateBytes as Buffer),
    }));
  }

  async findUpdateReceipt(
    documentId: string,
    generationId: string,
    updateHash: string,
  ): Promise<{ durableSeq: number } | null> {
    const [row] = await this.db
      .select({ durableSeq: collaborationUpdates.durableSeq })
      .from(collaborationUpdates)
      .where(
        and(
          eq(collaborationUpdates.documentId, documentId),
          eq(collaborationUpdates.generationId, generationId),
          or(
            eq(collaborationUpdates.updateHash, updateHash),
            eq(collaborationUpdates.sourceUpdateHash, updateHash),
          ),
        ),
      )
      .limit(1);
    return row ?? null;
  }
}
