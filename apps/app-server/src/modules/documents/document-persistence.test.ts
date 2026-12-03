import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { initializeTestSchema } from "../../../database/test-schema.js";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq } from "drizzle-orm";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { createEditorSchema } from "@zhishu/editor-core/schema";
import {
  CALLOUT_DOCUMENT_SCHEMA_VERSION,
  CURRENT_DOCUMENT_SCHEMA_VERSION,
  MENTION_DOCUMENT_SCHEMA_VERSION,
  validateDocumentContentForSchemaVersion,
  type DocumentContent,
} from "@zhishu/document-contracts";
import type { Database } from "../../../database/index.js";
import * as schema from "../../../database/schema/index.js";
import { loadConfig } from "../../config.js";
import { stableJsonStringify } from "../../shared/stable-json.js";
import { rememberIdentities } from "../identity/identity-directory.js";
import {
  createCollaborationStateFromContent,
  readDocumentContent,
} from "../collaboration/document-state.js";
import {
  applyStructuredOperation,
  readStoredStructureState,
  sameDocumentContent,
} from "../collaboration/structure-operations.js";
import { collectAssetReferences, inspectDocumentContent } from "./document-content.js";
import { createDocumentService } from "./index.js";

const content: DocumentContent = {
  type: "doc",
  content: [
    {
      type: "paragraph",
      attrs: { blockId: "block_paragraph1" },
      content: [{ type: "text", text: "知书🙂" }],
    },
  ],
};

test("LaTeX nodes round-trip through collaborative state and require schema v7", () => {
  const formulas: DocumentContent = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "block_with_formula" },
        content: [
          { type: "text", text: "面积 " },
          { type: "inlineMath", attrs: { latex: "A=\\pi r^2" } },
        ],
      },
      { type: "blockMath", attrs: { blockId: "block_formula", latex: "\\frac{a}{b}" } },
    ],
  };
  assert.equal(
    validateDocumentContentForSchemaVersion(formulas, MENTION_DOCUMENT_SCHEMA_VERSION).success,
    false,
  );
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, createCollaborationStateFromContent(formulas));
    assert.deepEqual(readDocumentContent(document), formulas);
    assert.deepEqual(readStoredStructureState(document)?.content, formulas);
  } finally {
    document.destroy();
  }
});

test("inserting a block formula preserves its empty continuation paragraph in the structure projection", () => {
  const initial: DocumentContent = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "block_trigger" },
        content: [{ type: "text", text: "/latex" }],
      },
    ],
  };
  const document = new Y.Doc();
  try {
    Y.applyUpdate(document, createCollaborationStateFromContent(initial));
    const state = readStoredStructureState(document);
    assert.ok(state);
    const applied = applyStructuredOperation(state, {
      requestHash: "test-formula",
      baseRevision: state.revision,
      documentId: "doc_formula",
      generationId: "gen_formula",
      batch: {
        origin: "user",
        documentId: "doc_formula",
        generationId: "gen_formula",
        operationId: "op_formula",
        operations: [
          {
            type: "replace-block",
            targetBlockId: "block_trigger",
            block: { type: "blockMath", attrs: { blockId: "block_trigger", latex: "x^2" } },
          },
          {
            type: "insert-block",
            parentBlockId: null,
            afterBlockId: "block_trigger",
            block: { type: "paragraph", attrs: { blockId: "block_continuation" } },
          },
        ],
      },
    });
    assert.equal(applied.result.status, "accepted");
    prosemirrorJSONToYXmlFragment(
      createEditorSchema({ collaborative: true }),
      applied.state.content,
      document.getXmlFragment("content"),
    );
    const body = readDocumentContent(document) as DocumentContent;
    assert.deepEqual(body.content[1], {
      type: "paragraph",
      attrs: { blockId: "block_continuation" },
      content: [],
    });
    assert.ok(sameDocumentContent(body, applied.state.content));
  } finally {
    document.destroy();
  }
});

test("content inspection preserves ordered diagnostics, reverse durable references and fingerprints", () => {
  const withAssets = {
    type: "doc",
    content: [
      content.content[0],
      {
        type: "callout",
        attrs: { blockId: "outer" },
        content: [
          {
            type: "image",
            attrs: { blockId: "image", assetId: "asset_image", mediaType: "image/png" },
          },
          {
            type: "pdfAttachment",
            attrs: { blockId: "pdf", assetId: "asset_pdf", mediaType: "application/pdf" },
          },
        ],
      },
      { type: "image", attrs: { blockId: "invalid" } },
    ],
  } as DocumentContent;
  assert.equal(inspectDocumentContent(withAssets).blockCount, 5);
  assert.deepEqual(inspectDocumentContent(withAssets).assetPaths, [
    "$/content/1/content/0/attrs",
    "$/content/1/content/1/attrs",
    "$/content/2/attrs",
  ]);
  assert.deepEqual(
    collectAssetReferences(withAssets).map(({ blockId }) => blockId),
    ["pdf", "image"],
  );
  assert.equal(
    stableJsonStringify({ b: 2, a: [{ d: 4, c: 3 }] }),
    stableJsonStringify({ a: [{ c: 3, d: 4 }], b: 2 }),
  );
  assert.notEqual(stableJsonStringify([1, 2]), stableJsonStringify([2, 1]));
  assert.deepEqual(inspectDocumentContent([null, { type: "image", attrs: null }]).assetPaths, [
    "$/1/attrs",
  ]);
  const mention = (attrs: unknown) => ({
    type: "doc",
    content: [
      {
        type: "paragraph",
        attrs: { blockId: "block_mention" },
        content: [{ type: "mention", attrs }],
      },
    ],
  });
  assert.equal(
    validateDocumentContentForSchemaVersion(
      mention({ userId: 1, label: "成员" }),
      CURRENT_DOCUMENT_SCHEMA_VERSION,
    ).success,
    true,
  );
  assert.equal(
    validateDocumentContentForSchemaVersion(
      mention({ identityId: "company/member", label: "成员" }),
      CURRENT_DOCUMENT_SCHEMA_VERSION,
    ).success,
    false,
  );
  assert.equal(
    validateDocumentContentForSchemaVersion(
      mention({ userId: "1", label: "成员" }),
      CURRENT_DOCUMENT_SCHEMA_VERSION,
    ).success,
    false,
  );
});

test(
  "document services preserve content through schema migration and version restoration",
  { timeout: 120_000 },
  async (t) => {
    const memory = new PGlite();
    try {
      await initializeTestSchema((statement) => memory.exec(statement));
      const db = drizzle(memory, { schema }) as unknown as Database;
      const [principal, other] = await rememberIdentities(db, [
        {
          identityId: "owner",
          username: "owner",
          displayName: "Owner",
          email: "owner@example.test",
          active: true,
          globalRoles: [],
        },
        {
          identityId: "other",
          username: "other",
          displayName: "Other",
          email: "other@example.test",
          active: true,
          globalRoles: [],
        },
      ]);
      assert.ok(principal && other);
      const revoked: string[] = [];
      const service = createDocumentService(
        db,
        loadConfig({
          NODE_ENV: "test",
          AUTH_MODE: "external",
          DATABASE_URL: "postgresql://unused/test",
          LOG_LEVEL: "silent",
        }),
        { revokeDocumentSessions: (_documentId, generationId) => revoked.push(generationId) },
      );
      const create = async () => {
        const result = await service.importJson(principal, {
          format: "zhishu.document",
          formatVersion: 1,
          title: "Persistence",
          schemaVersion: CURRENT_DOCUMENT_SCHEMA_VERSION,
          extensions: [],
          content,
        });
        assert.equal(result.status, "completed");
        if (result.status !== "completed") throw new Error("Document import failed");
        return result.document;
      };

      await t.test(
        "opening a legacy document migrates its content and revokes the old generation",
        async () => {
          const original = await create();
          // Model a document stored before the current schema was introduced.
          await db
            .update(schema.documentGenerations)
            .set({ schemaVersion: CALLOUT_DOCUMENT_SCHEMA_VERSION })
            .where(eq(schema.documentGenerations.id, original.generationId));
          const session = await service.createCollaborationSession(principal, original.id, {
            schemaVersion: CURRENT_DOCUMENT_SCHEMA_VERSION,
            extensions: [],
          });
          assert.notEqual(session.generationId, original.generationId);
          assert.equal(session.schemaVersion, CURRENT_DOCUMENT_SCHEMA_VERSION);
          assert.deepEqual(revoked, [original.generationId]);
          const stored = await service.getContent(principal, original.id);
          assert.equal(stored.generationId, session.generationId);
          assert.ok(sameDocumentContent(stored.content, content));
          const version = await service.createVersion(principal, original.id, {
            name: "Migrated",
            expectedGenerationId: session.generationId,
            expectedDurableSeq: stored.durableSeq,
          });
          const replayed = await service.getVersionContent(principal, original.id, version.id);
          assert.ok(sameDocumentContent(replayed.content, content));
        },
      );

      await t.test(
        "version restoration keeps historical content readable and rejects stale or corrupt history",
        async () => {
          const created = await create();
          const expected = {
            expectedGenerationId: created.generationId,
            expectedDurableSeq: created.durableSeq,
          };
          const version = await service.createVersion(principal, created.id, {
            name: "Checkpoint",
            ...expected,
          });
          assert.deepEqual(await service.listVersions(principal, created.id), [version]);
          assert.ok(
            sameDocumentContent(
              (await service.getVersionContent(principal, created.id, version.id)).content,
              content,
            ),
          );
          const restored = await service.restoreVersion(
            principal,
            created.id,
            version.id,
            expected,
          );
          assert.notEqual(restored.generationId, created.generationId);
          assert.ok(revoked.includes(created.generationId));
          const reopened = await service.getContent(principal, created.id);
          assert.equal(reopened.generationId, restored.generationId);
          assert.ok(sameDocumentContent(reopened.content, content));
          await assert.rejects(
            service.restoreVersion(principal, created.id, version.id, expected),
            { code: "CONFLICT" },
          );
          await assert.rejects(service.getContent(other, created.id), { code: "NOT_FOUND" });

          // Corrupt historical data must surface as a safe service error.
          const scope = and(
            eq(schema.documentGenerations.documentId, created.id),
            eq(schema.documentGenerations.id, created.generationId),
          );
          const bytes = createCollaborationStateFromContent(content);
          await db
            .update(schema.documentGenerations)
            .set({
              checkpointSeq: created.durableSeq,
              checkpointStateBytes: Buffer.from(bytes),
              checkpointStateHash: "corrupt",
              checkpointCreatedAt: new Date(),
            })
            .where(scope);
          await assert.rejects(service.getVersionContent(principal, created.id, version.id), {
            code: "CONFLICT",
          });
          await db
            .update(schema.documentGenerations)
            .set({
              checkpointStateHash: createHash("sha256").update(bytes).digest("hex"),
            })
            .where(scope);
          assert.ok(
            sameDocumentContent(
              (await service.getVersionContent(principal, created.id, version.id)).content,
              content,
            ),
          );
        },
      );
    } finally {
      await memory.close();
    }
  },
);
