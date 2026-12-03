import { sql } from "drizzle-orm";
import type {
  ContentMigrationStepSnapshot,
  DocumentContent,
  DocumentTag,
} from "@zhishu/document-contracts";
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").notNull(),
    name: text("name").notNull(),
    kind: text("kind")
      .$type<"personal" | "team" | "unclassified">()
      .notNull()
      .default("unclassified"),
    ownerUserId: integer("owner_user_id").references(() => identityProfiles.id),
    authorizationRevision: integer("authorization_revision").notNull().default(1),
    offlineCacheAllowed: boolean("offline_cache_allowed").notNull().default(true),
    icon: text("icon"),
    description: text("description").notNull().default(""),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    check("workspaces_kind_check", sql`${table.kind} in ('personal', 'team', 'unclassified')`),
    check(
      "workspaces_personal_owner_check",
      sql`${table.kind} <> 'personal' or ${table.createdBy} > 0`,
    ),
  ],
);

// Directory tree of a workspace. Every workspace owns exactly one root node (parentId = null,
// id = `cat_root_${workspaceId}`); documents always mount to a catalog node, never to another
// document. Directory and document grants share the resource_acl authorization model.
export const catalogs = pgTable(
  "catalogs",
  {
    id: text("id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    parentId: text("parent_id"),
    accessMode: text("access_mode").$type<"inherit" | "restricted">().notNull().default("inherit"),
    name: text("name").notNull(),
    icon: text("icon"),
    position: integer("position").notNull().default(0),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    foreignKey({
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
      name: "catalogs_workspace_fk",
    }),
    foreignKey({
      columns: [table.parentId],
      foreignColumns: [table.id],
      name: "catalogs_parent_fk",
    }),
    check("catalogs_access_mode_check", sql`${table.accessMode} in ('inherit', 'restricted')`),
    check("catalogs_position_check", sql`${table.position} >= 0`),
    check(
      "catalogs_parent_self_check",
      sql`${table.parentId} is null or ${table.parentId} <> ${table.id}`,
    ),
    // Exactly one root catalog per workspace.
    uniqueIndex("catalogs_workspace_root_uq")
      .on(table.workspaceId)
      .where(sql`${table.parentId} is null`),
    index("catalogs_workspace_parent_idx").on(
      table.workspaceId,
      table.parentId,
      table.position,
      table.id,
    ),
  ],
);

// Retain installation markers after deletion so initialization never resurrects samples.
export const knowledgePresetInstallations = pgTable(
  "knowledge_preset_installations",
  {
    userId: integer("user_id")
      .references(() => identityProfiles.id)
      .notNull(),
    workspaceId: text("workspace_id").notNull(),
    presetId: text("preset_id").notNull(),
    documentId: text("document_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.workspaceId, table.presetId] }),
    index("knowledge_preset_installations_document_idx").on(table.documentId),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    workspaceId: text("workspace_id").notNull().default("ws_default"),
    catalogId: text("catalog_id").notNull(),
    position: integer("position").notNull().default(0),
    icon: text("icon"),
    tags: jsonb("tags").$type<DocumentTag[]>().notNull().default([]),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    status: text("status").notNull().default("active"),
    accessMode: text("access_mode")
      .$type<"personal" | "workspace-inherited" | "restricted">()
      .notNull()
      .default("restricted"),
    metadataRevision: integer("metadata_revision").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId],
      foreignColumns: [workspaces.id],
      name: "documents_workspace_fk",
    }),
    foreignKey({
      columns: [table.catalogId],
      foreignColumns: [catalogs.id],
      name: "documents_catalog_fk",
    }),
    check("documents_position_check", sql`${table.position} >= 0`),
    index("documents_catalog_idx").on(table.workspaceId, table.catalogId, table.position, table.id),
    check("documents_status_check", sql`${table.status} in ('active', 'archived', 'trashed')`),
    check(
      "documents_access_mode_check",
      sql`${table.accessMode} in ('personal', 'workspace-inherited', 'restricted')`,
    ),
    index("documents_workspace_access_idx").on(table.workspaceId, table.accessMode),
    check("documents_metadata_revision_check", sql`${table.metadataRevision} > 0`),
    // Supports the qa_site_documents composite FK that proves a document belongs to its source workspace.
    unique("documents_workspace_id_uq").on(table.workspaceId, table.id),
    index("documents_created_idx").on(table.createdAt, table.id),
  ],
);

export const documentAuditEvents = pgTable(
  "document_audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    actorUserId: integer("actor_user_id")
      .references(() => identityProfiles.id)
      .notNull(),
    action: text("action").notNull(),
    resourceId: text("resource_id").notNull(),
    generationId: text("generation_id"),
    requestId: text("request_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      "document_audit_events_action_check",
      sql`${table.action} in ('document.created', 'document.imported', 'document.exported', 'document.content-updated', 'document.collaboration-enabled', 'document.copied', 'document.title-updated', 'document.archived', 'document.trashed', 'document.restored', 'document.permanently-deleted', 'document.version-created', 'document.version-restored', 'document.acl-updated', 'document.acl-removed', 'document.schema-migrated', 'document.block-ids-repaired', 'document.share-created', 'document.share-revoked')`,
    ),
    index("document_audit_events_created_idx").on(table.createdAt, table.id),
    index("document_audit_events_request_idx").on(table.requestId, table.createdAt, table.id),
    index("document_audit_events_resource_created_idx").on(
      table.resourceId,
      table.createdAt,
      table.id,
    ),
  ],
);

export const documentMigrationSnapshots = pgTable(
  "document_migration_snapshots",
  {
    documentId: text("document_id").notNull(),
    migrationId: uuid("migration_id").notNull(),
    stepIndex: integer("step_index").notNull(),
    stepId: text("step_id").notNull(),
    summary: text("summary").notNull(),
    fromSchemaVersion: integer("from_schema_version").notNull(),
    toSchemaVersion: integer("to_schema_version").notNull(),
    content: jsonb("content").$type<ContentMigrationStepSnapshot["content"]>().notNull(),
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.documentId, table.migrationId, table.stepIndex],
    }),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_migration_snapshots_document_fk",
    }).onDelete("cascade"),
    check("document_migration_snapshots_step_index_check", sql`${table.stepIndex} >= 0`),
    check(
      "document_migration_snapshots_version_range_check",
      sql`${table.fromSchemaVersion} > 0 and ${table.toSchemaVersion} > ${table.fromSchemaVersion}`,
    ),
    index("document_migration_snapshots_document_created_idx").on(
      table.documentId,
      table.createdAt,
    ),
  ],
);

export const apiIdempotencyRecords = pgTable(
  "api_idempotency_records",
  {
    subjectId: integer("subject_id")
      .references(() => identityProfiles.id)
      .notNull(),
    operationId: text("operation_id").notNull(),
    keyHash: text("key_hash").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseBody: jsonb("response_body").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .default(sql`now() + interval '24 hours'`)
      .notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.subjectId, table.operationId, table.keyHash],
      name: "api_idempotency_records_pk",
    }),
    check("api_idempotency_records_hash_check", sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "api_idempotency_records_request_hash_check",
      sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check("api_idempotency_records_status_check", sql`${table.responseStatus} between 200 and 299`),
    check("api_idempotency_records_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
    index("api_idempotency_records_expiry_idx").on(table.expiresAt),
  ],
);

export const documentFavorites = pgTable(
  "document_favorites",
  {
    documentId: text("document_id").notNull(),
    userId: integer("user_id")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.userId] }),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_favorites_document_fk",
    }).onDelete("cascade"),
    index("document_favorites_identity_created_idx").on(table.userId, table.createdAt),
  ],
);

export const documentRecents = pgTable(
  "document_recents",
  {
    documentId: text("document_id").notNull(),
    userId: integer("user_id")
      .references(() => identityProfiles.id)
      .notNull(),
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.documentId, table.userId] }),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_recents_document_fk",
    }).onDelete("cascade"),
    index("document_recents_identity_opened_idx").on(table.userId, table.lastOpenedAt),
  ],
);

// Public capability links for a single document. Each share record mints its own `shr_*` id used
// in the public URL; permission tier and expiry are per-record. Anonymous visitors always get
// read-only content; logged-in visitors can join (ACL grant per tier) via the share id.
export const documentShares = pgTable(
  "document_shares",
  {
    id: text("id").notNull(),
    documentId: text("document_id").notNull(),
    permission: text("permission").notNull(),
    kind: text("kind").$type<"invite" | "access">().notNull().default("invite"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    joinCount: integer("join_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    unique("document_shares_resource_uq").on(table.documentId, table.id),
    check("document_shares_kind_check", sql`${table.kind} in ('invite', 'access')`),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_shares_document_fk",
    }).onDelete("cascade"),
    check("document_shares_permission_check", sql`${table.permission} in ('read', 'edit')`),
    check("document_shares_expiry_check", sql`${table.expiresAt} > ${table.createdAt}`),
    check("document_shares_join_count_check", sql`${table.joinCount} >= 0`),
    index("document_shares_document_created_idx").on(table.documentId, table.createdAt),
  ],
);

export const documentGenerations = pgTable(
  "document_generations",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    schemaVersion: integer("schema_version").notNull().default(5),
    extensions: jsonb("extensions")
      .$type<Array<{ name: string; version: string; required: boolean }>>()
      .notNull()
      .default([]),
    status: text("status").notNull().default("active"),
    durableSeq: bigint("durable_seq", { mode: "number" }).notNull().default(0),
    content: jsonb("content")
      .$type<DocumentContent>()
      .notNull()
      .default({ type: "doc", content: [] }),
    projectedAt: timestamp("projected_at", { withTimezone: true }).defaultNow().notNull(),
    checkpointSeq: bigint("checkpoint_seq", { mode: "number" }),
    checkpointStateBytes: bytea("checkpoint_state_bytes"),
    checkpointStateHash: text("checkpoint_state_hash"),
    checkpointCreatedAt: timestamp("checkpoint_created_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("document_generations_seq_check", sql`${table.durableSeq} >= 0`),
    check(
      "document_generations_checkpoint_check",
      sql`num_nonnulls(${table.checkpointSeq}, ${table.checkpointStateBytes}, ${table.checkpointStateHash}, ${table.checkpointCreatedAt}) = 0 or (num_nonnulls(${table.checkpointSeq}, ${table.checkpointStateBytes}, ${table.checkpointStateHash}, ${table.checkpointCreatedAt}) = 4 and ${table.checkpointSeq} >= 0 and ${table.checkpointSeq} <= ${table.durableSeq})`,
    ),

    unique("document_generations_document_id_id_uq").on(table.documentId, table.id),
    uniqueIndex("document_generations_one_active_per_document_uq")
      .on(table.documentId)
      .where(sql`${table.status} = 'active'`),
    index("document_generations_document_created_idx").on(table.documentId, table.createdAt),
  ],
);

export const documentVersions = pgTable(
  "document_versions",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id").notNull(),
    generationId: text("generation_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").notNull().default("named"),
    durableSeq: bigint("durable_seq", { mode: "number" }).notNull(),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    checkpointStateBytes: bytea("checkpoint_state_bytes"),
    checkpointStateHash: text("checkpoint_state_hash"),
    checkpointCreatedAt: timestamp("checkpoint_created_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check(
      "document_versions_checkpoint_check",
      sql`num_nonnulls(${table.checkpointStateBytes}, ${table.checkpointStateHash}, ${table.checkpointCreatedAt}) in (0, 3)`,
    ),

    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "document_versions_document_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId, table.generationId],
      foreignColumns: [documentGenerations.documentId, documentGenerations.id],
      name: "document_versions_generation_fk",
    }).onDelete("cascade"),
    check("document_versions_durable_seq_check", sql`${table.durableSeq} >= 0`),
    check("document_versions_kind_check", sql`${table.kind} in ('named', 'automatic')`),
    uniqueIndex("document_versions_document_name_uq").on(table.documentId, table.name),
    index("document_versions_document_created_idx").on(table.documentId, table.createdAt),
    index("document_versions_generation_kind_created_idx").on(
      table.documentId,
      table.generationId,
      table.kind,
      table.createdAt,
    ),
  ],
);

export const collaborationUpdates = pgTable(
  "collaboration_updates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    documentId: text("document_id").notNull(),
    generationId: text("generation_id").notNull(),
    updateHash: text("update_hash").notNull(),
    sourceUpdateHash: text("source_update_hash"),
    updateBytes: bytea("update_bytes"),
    durableSeq: bigint("durable_seq", { mode: "number" }).notNull(),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.documentId, table.generationId],
      foreignColumns: [documentGenerations.documentId, documentGenerations.id],
      name: "collaboration_updates_generation_fk",
    }).onDelete("cascade"),
    uniqueIndex("collaboration_updates_generation_hash_uq").on(
      table.generationId,
      table.updateHash,
    ),
    uniqueIndex("collaboration_updates_generation_source_hash_uq").on(
      table.generationId,
      table.sourceUpdateHash,
    ),
    unique("collaboration_updates_generation_seq_uq").on(table.generationId, table.durableSeq),
    index("collaboration_updates_document_generation_seq_idx").on(
      table.documentId,
      table.generationId,
      table.durableSeq,
    ),
  ],
);

// Keep asset rows through document purge so the object sweeper can still find each private object key.
export const assets = pgTable(
  "assets",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id").notNull(),
    objectKey: text("object_key").notNull(),
    fileName: text("file_name").notNull(),
    mediaType: text("media_type").notNull(),
    // Reserves the requested bytes until completion verifies the object size.
    actualSize: integer("actual_size").notNull(),
    sha256: text("sha256"),
    status: text("status").notNull().default("uploading"),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    uploadExpiresAt: timestamp("upload_expires_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    check("assets_size_check", sql`${table.actualSize} > 0`),
    check(
      "assets_status_check",
      sql`${table.status} in ('uploading', 'receiving', 'uploaded', 'ready', 'cancelled', 'failed')`,
    ),
    unique("assets_document_id_uq").on(table.documentId, table.id),
    uniqueIndex("assets_object_key_uq").on(table.objectKey),
    index("assets_upload_cleanup_idx").on(table.status, table.uploadExpiresAt),
  ],
);

export const assetReferences = pgTable(
  "asset_references",
  {
    documentId: text("document_id").notNull(),
    generationId: text("generation_id").notNull(),
    assetId: text("asset_id").notNull(),
    blockId: text("block_id").notNull(),
    durableSeq: bigint("durable_seq", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.documentId,
        table.generationId,
        table.durableSeq,
        table.assetId,
        table.blockId,
      ],
    }),
    foreignKey({
      columns: [table.documentId],
      foreignColumns: [documents.id],
      name: "asset_references_document_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId, table.generationId],
      foreignColumns: [documentGenerations.documentId, documentGenerations.id],
      name: "asset_references_generation_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.generationId, table.durableSeq],
      foreignColumns: [collaborationUpdates.generationId, collaborationUpdates.durableSeq],
      name: "asset_references_update_fk",
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.documentId, table.assetId],
      foreignColumns: [assets.documentId, assets.id],
      name: "asset_references_asset_fk",
    }).onDelete("cascade"),
    index("asset_references_asset_idx").on(table.assetId),
    index("asset_references_generation_seq_idx").on(
      table.documentId,
      table.generationId,
      table.durableSeq,
    ),
  ],
);

// Local users have numeric business IDs; only identityId stores the verified Casdoor key.
export const identityProfiles = pgTable("identity_profiles", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  identityId: text("identity_id").notNull().unique(),
  displayName: text("display_name").notNull(),
  email: text("email").notNull(),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const workspaceInvitations = pgTable(
  "workspace_invitations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    role: text("role").$type<"editor" | "viewer">().notNull(),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedBy: integer("accepted_by").references(() => identityProfiles.id),
  },
  (t) => [
    uniqueIndex("workspace_invitations_token_uq").on(t.tokenHash),
    index("workspace_invitations_workspace_idx").on(t.workspaceId, t.createdAt),
    foreignKey({
      columns: [t.workspaceId],
      foreignColumns: [workspaces.id],
      name: "workspace_invitations_workspace_fk",
    }).onDelete("cascade"),
    check("workspace_invitations_role_check", sql`${t.role} in ('editor', 'viewer')`),
  ],
);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    recipientId: integer("recipient_id")
      .references(() => identityProfiles.id)
      .notNull(),
    actorId: integer("actor_id")
      .references(() => identityProfiles.id)
      .notNull(),
    type: text("type")
      .$type<"comment" | "mention" | "permission" | "share" | "deleted">()
      .notNull(),
    eventKey: text("event_key").notNull(),
    workspaceId: text("workspace_id"),
    // Deliberately no document FK: deletion and revocation notices survive the resource.
    documentId: text("document_id"),
    message: text("message").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("notifications_recipient_event_uq").on(t.recipientId, t.eventKey),
    index("notifications_recipient_created_idx").on(t.recipientId, t.createdAt, t.id),
    index("notifications_unread_idx")
      .on(t.recipientId)
      .where(sql`${t.readAt} is null`),
    check(
      "notifications_type_check",
      sql`${t.type} in ('comment', 'mention', 'permission', 'share', 'deleted')`,
    ),
  ],
);

export const documentComments = pgTable(
  "document_comments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    documentId: text("document_id").notNull(),
    authorId: integer("author_id")
      .references(() => identityProfiles.id)
      .notNull(),
    body: text("body").notNull(),
    mentionIds: jsonb("mention_ids").$type<number[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.documentId],
      foreignColumns: [documents.id],
      name: "document_comments_document_fk",
    }).onDelete("cascade"),
    index("document_comments_document_idx").on(t.documentId, t.createdAt, t.id),
  ],
);

// Exactly one resource FK: no polymorphic resource id without referential integrity.
export const resourceAcl = pgTable(
  "resource_acl",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workspaceId: text("workspace_id"),
    catalogId: text("catalog_id"),
    documentId: text("document_id"),
    sourceShareId: text("source_share_id"),
    userId: integer("user_id")
      .references(() => identityProfiles.id)
      .notNull(),
    // admin/editor/viewer are roles; legacy action grants remain lossless during migration.
    role: text("role").notNull(),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    check(
      "resource_acl_one_resource_check",
      sql`num_nonnulls(${t.workspaceId}, ${t.catalogId}, ${t.documentId}) = 1`,
    ),
    check(
      "resource_acl_role_check",
      sql`${t.role} in ('admin','editor','viewer','read','write','comment','share','export','ai','manage','move') and (${t.workspaceId} is null or ${t.role} in ('admin','editor','viewer'))`,
    ),
    foreignKey({
      columns: [t.workspaceId],
      foreignColumns: [workspaces.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.catalogId],
      foreignColumns: [catalogs.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.documentId],
      foreignColumns: [documents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.documentId, t.sourceShareId],
      foreignColumns: [documentShares.documentId, documentShares.id],
    }).onDelete("cascade"),
    check(
      "resource_acl_source_check",
      sql`${t.sourceShareId} is null or (${t.documentId} is not null and ${t.role} in ('read','write','comment'))`,
    ),
    uniqueIndex("resource_acl_workspace_subject_uq").on(t.workspaceId, t.userId),
    uniqueIndex("resource_acl_catalog_subject_role_uq").on(t.catalogId, t.userId, t.role),
    uniqueIndex("resource_acl_document_subject_role_uq")
      .on(t.documentId, t.userId, t.role)
      .where(sql`${t.sourceShareId} is null`),
    uniqueIndex("resource_acl_document_source_role_uq").on(
      t.documentId,
      t.userId,
      t.role,
      t.sourceShareId,
    ),
    index("resource_acl_subject_idx").on(t.userId),
  ],
);

// Transactional permission outbox; its ordered id is allocated under a global
// advisory lock by the migration trigger so consumers cannot skip late commits.
export const authorizationEvents = pgTable(
  "authorization_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: text("workspace_id").notNull(),
    documentId: text("document_id"),
    actorId: integer("actor_id").references(() => identityProfiles.id),
    operation: text("operation").notNull(),
    before: jsonb("before").$type<Record<string, unknown> | null>(),
    after: jsonb("after").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("authorization_events_workspace_idx").on(t.workspaceId, t.id)],
);

// Only overrides are stored. Missing row means the versioned built-in role policy.
export const rolePermissions = pgTable(
  "role_permissions",
  {
    workspaceId: text("workspace_id").notNull(),
    resourceType: text("resource_type").$type<"space" | "catalog" | "document">().notNull(),
    role: text("role").$type<"admin" | "editor" | "viewer">().notNull(),
    actions: text("actions").array().notNull(),
    createdBy: integer("created_by")
      .references(() => identityProfiles.id)
      .notNull(),
    updatedBy: integer("updated_by")
      .references(() => identityProfiles.id)
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.resourceType, t.role] }),
    foreignKey({
      columns: [t.workspaceId],
      foreignColumns: [workspaces.id],
    }).onDelete("cascade"),
    check("role_permissions_kind_check", sql`${t.resourceType} in ('space','catalog','document')`),
    check("role_permissions_role_check", sql`${t.role} in ('admin','editor','viewer')`),
    check(
      "role_permissions_actions_check",
      sql`${t.actions} <@ array['read','write','comment','share','export','ai','manage','move']::text[]`,
    ),
  ],
);
