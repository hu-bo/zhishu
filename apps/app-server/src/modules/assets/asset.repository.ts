import { readKnowledgeTree } from "../../shared/knowledge-transaction.js";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { Database } from "../../../database/index.js";
import { DomainError } from "../../shared/domain-error.js";
import {
  assetReferences,
  assets,
  apiIdempotencyRecords,
  documentGenerations,
  documents,
} from "../../../database/schema/index.js";
import { hasDocumentPermission } from "../authorization/permissions.js";
import type { Principal } from "../identity/identity.types.js";
import type { CreateAssetReferenceInput, CreateAssetUploadInput } from "./asset.schema.js";

export type AssetRecord = typeof assets.$inferSelect;
type DatabaseReader = Pick<Database, "select">;

export class AssetRepository {
  constructor(private readonly db: Database) {}

  async createUpload(input: {
    principal: Principal;
    documentId: string;
    objectKey: string;
    file: CreateAssetUploadInput;
    maxBytes: number;
    maxTotalBytes: number;
    expiresAt: Date;
    idempotency?: { key: string; requestHash: string };
  }): Promise<AssetRecord | null> {
    if (input.file.size > input.maxBytes) return null;
    return this.db.transaction(async (tx) => {
      await readKnowledgeTree(tx);
      const [document] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(and(eq(documents.id, input.documentId), eq(documents.status, "active")))
        .for("update")
        .limit(1);
      if (!document) return null;
      if (!(await hasDocumentPermission(tx, input.principal, input.documentId, "write"))) {
        return null;
      }
      const keyHash = input.idempotency
        ? createHash("sha256").update(input.idempotency.key).digest("hex")
        : null;
      if (input.idempotency && keyHash) {
        const lockKey = [input.principal.userId, "assets.upload.create", keyHash].join(":");
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 718269))`);
        const [record] = await tx
          .select()
          .from(apiIdempotencyRecords)
          .where(
            and(
              eq(apiIdempotencyRecords.subjectId, input.principal.userId),
              eq(apiIdempotencyRecords.operationId, "assets.upload.create"),
              eq(apiIdempotencyRecords.keyHash, keyHash),
            ),
          )
          .for("update")
          .limit(1);
        if (record && record.expiresAt.getTime() <= Date.now()) {
          await tx
            .delete(apiIdempotencyRecords)
            .where(
              and(
                eq(apiIdempotencyRecords.subjectId, input.principal.userId),
                eq(apiIdempotencyRecords.operationId, "assets.upload.create"),
                eq(apiIdempotencyRecords.keyHash, keyHash),
              ),
            );
        } else if (record) {
          if (record.requestHash !== input.idempotency.requestHash) {
            throw new DomainError(
              "IDEMPOTENCY_KEY_REUSED",
              "Idempotency-Key was reused with a different request",
            );
          }
          const assetId = record.responseBody.assetId;
          if (typeof assetId !== "string") {
            throw new Error("Stored asset upload idempotency response is invalid");
          }
          const [existingAsset] = await tx
            .select()
            .from(assets)
            .where(
              and(
                eq(assets.id, assetId),
                eq(assets.documentId, input.documentId),
                eq(assets.createdBy, input.principal.userId),
              ),
            )
            .limit(1);
          if (existingAsset) return existingAsset;
          throw new Error("Idempotent asset upload session no longer exists");
        }
      }
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`assets-quota`}, 718268))`,
      );
      const [assetUsage] = await tx
        .select({ bytes: sql<string>`coalesce(sum(${assets.actualSize}), 0)::text` })
        .from(assets)
        .where(
          and(inArray(assets.status, ["uploading", "receiving", "uploaded", "ready", "failed"])),
        );
      const usedBytes = Number(assetUsage?.bytes ?? 0);
      if (usedBytes + input.file.size > input.maxTotalBytes) {
        throw new DomainError("RESOURCE_LIMIT", "The asset storage limit has been reached", {
          limitBytes: input.maxTotalBytes,
          usedBytes,
          requestedBytes: input.file.size,
        });
      }
      const [asset] = await tx
        .insert(assets)
        .values({
          id: `asset_${randomUUID()}`,
          documentId: input.documentId,
          objectKey: input.objectKey,
          fileName: input.file.fileName,
          mediaType: input.file.mediaType,
          actualSize: input.file.size,
          createdBy: input.principal.userId,
          uploadExpiresAt: input.expiresAt,
        })
        .returning();
      if (asset && input.idempotency && keyHash) {
        await tx.insert(apiIdempotencyRecords).values({
          subjectId: input.principal.userId,
          operationId: "assets.upload.create",
          keyHash,
          requestHash: input.idempotency.requestHash,
          responseStatus: 201,
          responseBody: { assetId: asset.id },
        });
      }
      return asset ?? null;
    });
  }

  async getForAction(
    principal: Principal,
    assetId: string,
    action: "read" | "write",
  ): Promise<AssetRecord | null> {
    const [asset] = await this.db
      .select()
      .from(assets)
      .where(and(eq(assets.id, assetId)))
      .limit(1);
    if (!asset || !(await this.documentActionAllowed(this.db, asset, principal, action)))
      return null;
    return asset;
  }

  /**
   * Moves a verified direct upload to ready in one step: nothing between create and complete lets
   * the server observe the bytes. Lock order matches the other asset writes (knowledge tree read
   * lock, then the asset row, then the ACL re-check inside the transaction).
   */
  async finalizeUpload(input: {
    principal: Principal;
    assetId: string;
    actualSize: number;
    sha256: string;
  }): Promise<AssetRecord | null> {
    return this.db.transaction(async (tx) => {
      await readKnowledgeTree(tx);
      const [asset] = await tx
        .select()
        .from(assets)
        .where(and(eq(assets.id, input.assetId)))
        .for("update")
        .limit(1);
      if (!asset) return null;
      if (!(await this.documentActionAllowed(tx, asset, input.principal, "write"))) return null;
      if (asset.status === "ready") return asset;
      if (asset.status !== "uploading" || input.actualSize !== asset.actualSize) return null;
      const now = new Date();
      const [ready] = await tx
        .update(assets)
        .set({
          status: "ready",
          sha256: input.sha256,
          completedAt: now,
        })
        .where(and(eq(assets.id, asset.id), eq(assets.status, "uploading")))
        .returning();
      return ready ?? null;
    });
  }

  async cancelUpload(principal: Principal, assetId: string): Promise<AssetRecord | null> {
    return this.db.transaction(async (tx) => {
      await readKnowledgeTree(tx);
      const [asset] = await tx
        .select()
        .from(assets)
        .where(and(eq(assets.id, assetId)))
        .for("update")
        .limit(1);
      if (!asset || !(await this.documentActionAllowed(tx, asset, principal, "write"))) return null;
      if (asset.status === "cancelled") return asset;
      // `uploaded` and `failed` are no longer written (the server stopped relaying bytes), but rows
      // created before direct upload can still sit in them and must stay cancellable.
      if (!new Set(["uploading", "uploaded", "failed"]).has(asset.status)) return null;
      const [cancelled] = await tx
        .update(assets)
        .set({ status: "cancelled" })
        .where(
          and(eq(assets.id, asset.id), inArray(assets.status, ["uploading", "uploaded", "failed"])),
        )
        .returning();
      return cancelled ?? null;
    });
  }

  async addReference(input: {
    principal: Principal;
    documentId: string;
    assetId: string;
    reference: CreateAssetReferenceInput;
  }): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await readKnowledgeTree(tx);
      const [document] = await tx
        .select({ id: documents.id })
        .from(documents)
        .where(and(eq(documents.id, input.documentId), eq(documents.status, "active")))
        .for("update")
        .limit(1);
      if (!document) return false;
      if (!(await hasDocumentPermission(tx, input.principal, input.documentId, "write"))) {
        return false;
      }
      const [generation] = await tx
        .select({ id: documentGenerations.id, durableSeq: documentGenerations.durableSeq })
        .from(documentGenerations)
        .where(
          and(
            eq(documentGenerations.documentId, input.documentId),
            eq(documentGenerations.id, input.reference.generationId),
            eq(documentGenerations.status, "active"),
          ),
        )
        .for("update")
        .limit(1);
      if (
        !generation ||
        generation.durableSeq !== input.reference.durableSeq ||
        generation.durableSeq === 0
      ) {
        return false;
      }
      const [asset] = await tx
        .select({ id: assets.id })
        .from(assets)
        .where(
          and(
            eq(assets.documentId, input.documentId),
            eq(assets.id, input.assetId),
            eq(assets.status, "ready"),
          ),
        )
        .limit(1);
      if (!asset) return false;
      await tx
        .insert(assetReferences)
        .values({
          documentId: input.documentId,
          generationId: generation.id,
          durableSeq: input.reference.durableSeq,
          assetId: asset.id,
          blockId: input.reference.blockId,
        })
        .onConflictDoNothing();
      return true;
    });
  }

  async listOrphaned(input: { before: Date; expiredBefore: Date; limit: number }) {
    return this.db
      .select({ id: assets.id, objectKey: assets.objectKey })
      .from(assets)
      .leftJoin(
        assetReferences,
        and(
          eq(assetReferences.documentId, assets.documentId),
          eq(assetReferences.assetId, assets.id),
        ),
      )
      .leftJoin(documents, and(eq(documents.id, assets.documentId)))
      .where(
        or(
          and(
            inArray(assets.status, ["uploading", "receiving", "uploaded", "failed", "cancelled"]),
            lt(assets.uploadExpiresAt, input.expiredBefore),
          ),
          and(
            eq(assets.status, "ready"),
            lt(assets.createdAt, input.before),
            isNull(assetReferences.assetId),
          ),
          isNull(documents.id),
        ),
      )
      .limit(input.limit);
  }

  async deleteRows(assetIds: readonly string[]): Promise<void> {
    if (assetIds.length === 0) return;
    await this.db.delete(assets).where(inArray(assets.id, [...assetIds]));
  }

  private async documentActionAllowed(
    db: DatabaseReader,
    asset: Pick<AssetRecord, "documentId">,
    principal: Principal,
    action: "read" | "write",
  ): Promise<boolean> {
    const [document] = await db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.id, asset.documentId), eq(documents.status, "active")))
      .limit(1);
    if (!document) return false;
    return hasDocumentPermission(db, principal, asset.documentId, action);
  }
}
