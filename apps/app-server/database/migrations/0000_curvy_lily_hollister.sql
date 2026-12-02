CREATE TABLE "ai_artifacts" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"producer_call_id" text NOT NULL,
	"result_index" integer NOT NULL,
	"kind" text NOT NULL,
	"schema_version" integer NOT NULL,
	"state" text NOT NULL,
	"payload" jsonb NOT NULL,
	"evidence_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"review_revision" integer,
	"review" jsonb,
	"application_state" text,
	"receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_artifacts_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_artifacts_kind_check" CHECK ("ai_artifacts"."kind" in ('evidence','draft','proposal','image')),
	CONSTRAINT "ai_artifacts_state_check" CHECK ("ai_artifacts"."state" in ('staged','committed','withdrawn')),
	CONSTRAINT "ai_artifacts_proposal_fields_check" CHECK (("ai_artifacts"."kind" = 'proposal' and "ai_artifacts"."application_state" is not null) or ("ai_artifacts"."kind" <> 'proposal' and "ai_artifacts"."application_state" is null and "ai_artifacts"."review" is null and "ai_artifacts"."review_revision" is null and "ai_artifacts"."receipt" is null)),
	CONSTRAINT "ai_artifacts_application_state_check" CHECK ("ai_artifacts"."application_state" is null or "ai_artifacts"."application_state" in ('pending','partial','applied','rejected','conflict','unknown'))
);
--> statement-breakpoint
CREATE TABLE "ai_conversations" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"identity_id" text,
	"visitor_id" text,
	"site_id" text,
	"scope_selection" jsonb NOT NULL,
	"context_revision" integer DEFAULT 1 NOT NULL,
	"target_document_id" text,
	"configuration_id" text,
	"creation_key" text,
	"event_sequence" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversations_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_conversations_owner_check" CHECK (("ai_conversations"."identity_id" is not null) <> ("ai_conversations"."visitor_id" is not null)),
	CONSTRAINT "ai_conversations_visitor_site_check" CHECK ("ai_conversations"."visitor_id" is null or "ai_conversations"."site_id" is not null),
	CONSTRAINT "ai_conversations_site_target_check" CHECK ("ai_conversations"."site_id" is null or "ai_conversations"."target_document_id" is null),
	CONSTRAINT "ai_conversations_context_revision_check" CHECK ("ai_conversations"."context_revision" >= 1),
	CONSTRAINT "ai_conversations_status_check" CHECK ("ai_conversations"."status" in ('active','target-unavailable','closed'))
);
--> statement-breakpoint
CREATE TABLE "ai_events" (
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"sequence" bigint NOT NULL,
	"type" text NOT NULL,
	"entity_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_events_tenant_id_conversation_id_sequence_pk" PRIMARY KEY("tenant_id","conversation_id","sequence"),
	CONSTRAINT "ai_events_type_check" CHECK ("ai_events"."type" in ('message.created','run.updated','artifact.created','artifact.application-updated','scope.changed','conversation.updated')),
	CONSTRAINT "ai_events_sequence_check" CHECK ("ai_events"."sequence" > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_messages" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"role" text NOT NULL,
	"parts" jsonb NOT NULL,
	"client_message_id" text,
	"state" text NOT NULL,
	"generation_attempt" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "ai_messages_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_messages_role_check" CHECK ("ai_messages"."role" in ('user','assistant')),
	CONSTRAINT "ai_messages_state_check" CHECK ("ai_messages"."state" in ('staged','committed','withdrawn')),
	CONSTRAINT "ai_messages_client_role_check" CHECK ("ai_messages"."client_message_id" is null or "ai_messages"."role" = 'user'),
	CONSTRAINT "ai_messages_committed_at_check" CHECK ("ai_messages"."state" = 'committed' or "ai_messages"."committed_at" is null)
);
--> statement-breakpoint
CREATE TABLE "ai_runs" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"input_hash" text NOT NULL,
	"context" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"fencing_token" bigint,
	"execution" jsonb,
	"usage" jsonb NOT NULL,
	"error_code" text,
	"cancel_requested" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_runs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "ai_runs_status_check" CHECK ("ai_runs"."status" in ('queued','running','waiting-approval','completed','interrupted','failed','cancelled')),
	CONSTRAINT "ai_runs_attempt_check" CHECK ("ai_runs"."attempt" > 0),
	CONSTRAINT "ai_runs_input_hash_check" CHECK ("ai_runs"."input_hash" ~ '^sha256:[a-f0-9]{64}$'),
	CONSTRAINT "ai_runs_error_code_check" CHECK ("ai_runs"."error_code" is null or "ai_runs"."error_code" ~ '^[A-Z][A-Z0-9_]{0,63}$')
);
--> statement-breakpoint
CREATE TABLE "api_idempotency_records" (
	"tenant_id" text NOT NULL,
	"subject_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"key_hash" text NOT NULL,
	"request_hash" text NOT NULL,
	"response_status" integer NOT NULL,
	"response_body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone DEFAULT now() + interval '24 hours' NOT NULL,
	CONSTRAINT "api_idempotency_records_pk" PRIMARY KEY("tenant_id","subject_id","operation_id","key_hash"),
	CONSTRAINT "api_idempotency_records_hash_check" CHECK ("api_idempotency_records"."key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_idempotency_records_request_hash_check" CHECK ("api_idempotency_records"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_idempotency_records_status_check" CHECK ("api_idempotency_records"."response_status" between 200 and 299),
	CONSTRAINT "api_idempotency_records_expiry_check" CHECK ("api_idempotency_records"."expires_at" > "api_idempotency_records"."created_at")
);
--> statement-breakpoint
CREATE TABLE "asset_references" (
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"block_id" text NOT NULL,
	"durable_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_references_tenant_id_document_id_generation_id_durable_seq_asset_id_block_id_pk" PRIMARY KEY("tenant_id","document_id","generation_id","durable_seq","asset_id","block_id")
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"object_key" text NOT NULL,
	"file_name" text NOT NULL,
	"media_type" text NOT NULL,
	"actual_size" integer NOT NULL,
	"sha256" text,
	"status" text DEFAULT 'uploading' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"upload_expires_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "assets_size_check" CHECK ("assets"."actual_size" > 0),
	CONSTRAINT "assets_status_check" CHECK ("assets"."status" in ('uploading', 'receiving', 'uploaded', 'ready', 'cancelled', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "authorization_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "authorization_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"tenant_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"document_id" text,
	"actor_id" text,
	"operation" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "catalogs" (
	"tenant_id" text NOT NULL,
	"id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"parent_id" text,
	"access_mode" text DEFAULT 'inherit' NOT NULL,
	"name" text NOT NULL,
	"icon" text,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "catalogs_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "catalogs_access_mode_check" CHECK ("catalogs"."access_mode" in ('inherit', 'restricted')),
	CONSTRAINT "catalogs_position_check" CHECK ("catalogs"."position" >= 0),
	CONSTRAINT "catalogs_parent_self_check" CHECK ("catalogs"."parent_id" is null or "catalogs"."parent_id" <> "catalogs"."id")
);
--> statement-breakpoint
CREATE TABLE "collaboration_updates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"update_hash" text NOT NULL,
	"source_update_hash" text,
	"update_bytes" "bytea",
	"durable_seq" bigint NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"actor_identity_id" text NOT NULL,
	"action" text NOT NULL,
	"resource_id" text NOT NULL,
	"generation_id" text,
	"request_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_audit_events_action_check" CHECK ("document_audit_events"."action" in ('document.created', 'document.imported', 'document.exported', 'document.content-updated', 'document.collaboration-enabled', 'document.copied', 'document.title-updated', 'document.archived', 'document.trashed', 'document.restored', 'document.permanently-deleted', 'document.version-created', 'document.version-restored', 'document.acl-updated', 'document.acl-removed', 'document.schema-migrated', 'document.block-ids-repaired', 'document.share-created', 'document.share-revoked'))
);
--> statement-breakpoint
CREATE TABLE "document_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"mention_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "document_favorites" (
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"identity_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_favorites_tenant_id_document_id_identity_id_pk" PRIMARY KEY("tenant_id","document_id","identity_id")
);
--> statement-breakpoint
CREATE TABLE "document_generations" (
	"id" text PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"schema_version" integer DEFAULT 5 NOT NULL,
	"extensions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"durable_seq" bigint DEFAULT 0 NOT NULL,
	"content" jsonb DEFAULT '{"type":"doc","content":[]}'::jsonb NOT NULL,
	"projected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"checkpoint_seq" bigint,
	"checkpoint_state_bytes" "bytea",
	"checkpoint_state_hash" text,
	"checkpoint_created_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_generations_seq_check" CHECK ("document_generations"."durable_seq" >= 0),
	CONSTRAINT "document_generations_checkpoint_check" CHECK (num_nonnulls("document_generations"."checkpoint_seq", "document_generations"."checkpoint_state_bytes", "document_generations"."checkpoint_state_hash", "document_generations"."checkpoint_created_at") = 0 or (num_nonnulls("document_generations"."checkpoint_seq", "document_generations"."checkpoint_state_bytes", "document_generations"."checkpoint_state_hash", "document_generations"."checkpoint_created_at") = 4 and "document_generations"."checkpoint_seq" >= 0 and "document_generations"."checkpoint_seq" <= "document_generations"."durable_seq"))
);
--> statement-breakpoint
CREATE TABLE "document_indexes" (
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"active_index_version" uuid,
	"generation_id" text,
	"durable_seq" text,
	"metadata_revision" integer,
	"config_fingerprint" text,
	"snapshot_id" text,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error_code" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_indexes_tenant_id_document_id_pk" PRIMARY KEY("tenant_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "document_migration_snapshots" (
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"migration_id" uuid NOT NULL,
	"step_index" integer NOT NULL,
	"step_id" text NOT NULL,
	"summary" text NOT NULL,
	"from_schema_version" integer NOT NULL,
	"to_schema_version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_migration_snapshots_tenant_id_document_id_migration_id_step_index_pk" PRIMARY KEY("tenant_id","document_id","migration_id","step_index"),
	CONSTRAINT "document_migration_snapshots_step_index_check" CHECK ("document_migration_snapshots"."step_index" >= 0),
	CONSTRAINT "document_migration_snapshots_version_range_check" CHECK ("document_migration_snapshots"."from_schema_version" > 0 and "document_migration_snapshots"."to_schema_version" > "document_migration_snapshots"."from_schema_version")
);
--> statement-breakpoint
CREATE TABLE "document_recents" (
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"identity_id" text NOT NULL,
	"last_opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_recents_tenant_id_document_id_identity_id_pk" PRIMARY KEY("tenant_id","document_id","identity_id")
);
--> statement-breakpoint
CREATE TABLE "document_shares" (
	"tenant_id" text NOT NULL,
	"id" text NOT NULL,
	"document_id" text NOT NULL,
	"permission" text NOT NULL,
	"kind" text DEFAULT 'invite' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"join_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_shares_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "document_shares_kind_check" CHECK ("document_shares"."kind" in ('invite', 'access')),
	CONSTRAINT "document_shares_permission_check" CHECK ("document_shares"."permission" in ('read', 'edit')),
	CONSTRAINT "document_shares_expiry_check" CHECK ("document_shares"."expires_at" > "document_shares"."created_at"),
	CONSTRAINT "document_shares_join_count_check" CHECK ("document_shares"."join_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "document_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"document_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'named' NOT NULL,
	"durable_seq" bigint NOT NULL,
	"created_by" text NOT NULL,
	"checkpoint_state_bytes" "bytea",
	"checkpoint_state_hash" text,
	"checkpoint_created_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_versions_checkpoint_check" CHECK (num_nonnulls("document_versions"."checkpoint_state_bytes", "document_versions"."checkpoint_state_hash", "document_versions"."checkpoint_created_at") in (0, 3)),
	CONSTRAINT "document_versions_durable_seq_check" CHECK ("document_versions"."durable_seq" >= 0),
	CONSTRAINT "document_versions_kind_check" CHECK ("document_versions"."kind" in ('named', 'automatic'))
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text DEFAULT 'local' NOT NULL,
	"title" text NOT NULL,
	"workspace_id" text DEFAULT 'ws_default' NOT NULL,
	"catalog_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"icon" text,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"access_mode" text DEFAULT 'restricted' NOT NULL,
	"metadata_revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_position_check" CHECK ("documents"."position" >= 0),
	CONSTRAINT "documents_status_check" CHECK ("documents"."status" in ('active', 'archived', 'trashed')),
	CONSTRAINT "documents_access_mode_check" CHECK ("documents"."access_mode" in ('personal', 'workspace-inherited', 'restricted')),
	CONSTRAINT "documents_metadata_revision_check" CHECK ("documents"."metadata_revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "identity_profiles" (
	"tenant_id" text NOT NULL,
	"identity_id" text NOT NULL,
	"display_name" text NOT NULL,
	"email" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "identity_profiles_tenant_id_identity_id_pk" PRIMARY KEY("tenant_id","identity_id")
);
--> statement-breakpoint
CREATE TABLE "knowledge_preset_installations" (
	"tenant_id" text NOT NULL,
	"identity_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"preset_id" text NOT NULL,
	"document_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_preset_installations_tenant_id_identity_id_workspace_id_preset_id_pk" PRIMARY KEY("tenant_id","identity_id","workspace_id","preset_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"type" text NOT NULL,
	"event_key" text NOT NULL,
	"workspace_id" text,
	"document_id" text,
	"message" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "notifications_type_check" CHECK ("notifications"."type" in ('comment', 'mention', 'permission', 'share', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "qa_site_documents" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"source_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"document_id" text NOT NULL,
	"approved_by" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"suspension_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_site_documents_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "qa_site_documents_state_check" CHECK ("qa_site_documents"."state" in ('active','suspended')),
	CONSTRAINT "qa_site_documents_suspension_check" CHECK ("qa_site_documents"."state" <> 'suspended' or "qa_site_documents"."suspension_reason" is not null)
);
--> statement-breakpoint
CREATE TABLE "qa_site_sources" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"site_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"public_label" text NOT NULL,
	"granted_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_site_sources_tenant_id_id_pk" PRIMARY KEY("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "qa_sites" (
	"id" text NOT NULL,
	"tenant_id" text NOT NULL,
	"owner_workspace_id" text NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"welcome" text DEFAULT '' NOT NULL,
	"suggested_questions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"access_mode" text DEFAULT 'public' NOT NULL,
	"access_code_hash" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"access_revision" integer DEFAULT 1 NOT NULL,
	"quota_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_sites_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "qa_sites_access_mode_check" CHECK ("qa_sites"."access_mode" in ('public','code')),
	CONSTRAINT "qa_sites_access_code_check" CHECK ("qa_sites"."access_mode" <> 'code' or "qa_sites"."access_code_hash" is not null),
	CONSTRAINT "qa_sites_status_check" CHECK ("qa_sites"."status" in ('draft','pending','active','paused','disabled')),
	CONSTRAINT "qa_sites_revision_check" CHECK ("qa_sites"."revision" >= 1 and "qa_sites"."access_revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "resource_acl" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"workspace_id" text,
	"catalog_id" text,
	"document_id" text,
	"source_share_id" text,
	"identity_id" text NOT NULL,
	"role" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resource_acl_one_resource_check" CHECK (num_nonnulls("resource_acl"."workspace_id", "resource_acl"."catalog_id", "resource_acl"."document_id") = 1),
	CONSTRAINT "resource_acl_role_check" CHECK ("resource_acl"."role" in ('admin','editor','viewer','read','write','comment','share','export','ai','manage','move') and ("resource_acl"."workspace_id" is null or "resource_acl"."role" in ('admin','editor','viewer'))),
	CONSTRAINT "resource_acl_source_check" CHECK ("resource_acl"."source_share_id" is null or ("resource_acl"."document_id" is not null and "resource_acl"."role" in ('read','write','comment')))
);
--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"tenant_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"role" text NOT NULL,
	"actions" text[] NOT NULL,
	"created_by" text NOT NULL,
	"updated_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_permissions_tenant_id_workspace_id_resource_type_role_pk" PRIMARY KEY("tenant_id","workspace_id","resource_type","role"),
	CONSTRAINT "role_permissions_kind_check" CHECK ("role_permissions"."resource_type" in ('space','catalog','document')),
	CONSTRAINT "role_permissions_role_check" CHECK ("role_permissions"."role" in ('admin','editor','viewer')),
	CONSTRAINT "role_permissions_actions_check" CHECK ("role_permissions"."actions" <@ array['read','write','comment','share','export','ai','manage','move']::text[])
);
--> statement-breakpoint
CREATE TABLE "workspace_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"role" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"accepted_by" text,
	CONSTRAINT "workspace_invitations_role_check" CHECK ("workspace_invitations"."role" in ('editor', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"tenant_id" text NOT NULL,
	"id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'unclassified' NOT NULL,
	"owner_identity_id" text,
	"authorization_revision" integer DEFAULT 1 NOT NULL,
	"offline_cache_allowed" boolean DEFAULT true NOT NULL,
	"icon" text,
	"description" text DEFAULT '' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_tenant_id_id_pk" PRIMARY KEY("tenant_id","id"),
	CONSTRAINT "workspaces_kind_check" CHECK ("workspaces"."kind" in ('personal', 'team', 'unclassified')),
	CONSTRAINT "workspaces_personal_owner_check" CHECK ("workspaces"."kind" <> 'personal' or length(btrim("workspaces"."created_by")) > 0)
);
--> statement-breakpoint
CREATE TABLE "ai_image_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"run_id" text NOT NULL,
	"tool_call_id" text NOT NULL,
	"status" text NOT NULL,
	"asset_id" text,
	"provider_result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_image_jobs_status_check" CHECK ("ai_image_jobs"."status" in ('pending','unknown','ready','failed')),
	CONSTRAINT "ai_image_jobs_ready_check" CHECK ("ai_image_jobs"."status" <> 'ready' or "ai_image_jobs"."asset_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "ai_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"context_revision" integer NOT NULL,
	"header" jsonb NOT NULL,
	"inherited_event_count" bigint NOT NULL,
	"events" jsonb NOT NULL,
	"next_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_sessions_revision_check" CHECK ("ai_sessions"."context_revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "ai_artifacts" ADD CONSTRAINT "ai_artifacts_run_fk" FOREIGN KEY ("tenant_id","conversation_id","run_id") REFERENCES "public"."ai_runs"("tenant_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_identity_fk" FOREIGN KEY ("tenant_id","identity_id") REFERENCES "public"."identity_profiles"("tenant_id","identity_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_site_fk" FOREIGN KEY ("tenant_id","site_id") REFERENCES "public"."qa_sites"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_target_document_fk" FOREIGN KEY ("tenant_id","target_document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_events" ADD CONSTRAINT "ai_events_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."ai_conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."ai_conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_messages" ADD CONSTRAINT "ai_messages_run_fk" FOREIGN KEY ("tenant_id","conversation_id","run_id") REFERENCES "public"."ai_runs"("tenant_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."ai_conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_references" ADD CONSTRAINT "asset_references_tenant_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_references" ADD CONSTRAINT "asset_references_generation_fk" FOREIGN KEY ("document_id","generation_id") REFERENCES "public"."document_generations"("document_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_references" ADD CONSTRAINT "asset_references_update_fk" FOREIGN KEY ("generation_id","durable_seq") REFERENCES "public"."collaboration_updates"("generation_id","durable_seq") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_references" ADD CONSTRAINT "asset_references_asset_fk" FOREIGN KEY ("tenant_id","document_id","asset_id") REFERENCES "public"."assets"("tenant_id","document_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalogs" ADD CONSTRAINT "catalogs_workspace_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "catalogs" ADD CONSTRAINT "catalogs_parent_fk" FOREIGN KEY ("tenant_id","parent_id") REFERENCES "public"."catalogs"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collaboration_updates" ADD CONSTRAINT "collaboration_updates_generation_fk" FOREIGN KEY ("document_id","generation_id") REFERENCES "public"."document_generations"("document_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_favorites" ADD CONSTRAINT "document_favorites_tenant_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_generations" ADD CONSTRAINT "document_generations_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_migration_snapshots" ADD CONSTRAINT "document_migration_snapshots_tenant_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_recents" ADD CONSTRAINT "document_recents_tenant_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_shares" ADD CONSTRAINT "document_shares_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_tenant_document_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_generation_fk" FOREIGN KEY ("document_id","generation_id") REFERENCES "public"."document_generations"("document_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_workspace_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_catalog_fk" FOREIGN KEY ("tenant_id","catalog_id") REFERENCES "public"."catalogs"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_site_documents" ADD CONSTRAINT "qa_site_documents_source_fk" FOREIGN KEY ("tenant_id","source_id","workspace_id") REFERENCES "public"."qa_site_sources"("tenant_id","id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_site_documents" ADD CONSTRAINT "qa_site_documents_document_fk" FOREIGN KEY ("tenant_id","workspace_id","document_id") REFERENCES "public"."documents"("tenant_id","workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_site_sources" ADD CONSTRAINT "qa_site_sources_site_fk" FOREIGN KEY ("tenant_id","site_id") REFERENCES "public"."qa_sites"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_site_sources" ADD CONSTRAINT "qa_site_sources_workspace_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_sites" ADD CONSTRAINT "qa_sites_owner_workspace_fk" FOREIGN KEY ("tenant_id","owner_workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_acl" ADD CONSTRAINT "resource_acl_tenant_id_workspace_id_workspaces_tenant_id_id_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_acl" ADD CONSTRAINT "resource_acl_tenant_id_catalog_id_catalogs_tenant_id_id_fk" FOREIGN KEY ("tenant_id","catalog_id") REFERENCES "public"."catalogs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_acl" ADD CONSTRAINT "resource_acl_tenant_id_document_id_documents_tenant_id_id_fk" FOREIGN KEY ("tenant_id","document_id") REFERENCES "public"."documents"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resource_acl" ADD CONSTRAINT "resource_acl_tenant_id_document_id_source_share_id_document_shares_tenant_id_document_id_id_fk" FOREIGN KEY ("tenant_id","document_id","source_share_id") REFERENCES "public"."document_shares"("tenant_id","document_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_tenant_id_workspace_id_workspaces_tenant_id_id_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_workspace_fk" FOREIGN KEY ("tenant_id","workspace_id") REFERENCES "public"."workspaces"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_image_jobs" ADD CONSTRAINT "ai_image_jobs_run_fk" FOREIGN KEY ("tenant_id","conversation_id","run_id") REFERENCES "public"."ai_runs"("tenant_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_sessions" ADD CONSTRAINT "ai_sessions_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."ai_conversations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_artifacts_producer_result_uq" ON "ai_artifacts" USING btree ("tenant_id","run_id","producer_call_id","result_index");--> statement-breakpoint
CREATE INDEX "ai_artifacts_conversation_kind_idx" ON "ai_artifacts" USING btree ("tenant_id","conversation_id","kind","state");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_conversations_identity_creation_uq" ON "ai_conversations" USING btree ("tenant_id","identity_id",coalesce("site_id", ''),"creation_key") WHERE "ai_conversations"."creation_key" is not null and "ai_conversations"."identity_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_conversations_visitor_creation_uq" ON "ai_conversations" USING btree ("tenant_id","visitor_id","site_id","creation_key") WHERE "ai_conversations"."creation_key" is not null and "ai_conversations"."visitor_id" is not null;--> statement-breakpoint
CREATE INDEX "ai_conversations_identity_recent_idx" ON "ai_conversations" USING btree ("tenant_id","identity_id","created_at","id");--> statement-breakpoint
CREATE INDEX "ai_conversations_site_idx" ON "ai_conversations" USING btree ("tenant_id","site_id","created_at","id");--> statement-breakpoint
CREATE INDEX "ai_conversations_expires_idx" ON "ai_conversations" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_messages_client_id_uq" ON "ai_messages" USING btree ("tenant_id","conversation_id","client_message_id") WHERE "ai_messages"."client_message_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_messages_run_user_uq" ON "ai_messages" USING btree ("tenant_id","conversation_id","run_id") WHERE "ai_messages"."role" = 'user';--> statement-breakpoint
CREATE UNIQUE INDEX "ai_messages_run_assistant_uq" ON "ai_messages" USING btree ("tenant_id","conversation_id","run_id") WHERE "ai_messages"."role" = 'assistant';--> statement-breakpoint
CREATE INDEX "ai_messages_conversation_page_idx" ON "ai_messages" USING btree ("tenant_id","conversation_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_runs_tenant_conversation_id_uq" ON "ai_runs" USING btree ("tenant_id","conversation_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_runs_idempotency_uq" ON "ai_runs" USING btree ("tenant_id","conversation_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_runs_conversation_active_uq" ON "ai_runs" USING btree ("tenant_id","conversation_id") WHERE "ai_runs"."status" in ('running','waiting-approval');--> statement-breakpoint
CREATE INDEX "ai_runs_conversation_recent_idx" ON "ai_runs" USING btree ("tenant_id","conversation_id","created_at","id");--> statement-breakpoint
CREATE INDEX "ai_runs_expiry_idx" ON "ai_runs" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "ai_runs_lease_idx" ON "ai_runs" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "api_idempotency_records_expiry_idx" ON "api_idempotency_records" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "asset_references_asset_idx" ON "asset_references" USING btree ("tenant_id","asset_id");--> statement-breakpoint
CREATE INDEX "asset_references_generation_seq_idx" ON "asset_references" USING btree ("tenant_id","document_id","generation_id","durable_seq");--> statement-breakpoint
CREATE UNIQUE INDEX "assets_tenant_document_id_uq" ON "assets" USING btree ("tenant_id","document_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "assets_object_key_uq" ON "assets" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "assets_upload_cleanup_idx" ON "assets" USING btree ("status","upload_expires_at");--> statement-breakpoint
CREATE INDEX "authorization_events_workspace_idx" ON "authorization_events" USING btree ("tenant_id","workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "catalogs_workspace_root_uq" ON "catalogs" USING btree ("tenant_id","workspace_id") WHERE "catalogs"."parent_id" is null;--> statement-breakpoint
CREATE INDEX "catalogs_workspace_parent_idx" ON "catalogs" USING btree ("tenant_id","workspace_id","parent_id","position","id");--> statement-breakpoint
CREATE UNIQUE INDEX "collaboration_updates_generation_hash_uq" ON "collaboration_updates" USING btree ("generation_id","update_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "collaboration_updates_generation_source_hash_uq" ON "collaboration_updates" USING btree ("generation_id","source_update_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "collaboration_updates_generation_seq_uq" ON "collaboration_updates" USING btree ("generation_id","durable_seq");--> statement-breakpoint
CREATE INDEX "collaboration_updates_document_generation_seq_idx" ON "collaboration_updates" USING btree ("document_id","generation_id","durable_seq");--> statement-breakpoint
CREATE INDEX "document_audit_events_tenant_created_idx" ON "document_audit_events" USING btree ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "document_audit_events_request_idx" ON "document_audit_events" USING btree ("tenant_id","request_id","created_at","id");--> statement-breakpoint
CREATE INDEX "document_audit_events_resource_created_idx" ON "document_audit_events" USING btree ("tenant_id","resource_id","created_at","id");--> statement-breakpoint
CREATE INDEX "document_comments_document_idx" ON "document_comments" USING btree ("tenant_id","document_id","created_at","id");--> statement-breakpoint
CREATE INDEX "document_favorites_identity_created_idx" ON "document_favorites" USING btree ("tenant_id","identity_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_generations_document_id_id_uq" ON "document_generations" USING btree ("document_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_generations_one_active_per_document_uq" ON "document_generations" USING btree ("document_id") WHERE "document_generations"."status" = 'active';--> statement-breakpoint
CREATE INDEX "document_generations_document_created_idx" ON "document_generations" USING btree ("document_id","created_at");--> statement-breakpoint
CREATE INDEX "document_indexes_ready_idx" ON "document_indexes" USING btree ("available_at","lease_until");--> statement-breakpoint
CREATE INDEX "document_migration_snapshots_document_created_idx" ON "document_migration_snapshots" USING btree ("tenant_id","document_id","created_at");--> statement-breakpoint
CREATE INDEX "document_recents_identity_opened_idx" ON "document_recents" USING btree ("tenant_id","identity_id","last_opened_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_shares_resource_uq" ON "document_shares" USING btree ("tenant_id","document_id","id");--> statement-breakpoint
CREATE INDEX "document_shares_document_created_idx" ON "document_shares" USING btree ("tenant_id","document_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "document_versions_document_name_uq" ON "document_versions" USING btree ("document_id","name");--> statement-breakpoint
CREATE INDEX "document_versions_document_created_idx" ON "document_versions" USING btree ("tenant_id","document_id","created_at");--> statement-breakpoint
CREATE INDEX "document_versions_generation_kind_created_idx" ON "document_versions" USING btree ("tenant_id","document_id","generation_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "documents_catalog_idx" ON "documents" USING btree ("tenant_id","workspace_id","catalog_id","position","id");--> statement-breakpoint
CREATE INDEX "documents_workspace_access_idx" ON "documents" USING btree ("tenant_id","workspace_id","access_mode");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_tenant_id_id_uq" ON "documents" USING btree ("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_tenant_workspace_id_uq" ON "documents" USING btree ("tenant_id","workspace_id","id");--> statement-breakpoint
CREATE INDEX "documents_tenant_created_idx" ON "documents" USING btree ("tenant_id","created_at","id");--> statement-breakpoint
CREATE INDEX "knowledge_preset_installations_document_idx" ON "knowledge_preset_installations" USING btree ("tenant_id","document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_recipient_event_uq" ON "notifications" USING btree ("tenant_id","recipient_id","event_key");--> statement-breakpoint
CREATE INDEX "notifications_recipient_created_idx" ON "notifications" USING btree ("tenant_id","recipient_id","created_at","id");--> statement-breakpoint
CREATE INDEX "notifications_unread_idx" ON "notifications" USING btree ("tenant_id","recipient_id") WHERE "notifications"."read_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "qa_site_documents_source_document_uq" ON "qa_site_documents" USING btree ("tenant_id","source_id","document_id");--> statement-breakpoint
CREATE INDEX "qa_site_documents_document_idx" ON "qa_site_documents" USING btree ("tenant_id","document_id");--> statement-breakpoint
CREATE INDEX "qa_site_documents_workspace_idx" ON "qa_site_documents" USING btree ("tenant_id","workspace_id","state");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_site_sources_site_workspace_uq" ON "qa_site_sources" USING btree ("tenant_id","site_id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_site_sources_tenant_id_workspace_uq" ON "qa_site_sources" USING btree ("tenant_id","id","workspace_id");--> statement-breakpoint
CREATE INDEX "qa_site_sources_workspace_idx" ON "qa_site_sources" USING btree ("tenant_id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_sites_slug_uq" ON "qa_sites" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_sites_id_uq" ON "qa_sites" USING btree ("id");--> statement-breakpoint
CREATE INDEX "qa_sites_tenant_idx" ON "qa_sites" USING btree ("tenant_id","owner_workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_acl_workspace_subject_uq" ON "resource_acl" USING btree ("tenant_id","workspace_id","identity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_acl_catalog_subject_role_uq" ON "resource_acl" USING btree ("tenant_id","catalog_id","identity_id","role");--> statement-breakpoint
CREATE UNIQUE INDEX "resource_acl_document_subject_role_uq" ON "resource_acl" USING btree ("tenant_id","document_id","identity_id","role") WHERE "resource_acl"."source_share_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "resource_acl_document_source_role_uq" ON "resource_acl" USING btree ("tenant_id","document_id","identity_id","role","source_share_id");--> statement-breakpoint
CREATE INDEX "resource_acl_subject_idx" ON "resource_acl" USING btree ("tenant_id","identity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_invitations_token_uq" ON "workspace_invitations" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "workspace_invitations_workspace_idx" ON "workspace_invitations" USING btree ("tenant_id","workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_image_jobs_run_tool_uq" ON "ai_image_jobs" USING btree ("tenant_id","run_id","tool_call_id");--> statement-breakpoint
CREATE INDEX "ai_image_jobs_conversation_idx" ON "ai_image_jobs" USING btree ("tenant_id","conversation_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_sessions_conversation_revision_uq" ON "ai_sessions" USING btree ("tenant_id","conversation_id","context_revision");