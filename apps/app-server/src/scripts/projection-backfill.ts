import "../environment.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Y from "yjs";
import { createPool } from "../../database/index.js";
import { projectDocumentContent } from "../modules/collaboration/hocuspocus.server.js";

// Offline repair works both before and after the content-table merge. All API
// instances and workers must be stopped; every generation, including retired ones,
// is rebuilt from authoritative Yjs state rather than trusting an outbox payload.
assert.ok(
  process.argv.includes("--offline"),
  "Stop API instances/workers, back up the database, then pass --offline",
);
const databaseUrl = process.env.DATABASE_URL;
assert.ok(databaseUrl, "DATABASE_URL is required");
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(new URL(databaseUrl).hostname),
  "Only loopback maintenance databases are accepted",
);
const pool = createPool({ connectionString: databaseUrl, max: 1 });
const client = await pool.connect();
let rebuilt = 0;
try {
  const {
    rows: [schema],
  } = await client.query<{ legacy: boolean }>(
    "select to_regclass('document_projection_snapshots') is not null as legacy",
  );
  assert.ok(schema);
  let afterId = "";
  while (true) {
    const { rows } = await client.query<{ id: string; document_id: string }>(
      "select id, document_id from document_generations where id > $1 order by id limit 100",
      [afterId],
    );
    if (!rows.length) break;
    for (const row of rows) {
      await client.query("begin");
      const ydoc = new Y.Doc();
      try {
        const {
          rows: [document],
        } = await client.query<{ tenant_id: string }>(
          "select tenant_id from documents where id=$1 for update",
          [row.document_id],
        );
        assert.ok(document, "Generation has no owning document");
        const {
          rows: [generation],
        } = await client.query<{ durable_seq: string }>(
          "select durable_seq from document_generations where id=$1 for update",
          [row.id],
        );
        assert.ok(generation);
        const targetSeq = Number(generation.durable_seq);
        assert.ok(Number.isSafeInteger(targetSeq) && targetSeq >= 0, "Unsafe durable sequence");
        const checkpointSql = schema.legacy
          ? "select durable_seq as seq, state_bytes as bytes, state_hash as hash from document_generation_checkpoints where document_id=$1 and generation_id=$2"
          : "select checkpoint_seq as seq, checkpoint_state_bytes as bytes, checkpoint_state_hash as hash from document_generations where document_id=$1 and id=$2";
        const {
          rows: [checkpoint],
        } = await client.query<{ seq: string | null; bytes: Buffer | null; hash: string | null }>(
          checkpointSql,
          [row.document_id, row.id],
        );
        let appliedSeq = 0;
        if (checkpoint?.bytes) {
          appliedSeq = Number(checkpoint.seq);
          assert.ok(
            Number.isSafeInteger(appliedSeq) && appliedSeq >= 0 && appliedSeq <= targetSeq,
            "Invalid checkpoint sequence",
          );
          assert.equal(
            createHash("sha256").update(checkpoint.bytes).digest("hex"),
            checkpoint.hash,
            "Checkpoint checksum mismatch",
          );
          Y.applyUpdate(ydoc, checkpoint.bytes);
        }
        while (appliedSeq < targetSeq) {
          const updates = await client.query<{ durable_seq: string; update_bytes: Buffer | null }>(
            "select durable_seq, update_bytes from collaboration_updates where document_id=$1 and generation_id=$2 and durable_seq > $3 and durable_seq <= $4 order by durable_seq limit 16",
            [row.document_id, row.id, appliedSeq, targetSeq],
          );
          assert.ok(updates.rows.length, "Incomplete Yjs update history");
          for (const update of updates.rows) {
            assert.equal(
              Number(update.durable_seq),
              appliedSeq + 1,
              "Noncontiguous Yjs update history",
            );
            assert.ok(update.update_bytes, "Compacted update has no covering checkpoint");
            Y.applyUpdate(ydoc, update.update_bytes);
            appliedSeq++;
          }
        }
        const content = JSON.stringify(projectDocumentContent(ydoc));
        if (schema.legacy) {
          await client.query(
            `insert into document_projection_snapshots
            (tenant_id, document_id, generation_id, durable_seq, snapshot_revision, content)
            values ($1,$2,$3,$4,1,$5::jsonb)
            on conflict (tenant_id, document_id, generation_id) do update set
              durable_seq=excluded.durable_seq, content=excluded.content,
              snapshot_revision=document_projection_snapshots.snapshot_revision+1, projected_at=now()`,
            [document.tenant_id, row.document_id, row.id, targetSeq, content],
          );
        } else {
          await client.query(
            "update document_generations set content=$1::jsonb, projected_at=now() where id=$2",
            [content, row.id],
          );
        }
        await client.query("commit");
        rebuilt++;
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally {
        ydoc.destroy();
      }
      afterId = row.id;
    }
  }
  console.log(JSON.stringify({ rebuilt }));
} finally {
  client.release();
  await pool.end();
}
