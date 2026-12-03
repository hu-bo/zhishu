-- Authorization and identity lifecycle hooks are not generated from the Drizzle table schema.
CREATE OR REPLACE FUNCTION record_authorization_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior jsonb; current_row jsonb; row_data jsonb; space_id text; old_space_id text; doc_id text;
BEGIN
  -- Generations own body and checkpoint data; permission events carry lifecycle facts only.
  IF TG_TABLE_NAME = 'document_generations' THEN
    IF TG_OP <> 'INSERT' THEN prior := jsonb_build_object('id', OLD.id, 'document_id', OLD.document_id, 'status', OLD.status); END IF;
    IF TG_OP <> 'DELETE' THEN current_row := jsonb_build_object('id', NEW.id, 'document_id', NEW.document_id, 'status', NEW.status); END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN prior := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN current_row := to_jsonb(NEW); END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND prior = current_row THEN RETURN NEW; END IF;
  row_data := coalesce(current_row, prior);
  space_id := row_data->>'workspace_id'; doc_id := row_data->>'document_id';
  IF TG_TABLE_NAME = 'workspaces' THEN
    space_id := row_data->>'id';
    IF TG_OP = 'UPDATE' AND (prior->'owner_user_id',prior->'offline_cache_allowed',prior->'kind',prior->'created_by') IS NOT DISTINCT FROM (current_row->'owner_user_id',current_row->'offline_cache_allowed',current_row->'kind',current_row->'created_by') THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'documents' THEN
    doc_id := row_data->>'id'; old_space_id := prior->>'workspace_id';
    IF TG_OP = 'UPDATE' AND (prior->'access_mode',prior->'workspace_id',prior->'catalog_id',prior->'status') IS NOT DISTINCT FROM (current_row->'access_mode',current_row->'workspace_id',current_row->'catalog_id',current_row->'status') THEN RETURN NEW; END IF;
    IF TG_OP = 'DELETE' THEN
      prior := prior || jsonb_build_object('generationIds', (SELECT jsonb_agg(id) FROM document_generations WHERE document_id = doc_id));
    END IF;
  ELSIF TG_TABLE_NAME = 'document_generations' THEN
    SELECT workspace_id INTO space_id FROM documents WHERE id = doc_id;
    IF prior->'status' IS NOT DISTINCT FROM current_row->'status' THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'catalogs' THEN
    old_space_id := prior->>'workspace_id';
    IF TG_OP = 'UPDATE' AND (prior->'access_mode',prior->'workspace_id',prior->'parent_id') IS NOT DISTINCT FROM (current_row->'access_mode',current_row->'workspace_id',current_row->'parent_id') THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'resource_acl' THEN
    IF space_id IS NULL AND row_data->>'catalog_id' IS NOT NULL THEN SELECT workspace_id INTO space_id FROM catalogs WHERE id = row_data->>'catalog_id'; END IF;
    IF space_id IS NULL THEN SELECT workspace_id INTO space_id FROM documents WHERE id = doc_id; END IF;
  ELSIF TG_TABLE_NAME = 'document_shares' THEN
    SELECT workspace_id INTO space_id FROM documents WHERE id = doc_id;
    IF TG_OP = 'UPDATE' AND (prior->'revoked_at',prior->'expires_at',prior->'permission',prior->'kind') IS NOT DISTINCT FROM (current_row->'revoked_at',current_row->'expires_at',current_row->'permission',current_row->'kind') THEN RETURN NEW; END IF;
  END IF;
  IF space_id IS NULL THEN RETURN coalesce(NEW,OLD); END IF;
  PERFORM pg_advisory_xact_lock(718270, 1);
  UPDATE workspaces SET authorization_revision = authorization_revision + 1 WHERE id IN (space_id, old_space_id);
  -- Never copy document content/titles into the permission audit stream.
  IF TG_TABLE_NAME = 'documents' THEN prior := prior - 'title' - 'tags' - 'icon'; current_row := current_row - 'title' - 'tags' - 'icon'; END IF;
  INSERT INTO authorization_events (workspace_id,document_id,actor_id,operation,"before","after")
    VALUES (space_id,doc_id,nullif(current_setting('zhishu.actor_id',true),'')::integer,TG_TABLE_NAME || '.' || lower(TG_OP),prior,current_row);
  IF old_space_id IS NOT NULL AND old_space_id <> space_id THEN
    INSERT INTO authorization_events (workspace_id,document_id,actor_id,operation,"before","after")
      VALUES (old_space_id,doc_id,nullif(current_setting('zhishu.actor_id',true),'')::integer,TG_TABLE_NAME || '.moved-out',prior,current_row);
  END IF;
  RETURN coalesce(NEW,OLD);
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS resource_acl_authorization ON resource_acl;--> statement-breakpoint
CREATE TRIGGER resource_acl_authorization AFTER INSERT OR UPDATE OR DELETE ON resource_acl FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS role_permissions_authorization ON role_permissions;--> statement-breakpoint
CREATE TRIGGER role_permissions_authorization AFTER INSERT OR UPDATE OR DELETE ON role_permissions FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS shares_authorization ON document_shares;--> statement-breakpoint
CREATE TRIGGER shares_authorization AFTER INSERT OR UPDATE OR DELETE ON document_shares FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS documents_authorization ON documents;--> statement-breakpoint
CREATE TRIGGER documents_authorization AFTER UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS documents_delete_authorization ON documents;--> statement-breakpoint
CREATE TRIGGER documents_delete_authorization BEFORE DELETE ON documents FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS generations_authorization ON document_generations;--> statement-breakpoint
CREATE TRIGGER generations_authorization AFTER UPDATE OF status ON document_generations FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS catalogs_authorization ON catalogs;--> statement-breakpoint
CREATE TRIGGER catalogs_authorization AFTER UPDATE OR DELETE ON catalogs FOR EACH ROW EXECUTE FUNCTION record_authorization_change();--> statement-breakpoint
DROP TRIGGER IF EXISTS workspaces_authorization ON workspaces;--> statement-breakpoint
CREATE TRIGGER workspaces_authorization AFTER UPDATE ON workspaces FOR EACH ROW EXECUTE FUNCTION record_authorization_change();

--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_identity_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(718270, 1);
  UPDATE workspaces SET authorization_revision = authorization_revision + 1
;
  INSERT INTO authorization_events(workspace_id, operation, before, after)
    SELECT id, 'identity_profiles.lifecycle',
      jsonb_build_object('userId', NEW.id, 'active', OLD.active),
      jsonb_build_object('userId', NEW.id, 'active', NEW.active)
    FROM workspaces;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS identity_lifecycle ON identity_profiles;--> statement-breakpoint
CREATE TRIGGER identity_lifecycle AFTER UPDATE OF active ON identity_profiles
  FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active)
  EXECUTE FUNCTION record_identity_lifecycle();
