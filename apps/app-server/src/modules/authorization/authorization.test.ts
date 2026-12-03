import { workspacesModule } from "../workspaces/index.js";
import { catalogsModule, createCatalogService } from "../catalogs/index.js";
import { knowledgeModule } from "../knowledge/index.js";
import { WorkspaceService } from "../workspaces/workspace.service.js";
import { DocumentRepository } from "../documents/document.repository.js";
import { ShareRepository } from "../documents/share.repository.js";
import { ShareService } from "../documents/share.service.js";
import { CURRENT_DOCUMENT_SCHEMA_VERSION } from "@zhishu/document-contracts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { initializeTestSchema } from "../../../database/test-schema.js";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as postgresDrizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { AuthorizationEventWorker } from "./authorization-events.js";
import { createServer } from "node:net";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { createCollaborationServer } from "../collaboration/hocuspocus.server.js";
import { registerIdentityGuard } from "../identity/index.js";
import { identityFromVerifiedIdentity } from "../identity/auth-service-authenticator.js";
import { rememberIdentities } from "../identity/identity-directory.js";
import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import type { Database } from "../../../database/index.js";
import * as schema from "../../../database/schema/index.js";
import { createDocumentService, documentsModule } from "../documents/index.js";
import { SessionInvalidator, loadDocumentAclKeys } from "./permissions.js";
import { registerErrorHandlers } from "../../plugins/errors.js";
import { loadConfig } from "../../config.js";
import type { Principal } from "../identity/identity.types.js";
import { authorizationModule } from "./index.js";
import {
  accessRoles,
  actionsForResource,
  defaultActions,
  permissionActions,
  policyEnforcer,
  resourceTypes,
} from "./policy.js";

test("Casbin denies unknown roles/actions and respects explicit policy snapshots without leaking grants", async () => {
  const engine = await policyEnforcer();
  for (const kind of resourceTypes)
    for (const role of ["owner", ...accessRoles, ...permissionActions, "unknown"])
      for (const action of permissionActions)
        assert.equal(
          await engine.enforce([role], kind, action),
          defaultActions(kind, role).includes(action),
          `${kind}/${role}/${action}`,
        );
  assert.equal(await engine.enforce([], "document", "read"), false);
  assert.equal(await engine.enforce(["admin"], "document", "unknown"), false);
  const customized = await policyEnforcer([
    { resourceType: "document", role: "editor", actions: ["read"] },
  ]);
  assert.equal(await customized.enforce(["editor"], "document", "write"), false);
  assert.equal(await engine.enforce(["editor"], "document", "write"), true);
});

test(
  "document and workspace services enforce roles, sharing and permission administration",
  { timeout: 120_000 },
  async (t) => {
    const testUrl = process.env.AUTHORIZATION_TEST_DATABASE_URL;
    if (
      testUrl &&
      (!/^\/zhishu_permission_test_[a-z0-9_]+$/.test(new URL(testUrl).pathname) ||
        !["127.0.0.1", "localhost"].includes(new URL(testUrl).hostname))
    )
      throw new Error("Authorization integration tests require an isolated local test database");
    const pool = testUrl ? new Pool({ connectionString: testUrl, max: 12 }) : undefined;
    const memory = pool ? undefined : new PGlite();
    const pg = {
      exec: async (query: string) => {
        if (memory) await memory.exec(query);
        else await pool!.query(query);
      },
      close: () => (memory ? memory.close() : pool!.end()),
    };
    const db = (pool
      ? postgresDrizzle(pool, { schema })
      : drizzle(memory!, { schema })) as unknown as Database;
    const app = Fastify({ logger: false });
    try {
      await initializeTestSchema((statement) => pg.exec(statement));
      const resolved = await rememberIdentities(
        db,
        ["owner", "admin", "editor", "viewer", "guest", "other"].map((identityId) => ({
          identityId,
          username: identityId,
          displayName: identityId,
          email: `${identityId}@example.test`,
          active: true,
          globalRoles: [],
        })),
      );
      const principals = new Map(resolved.map((principal) => [principal.identityId, principal]));
      const localUserId = (identityId: string) => {
        const principal = principals.get(identityId);
        if (!principal) throw new Error(`Missing fixture user: ${identityId}`);
        return principal.userId;
      };
      app.decorate("db", db);
      app.decorateRequest("principal", null);
      app.addHook("onRequest", async (request) => {
        request.principal = principals.get(request.headers.authorization ?? "") ?? null;
      });
      app.setValidatorCompiler(validatorCompiler);
      app.setSerializerCompiler(serializerCompiler);
      registerErrorHandlers(app);
      const revoked: string[] = [];
      let liveRoom: ReturnType<typeof createCollaborationServer> | undefined;
      const revoker = {
        revokeDocumentSessions(id: string, generationId: string, userId?: number) {
          revoked.push(id);
          liveRoom?.revokeDocumentSessions(id, generationId, userId);
        },
      };
      const config = loadConfig({
        NODE_ENV: "test",
        AUTH_MODE: "external",
        DATABASE_URL: "postgresql://unused/test",
        LOG_LEVEL: "silent",
      });
      const documentService = createDocumentService(db, config, revoker);
      const workspaceService = new WorkspaceService(db, new SessionInvalidator(db, revoker));
      const catalogService = createCatalogService(db, revoker);
      const shareService = new ShareService(
        new ShareRepository(db, new DocumentRepository(db)),
        catalogService,
        null,
        { accessUrlTtlSeconds: config.ASSET_ACCESS_URL_TTL_SECONDS },
      );
      const owner = principals.get("owner")!;
      await app.register(
        async (api) => {
          await authorizationModule(api, revoker);
          await workspacesModule(api, revoker);
          await catalogsModule(api, revoker);
          await knowledgeModule(api, revoker);
          await documentsModule(api, config, revoker, true);
        },
        { prefix: "/api" },
      );
      async function call(
        method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
        path: string,
        body?: object,
        identity = "owner",
        expected = 200,
      ) {
        const response = await app.inject({
          method,
          url: `/api${path}`,
          headers: { authorization: identity },
          ...(body ? { payload: body } : {}),
        });
        assert.equal(
          response.statusCode,
          expected,
          `${identity} ${method} ${path}: ${response.body}`,
        );
        return response;
      }
      await t.test(
        "concurrent authentication resolves one local user and never trusts supplied user IDs",
        async () => {
          const identity = identityFromVerifiedIdentity({
            identityId: "company/new-user",
            displayName: "新成员",
            active: true,
            roles: [],
          });
          const guarded = Fastify({ logger: false });
          guarded.decorate("db", db);
          registerIdentityGuard(guarded, {
            authenticate: () => ({ ...identity, userId: owner.userId }),
          });
          guarded.get("/me", async (request) => request.principal);
          try {
            const responses = await Promise.all(
              Array.from({ length: 6 }, () => guarded.inject({ method: "GET", url: "/me" })),
            );
            const users = responses.map((response) => {
              assert.equal(response.statusCode, 200);
              return response.json<Principal>();
            });
            assert.ok(Number.isInteger(users[0]!.userId) && users[0]!.userId > 0);
            assert.notEqual(users[0]!.userId, owner.userId);
            assert.equal(new Set(users.map((user) => user.userId)).size, 1);
            assert.ok(users.every((user) => user.identityId === identity.identityId));
            const [renamed] = await rememberIdentities(db, [
              { ...identity, displayName: "更新姓名" },
            ]);
            assert.equal(renamed?.userId, users[0]!.userId);
            assert.equal(renamed?.displayName, "更新姓名");
          } finally {
            await guarded.close();
          }
        },
      );
      await t.test(
        "first use gives each Casdoor identity a private document destination",
        async () => {
          const alice = "fresh/alice";
          const bob = "fresh/bob";
          for (const identityId of [alice, bob]) {
            const identity = identityFromVerifiedIdentity({
              identityId,
              displayName: identityId,
              roles: ["user"],
              active: true,
            });
            const [principal] = await rememberIdentities(db, [identity]);
            assert.ok(principal);
            principals.set(identityId, principal);
          }
          const list = async (identityId: string) =>
            (await call("GET", "/knowledge/workspaces", undefined, identityId)).json<
              { id: string; kind: string; personalOwnerId: number | null; rootCatalogId: string }[]
            >();
          const [firstList, created] = await Promise.all([
            list(alice),
            call("POST", "/documents/", { title: "第一篇文档" }, alice, 201),
          ]);
          assert.equal(firstList.length, 1);
          const personal = firstList[0]!;
          assert.equal(personal.kind, "personal");
          assert.equal(personal.personalOwnerId, localUserId(alice));
          const document = created.json<{
            id: string;
            workspaceId: string;
            catalogId: string;
            accessMode: string;
          }>();
          assert.equal(document.workspaceId, personal.id);
          assert.equal(document.catalogId, personal.rootCatalogId);
          assert.equal(document.accessMode, "personal");
          assert.deepEqual(await loadDocumentAclKeys(db, document.id), [
            `document:${document.id}`,
            `user:${localUserId(alice)}`,
          ]);
          assert.deepEqual(
            (await list(alice)).map((row) => row.id),
            [personal.id],
          );
          const [bobSpace] = await list(bob);
          assert.equal(bobSpace?.personalOwnerId, localUserId(bob));
          assert.notEqual(bobSpace?.id, personal.id);
          await call("GET", `/documents/${document.id}`, undefined, bob, 404);
          await call("POST", "/documents/", { workspaceId: personal.id }, bob, 404);

          const team = (
            await call(
              "POST",
              "/knowledge/workspaces",
              { name: "共享知识库", kind: "team" },
              alice,
              201,
            )
          ).json<{ id: string }>();
          await call("POST", "/documents/", { workspaceId: team.id }, bob, 404);
          const teamDocument = (
            await call("POST", "/documents/", { workspaceId: team.id }, alice, 201)
          ).json<{ id: string; workspaceId: string; accessMode: string }>();
          assert.equal(teamDocument.workspaceId, team.id);
          assert.equal(teamDocument.accessMode, "workspace-inherited");
        },
      );
      const space = (
        await call(
          "POST",
          "/knowledge/workspaces",
          { name: "权限空间", kind: "team" },
          "owner",
          201,
        )
      ).json<{ id: string; rootCatalogId: string }>();
      for (const role of accessRoles)
        await call("PUT", `/knowledge/workspaces/${space.id}/members/${localUserId(role)}`, {
          role,
          displayName: role,
        });
      const doc = (
        await call(
          "POST",
          "/documents",
          { title: "受保护文档", workspaceId: space.id },
          "owner",
          201,
        )
      ).json<{ id: string; metadataRevision: number }>();
      const path = `/documents/${doc.id}`;
      await call("PUT", `${path}/acl/2147483648`, { role: "viewer" }, "owner", 400);
      await t.test(
        "workspace and catalog receipts replay safely across operation, actor and tenant scopes",
        async () => {
          const key = "shared-create-receipt";
          async function create(url: string, payload: object, identity = "owner", expected = 201) {
            const response = await app.inject({
              method: "POST",
              url: `/api${url}`,
              headers: { authorization: identity, "idempotency-key": key },
              payload,
            });
            assert.equal(response.statusCode, expected, response.body);
            return response.json<{ id: string }>();
          }
          const input = { name: "幂等空间", kind: "team" };
          const created = await create("/knowledge/workspaces", input);
          assert.deepEqual(await create("/knowledge/workspaces", input), created);
          await create("/knowledge/workspaces", { ...input, name: "不同请求" }, "owner", 409);
          for (const identity of ["admin", "other"])
            assert.notEqual(
              (await create("/knowledge/workspaces", input, identity)).id,
              created.id,
            );

          const catalogs = `/knowledge/workspaces/${created.id}/catalogs`;
          const catalog = await create(catalogs, { name: "幂等目录" });
          assert.deepEqual(await create(catalogs, { name: "幂等目录" }), catalog);
          await create(catalogs, { name: "不同目录" }, "owner", 409);
          assert.equal(
            (await app.inject({ method: "GET", url: "/api/knowledge/workspaces" })).statusCode,
            401,
          );
        },
      );
      await t.test(
        "template copy and cross-workspace transfer require export and a current permission preview",
        async () => {
          const source = (
            await call(
              "POST",
              "/documents",
              { title: "数据搬运验收", workspaceId: space.id },
              "owner",
              201,
            )
          ).json<{ id: string; metadataRevision: number }>();
          await call("PUT", `/documents/${source.id}/acl/${localUserId("guest")}`, {
            actions: ["read"],
          });
          await call("POST", `/documents/${source.id}/copy`, {}, "guest", 404);
          const destination = (
            await call(
              "POST",
              "/knowledge/workspaces",
              { name: "搬运目标", kind: "team" },
              "owner",
              201,
            )
          ).json<{ id: string; rootCatalogId: string }>();
          const input = {
            workspaceId: destination.id,
            catalogId: destination.rootCatalogId,
            metadataRevision: source.metadataRevision,
          };
          await call("PATCH", `/knowledge/documents/${source.id}/location`, input, "owner", 409);
          const preview = (
            await call("POST", "/knowledge/transfer-preview", {
              kind: "document",
              resourceId: source.id,
              targetCatalogId: destination.rootCatalogId,
            })
          ).json<{ token: string; preservedDirectSubjectCount: number }>();
          assert.equal(preview.preservedDirectSubjectCount, 1);
          await call("PUT", `/documents/${source.id}/acl/${localUserId("guest")}`, {
            actions: ["read", "comment"],
          });
          await call(
            "PATCH",
            `/knowledge/documents/${source.id}/location`,
            { ...input, authorizationPreview: preview.token },
            "owner",
            409,
          );
          const refreshed = (
            await call("POST", "/knowledge/transfer-preview", {
              kind: "document",
              resourceId: source.id,
              targetCatalogId: destination.rootCatalogId,
            })
          ).json<{ token: string }>();
          await call("PATCH", `/knowledge/documents/${source.id}/location`, {
            ...input,
            authorizationPreview: refreshed.token,
          });
          await call("GET", `/documents/${source.id}`, undefined, "guest");
          const branch = (
            await call(
              "POST",
              `/knowledge/workspaces/${space.id}/catalogs`,
              { name: "子树搬运", parentId: space.rootCatalogId },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const child = (
            await call(
              "POST",
              `/knowledge/workspaces/${space.id}/catalogs`,
              { name: "嵌套目录", parentId: branch.id },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const nested = (
            await call(
              "POST",
              "/documents",
              { title: "子树文档", workspaceId: space.id, catalogId: child.id },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const transfer = {
            kind: "catalog",
            resourceId: branch.id,
            targetCatalogId: destination.rootCatalogId,
          };
          const links: string[] = [];
          for (const kind of ["invite", "access"] as const) {
            const link = (
              await call(
                "POST",
                `/documents/${nested.id}/shares`,
                {
                  kind,
                  permission: kind === "access" ? "edit" : "read",
                  expiresAt: new Date(Date.now() + 3600000).toISOString(),
                },
                "owner",
                201,
              )
            ).json<{ id: string }>();
            links.push(link.id);
            await call("POST", `/shares/${link.id}/join`, undefined, "guest");
          }
          await call(
            "PATCH",
            `/knowledge/catalogs/${branch.id}/location`,
            { parentId: destination.rootCatalogId },
            "owner",
            409,
          );
          const impact = (await call("POST", "/knowledge/transfer-preview", transfer)).json<{
            token: string;
            documentCount: number;
          }>();
          assert.equal(impact.documentCount, 1);
          await call("PATCH", `/knowledge/catalogs/${branch.id}/location`, {
            parentId: destination.rootCatalogId,
            authorizationPreview: impact.token,
          });
          assert.equal((await documentService.get(owner, nested.id)).workspaceId, destination.id);
          const moved = await catalogService.locate(owner, nested.id);
          assert.equal(moved.workspaceId, destination.id);
          assert.ok(moved.catalogPath.some((entry) => entry.id === child.id));
          const movedShares = await shareService.list(owner, nested.id);
          for (const id of links) assert.ok(movedShares.find((link) => link.id === id)?.revokedAt);
          assert.equal(
            (await documentService.get(principals.get("guest")!, nested.id)).canWrite,
            false,
          );
          assert.ok(await documentService.get(principals.get("guest")!, nested.id));
        },
      );
      if (pool) {
        const waitForBlocked = async (count: number) => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const result = await pool.query<{ count: number }>(
              "select count(*)::int as count from pg_stat_activity where datname=current_database() and wait_event='advisory'",
            );
            if ((result.rows[0]?.count ?? 0) >= count) return;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.fail("Expected concurrent PostgreSQL advisory lock waiters");
        };
        await t.test(
          "real multi-connection revoke wins before a queued join and member removal before a queued write",
          async () => {
            const link = (
              await call(
                "POST",
                `${path}/shares`,
                {
                  kind: "access",
                  permission: "edit",
                  expiresAt: new Date(Date.now() + 3600000).toISOString(),
                },
                "owner",
                201,
              )
            ).json<{ id: string }>();
            const blocker = await pool.connect();
            try {
              await blocker.query("begin");
              await blocker.query(
                "select pg_advisory_xact_lock(hashtextextended('knowledge-tree',718268))",
              );
              const revoke = call("DELETE", `${path}/shares/${link.id}`, undefined, "owner", 204);
              await waitForBlocked(1);
              const join = call("POST", `/shares/${link.id}/join`, undefined, "guest", 404);
              await waitForBlocked(2);
              await blocker.query("commit");
              await Promise.all([revoke, join]);
              const editable = (
                await call(
                  "POST",
                  "/documents",
                  { title: "并发成员撤权", workspaceId: space.id },
                  "editor",
                  201,
                )
              ).json<{ id: string; metadataRevision: number }>();
              await blocker.query("begin");
              await blocker.query(
                "select pg_advisory_xact_lock(hashtextextended('knowledge-tree',718268))",
              );
              const removal = workspaceService.removeMember(owner, space.id, localUserId("editor"));
              await waitForBlocked(1);
              const write = call(
                "PATCH",
                `/documents/${editable.id}`,
                { title: "不应提交", metadataRevision: editable.metadataRevision },
                "editor",
                404,
              );
              await waitForBlocked(2);
              await blocker.query("commit");
              await Promise.all([removal, write]);
              assert.equal((await documentService.get(owner, editable.id)).title, "并发成员撤权");
              await call(
                "PUT",
                `/knowledge/workspaces/${space.id}/members/${localUserId("editor")}`,
                {
                  role: "editor",
                  displayName: "editor",
                },
              );
            } finally {
              await blocker.query("rollback");
              blocker.release();
            }
          },
        );
        await t.test(
          "real WebSocket writes get durable acknowledgement, revoked and read-only writes do not",
          async () => {
            const port = await new Promise<number>((resolve, reject) => {
              const server = createServer();
              server.on("error", reject);
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                if (!address || typeof address === "string") throw new Error("Missing port");
                server.close(() => resolve(address.port));
              });
            });
            const config = loadConfig({
              NODE_ENV: "test",
              AUTH_MODE: "external",
              DATABASE_URL: testUrl!,
              LOG_LEVEL: "silent",
              COLLABORATION_PORT: String(port),
              COLLABORATION_HOST: "127.0.0.1",
            });
            liveRoom = createCollaborationServer(config, db, pool);
            await liveRoom.listen();
            const providers: HocuspocusProvider[] = [];
            const outbox = new AuthorizationEventWorker(db, liveRoom, () => undefined);
            await outbox.start();
            const payload = {
              type: "doc" as const,
              content: [
                {
                  type: "paragraph" as const,
                  attrs: { blockId: "block_permission_ws", align: "left" },
                  content: [{ type: "text" as const, text: "已授权的正文" }],
                },
              ],
            };
            try {
              const imported = (
                await call("POST", "/documents/import", {
                  format: "zhishu.document",
                  formatVersion: 1,
                  title: "真实协同验收",
                  schemaVersion: CURRENT_DOCUMENT_SCHEMA_VERSION,
                  extensions: [],
                  content: payload,
                })
              ).json<{ document: { id: string; generationId: string } }>();
              const created = imported.document;
              assert.ok(created, JSON.stringify(imported));
              await call("PUT", `/documents/${created.id}/acl/${localUserId("guest")}`, {
                role: "editor",
              });
              await call("PUT", `/documents/${created.id}/acl/${localUserId("viewer")}`, {
                role: "viewer",
              });
              const seq = async () => (await documentService.get(owner, created.id)).durableSeq;
              const connect = async (identity: string) => {
                const ticket = (
                  await call(
                    "POST",
                    `/documents/${created.id}/collaboration-session`,
                    {},
                    identity,
                    201,
                  )
                ).json<{ documentName: string; token: string }>();
                const doc = new Y.Doc();
                let provider: HocuspocusProvider;
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(
                    () => reject(new Error("WebSocket sync timed out")),
                    8000,
                  );
                  provider = new HocuspocusProvider({
                    url: `ws://127.0.0.1:${port}`,
                    name: ticket.documentName,
                    document: doc,
                    token: ticket.token,
                    onSynced: ({ state }) => {
                      if (state) {
                        clearTimeout(timer);
                        resolve();
                      }
                    },
                    onAuthenticationFailed: () => {
                      clearTimeout(timer);
                      reject(new Error("WebSocket auth failed"));
                    },
                  });
                  providers.push(provider);
                });
                return { doc, provider: provider! };
              };
              const writer = await connect("guest");
              let receipts = 0;
              const receiptHashes = new Set<string>();
              writer.provider.on("stateless", ({ payload }: { payload: string }) => {
                const message = JSON.parse(payload);
                if (message.type === "persisted") {
                  receipts++;
                  receiptHashes.add(message.updateHash);
                }
              });
              const initialSeq = await seq();
              const paragraph = writer.doc.getXmlFragment("content").get(0) as Y.XmlElement;
              const text = paragraph.get(0) as Y.XmlText;
              text.insert(text.length, " 合法追加");
              const deadline = Date.now() + 8000;
              while (((await seq()) <= initialSeq || receipts === 0) && Date.now() < deadline)
                await new Promise((resolve) => setTimeout(resolve, 25));
              assert.ok((await seq()) > initialSeq);
              assert.ok(receipts > 0, "A committed write must deliver a durable acknowledgement");
              // Defer the local disconnect so the worker must close the still-open connection.
              const deferredRevocation = createDocumentService(db, config, {
                revokeDocumentSessions: () => {},
              });
              await deferredRevocation.removeAcl(owner, created.id, localUserId("guest"));
              const before = await seq();
              let rejectedHash = "";
              writer.doc.once("update", (update: Uint8Array) => {
                rejectedHash = createHash("sha256").update(update).digest("hex");
              });
              text.insert(text.length, " 撤权后的写入");
              await outbox.poll();
              await new Promise((resolve) => setTimeout(resolve, 400));
              assert.equal(await seq(), before);
              assert.ok(rejectedHash);
              assert.equal(receiptHashes.has(rejectedHash), false);
              const reader = await connect("viewer");
              let readerReceipts = 0;
              reader.provider.on("stateless", ({ payload }: { payload: string }) => {
                if (JSON.parse(payload).type === "persisted") readerReceipts++;
              });
              const readerText = (reader.doc.getXmlFragment("content").get(0) as Y.XmlElement).get(
                0,
              ) as Y.XmlText;
              readerText.insert(readerText.length, " 只读伪造");
              await new Promise((resolve) => setTimeout(resolve, 400));
              assert.equal(await seq(), before);
              assert.equal(readerReceipts, 0);
            } finally {
              for (const provider of providers) provider.destroy();
              await outbox.stop();
              await liveRoom.close();
              liveRoom = undefined;
            }
          },
        );
      }
      await t.test(
        "access links retain separate sources, expire live, and never erase manual or invitation grants",
        async () => {
          const created = (
            await call(
              "POST",
              "/documents",
              { title: "分享来源验收", workspaceId: space.id },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const sourcePath = `/documents/${created.id}`;
          const expiry = new Date(Date.now() + 3600000).toISOString();
          const edit = (
            await call(
              "POST",
              `${sourcePath}/shares`,
              { kind: "access", permission: "edit", expiresAt: expiry },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const read = (
            await call(
              "POST",
              `${sourcePath}/shares`,
              { kind: "access", permission: "read", expiresAt: expiry },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          await call("POST", `/shares/${edit.id}/join`, undefined, "guest");
          await call("POST", `/shares/${read.id}/join`, undefined, "guest");
          await call("PUT", `${sourcePath}/acl/${localUserId("guest")}`, { actions: ["read"] });
          assert.equal(
            (await documentService.get(principals.get("guest")!, created.id)).canWrite,
            true,
          );
          await call("DELETE", `${sourcePath}/shares/${edit.id}`, undefined, "owner", 204);
          assert.equal(
            (await documentService.get(principals.get("guest")!, created.id)).canWrite,
            false,
          );
          assert.ok(await documentService.get(principals.get("guest")!, created.id));
          await db
            .update(schema.documentShares)
            .set({
              createdAt: new Date(Date.now() - 120000),
              expiresAt: new Date(Date.now() - 60000),
            })
            .where(eq(schema.documentShares.id, read.id));
          assert.ok(await documentService.get(principals.get("guest")!, created.id));
          await call(
            "DELETE",
            `${sourcePath}/acl/${localUserId("guest")}`,
            undefined,
            "owner",
            204,
          );
          await assert.rejects(documentService.get(principals.get("guest")!, created.id), {
            code: "NOT_FOUND",
          });
          const invited = (
            await call(
              "POST",
              `${sourcePath}/shares`,
              { kind: "invite", permission: "edit", expiresAt: expiry },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          await call("POST", `/shares/${invited.id}/join`, undefined, "guest");
          await call("DELETE", `${sourcePath}/shares/${invited.id}`, undefined, "owner", 204);
          assert.equal(
            (await documentService.get(principals.get("guest")!, created.id)).canWrite,
            true,
          );
          await call(
            "DELETE",
            `${sourcePath}/acl/${localUserId("guest")}`,
            undefined,
            "owner",
            204,
          );
          const delegated = (
            await call(
              "POST",
              `${sourcePath}/shares`,
              { kind: "access", permission: "edit", expiresAt: expiry },
              "admin",
              201,
            )
          ).json<{ id: string }>();
          await call("POST", `/shares/${delegated.id}/join`, undefined, "guest");
          await call("PUT", `${sourcePath}/acl/${localUserId("guest")}`, {
            actions: ["read", "share"],
          });
          await call(
            "POST",
            `${sourcePath}/shares`,
            { kind: "access", permission: "edit", expiresAt: expiry },
            "guest",
            404,
          );
          await call("PUT", `/knowledge/workspaces/${space.id}/members/${localUserId("admin")}`, {
            role: "viewer",
            displayName: "admin",
          });
          assert.equal(
            (await documentService.get(principals.get("guest")!, created.id)).canWrite,
            false,
          );
          await call("PUT", `/knowledge/workspaces/${space.id}/members/${localUserId("admin")}`, {
            role: "admin",
            displayName: "admin",
          });
          await call(
            "DELETE",
            `${sourcePath}/acl/${localUserId("guest")}`,
            undefined,
            "owner",
            204,
          );
        },
      );
      await t.test(
        "ownership, explicit recovery, security configuration and audit preserve independent governance",
        async () => {
          const scope = (
            await call(
              "POST",
              "/knowledge/workspaces",
              { name: "治理验收", kind: "team" },
              "owner",
              201,
            )
          ).json<{ id: string; authorizationRevision: number }>();
          await call("PUT", `/knowledge/workspaces/${scope.id}/members/${localUserId("admin")}`, {
            role: "editor",
            displayName: "admin",
          });
          const privateDoc = (
            await call(
              "POST",
              "/documents",
              { title: "受限治理验收", workspaceId: scope.id },
              "owner",
              201,
            )
          ).json<{ id: string; metadataRevision: number }>();
          await call("PUT", `/documents/${privateDoc.id}/acl/${localUserId("guest")}`, {
            role: "admin",
          });
          await call("PATCH", `/documents/${privateDoc.id}/access`, {
            accessMode: "restricted",
            metadataRevision: privateDoc.metadataRevision,
          });
          await call("GET", `/documents/${privateDoc.id}`, undefined, "owner", 404);
          await call(
            "POST",
            `/documents/${privateDoc.id}/governance-recovery`,
            { reason: "团队管理员紧急恢复管理" },
            "admin",
            404,
          );
          await call("POST", `/documents/${privateDoc.id}/governance-recovery`, {
            reason: "团队所有者紧急恢复管理",
          });
          await call("GET", `/documents/${privateDoc.id}`);
          const state = () =>
            call("GET", "/knowledge/authorization-state").then((r) =>
              r
                .json<{ workspaceId: string; revision: number }[]>()
                .find((s) => s.workspaceId === scope.id)!,
            );
          await call(
            "POST",
            `/knowledge/workspaces/${scope.id}/ownership`,
            { userId: localUserId("admin"), revision: scope.authorizationRevision },
            "owner",
            409,
          );
          await call("POST", `/knowledge/workspaces/${scope.id}/ownership`, {
            userId: localUserId("admin"),
            revision: (await state()).revision,
          });
          const stored = (await workspaceService.listWorkspaces(principals.get("admin")!)).find(
            (workspace) => workspace.id === scope.id,
          );
          assert.ok(stored);
          assert.equal(stored.createdBy, localUserId("owner"));
          assert.equal(stored.ownerUserId, localUserId("admin"));
          await call(
            "PUT",
            `/knowledge/workspaces/${scope.id}/permissions/document/editor`,
            { actions: ["read"] },
            "owner",
            404,
          );
          const scopes = (
            await call("GET", "/knowledge/authorization-state", undefined, "admin")
          ).json<{ workspaceId: string; revision: number }[]>();
          await call(
            "PUT",
            `/knowledge/workspaces/${scope.id}/security`,
            {
              revision: scopes.find((s) => s.workspaceId === scope.id)!.revision,
              offlineCacheAllowed: false,
            },
            "admin",
          );
          assert.equal(
            (await call("GET", `/documents/${privateDoc.id}`)).json<{
              offlineCacheAllowed: boolean;
            }>().offlineCacheAllowed,
            false,
          );
          const audit = (
            await call(
              "GET",
              `/knowledge/workspaces/${scope.id}/authorization-audit`,
              undefined,
              "admin",
            )
          ).json<{ items: { operation: string }[] }>();
          assert.ok(audit.items.some((e) => e.operation === "document.governance-recovery"));
          await call(
            "GET",
            `/knowledge/workspaces/${scope.id}/authorization-audit`,
            undefined,
            "viewer",
            404,
          );
          await call("GET", `/documents/${privateDoc.id}/authorization`);
        },
      );
      await t.test(
        "trusted inactive identity invalidates stored permissions and broadcasts lifecycle changes",
        async () => {
          const principal = principals.get("editor")!;
          assert.equal((await documentService.get(principal, doc.id)).canWrite, true);
          const invalidated: string[] = [];
          const worker = new AuthorizationEventWorker(
            db,
            { revokeDocumentSessions: (id) => invalidated.push(id) },
            () => undefined,
          );
          const guarded = Fastify({ logger: false });
          guarded.decorate("db", db);
          registerErrorHandlers(guarded);
          registerIdentityGuard(guarded, { authenticate: () => ({ ...principal, active: false }) });
          guarded.get("/protected", async () => ({ ok: true }));
          await worker.start();
          try {
            const response = await guarded.inject({ url: "/protected" });
            assert.equal(response.statusCode, 401);
            await assert.rejects(documentService.get(principal, doc.id), { code: "NOT_FOUND" });
            await call("GET", path, undefined, "editor", 404);
            await worker.poll();
            assert.ok(invalidated.includes(doc.id));
            await rememberIdentities(db, [principal]);
            assert.equal((await documentService.get(principal, doc.id)).canWrite, true);
          } finally {
            await guarded.close();
            await rememberIdentities(db, [principal]);
            await worker.stop();
          }
        },
      );
      await t.test(
        "access link expiry invalidates live rooms without a subsequent database mutation",
        async () => {
          const created = (
            await call(
              "POST",
              "/documents",
              { title: "自然过期", workspaceId: space.id },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["read"] });
          const expiresAt = new Date(Date.now() + 2500);
          const share = (
            await call(
              "POST",
              `/documents/${created.id}/shares`,
              { kind: "access", permission: "read", expiresAt: expiresAt.toISOString() },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          await call("POST", `/shares/${share.id}/join`, undefined, "guest");
          type Scope = {
            workspaceId: string;
            revision: number;
            expiryRevision: string;
            nextExpiryAt: string | null;
          };
          const before = (await call("GET", "/knowledge/authorization-state", undefined, "guest"))
            .json<Scope[]>()
            .find((s) => s.workspaceId === space.id)!;
          assert.equal(new Date(before.nextExpiryAt!).getTime(), expiresAt.getTime());
          assert.ok(await documentService.get(principals.get("guest")!, created.id));
          const invalidated: string[] = [];
          const worker = new AuthorizationEventWorker(
            db,
            { revokeDocumentSessions: (id) => invalidated.push(id) },
            () => undefined,
          );
          await worker.start();
          try {
            await new Promise((resolve) =>
              setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now() + 100)),
            );
            await worker.poll();
            assert.ok(invalidated.includes(created.id));
            await assert.rejects(documentService.get(principals.get("guest")!, created.id), {
              code: "NOT_FOUND",
            });
            const acl = (await call("GET", `/documents/${created.id}/acl`)).json<
              { userId: number }[]
            >();
            assert.equal(
              acl.some((entry) => entry.userId === localUserId("guest")),
              false,
            );
            const after = (await call("GET", "/knowledge/authorization-state", undefined, "guest"))
              .json<Scope[]>()
              .find((s) => s.workspaceId === space.id)!;
            assert.equal(after.revision, before.revision);
            assert.notEqual(after.expiryRevision, before.expiryRevision);
            assert.equal(after.nextExpiryAt, null);
          } finally {
            await worker.stop();
            await call("DELETE", `${path}/acl/${localUserId("guest")}`, undefined, "owner", 204);
          }
        },
      );
      await t.test(
        "independent outbox consumers each invalidate permissions after commit",
        async () => {
          const a: string[] = [],
            b: string[] = [];
          const first = new AuthorizationEventWorker(
            db,
            { revokeDocumentSessions: (id) => a.push(id) },
            () => undefined,
          );
          const second = new AuthorizationEventWorker(
            db,
            { revokeDocumentSessions: (id) => b.push(id) },
            () => undefined,
          );
          await first.start();
          await second.start();
          try {
            await call("PUT", `${path}/acl/${localUserId("guest")}`, { role: "viewer" });
            await first.poll();
            await second.poll();
            assert.ok(a.includes(doc.id));
            assert.ok(b.includes(doc.id));
            await call("DELETE", `${path}/acl/${localUserId("guest")}`, undefined, "owner", 204);
            const doomed = (
              await call(
                "POST",
                "/documents",
                { title: "代次与删除广播", workspaceId: space.id },
                "owner",
                201,
              )
            ).json<{ id: string }>();
            const current = await documentService.get(owner, doomed.id);
            const expected = {
              expectedGenerationId: current.generationId,
              expectedDurableSeq: current.durableSeq,
            };
            const version = await documentService.createVersion(owner, doomed.id, {
              name: "Before restore",
              ...expected,
            });
            await documentService.restoreVersion(owner, doomed.id, version.id, expected);
            await first.poll();
            await second.poll();
            assert.ok(a.includes(doomed.id), "retired generations must still be closed");
            assert.ok(b.includes(doomed.id));
            await documentService.lifecycle(owner, doomed.id, "trash");
            await first.poll();
            await second.poll();
            a.length = 0;
            b.length = 0;
            await documentService.lifecycle(owner, doomed.id, "purge");
            await first.poll();
            await second.poll();
            assert.ok(
              a.includes(doomed.id),
              "deleted document generation ids must survive in the outbox",
            );
            assert.ok(b.includes(doomed.id));
          } finally {
            await first.stop();
            await second.stop();
          }
        },
      );
      await t.test(
        "sharing a private document discloses no workspace or ancestor metadata across discovery endpoints",
        async () => {
          const privateSpace = (
            await call(
              "POST",
              "/knowledge/workspaces",
              { name: "保密个人空间", description: "机密空间描述", icon: "🔒", kind: "personal" },
              "owner",
              201,
            )
          ).json<{ id: string; rootCatalogId: string }>();
          const folder = (
            await call(
              "POST",
              `/knowledge/workspaces/${privateSpace.id}/catalogs`,
              { name: "机密项目名称", parentId: privateSpace.rootCatalogId },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          const shared = (
            await call(
              "POST",
              "/documents",
              { title: "边界验收共享内容", workspaceId: privateSpace.id, catalogId: folder.id },
              "owner",
              201,
            )
          ).json<{ id: string }>();
          await call(
            "POST",
            "/documents",
            { title: "边界验收未共享内容", workspaceId: privateSpace.id, catalogId: folder.id },
            "owner",
            201,
          );
          await call("PUT", `/documents/${shared.id}/acl/${localUserId("guest")}`, {
            role: "viewer",
          });
          await call("GET", `/documents/${shared.id}`, undefined, "guest");
          await call("PUT", `/documents/${shared.id}/favorite`, undefined, "guest", 204);
          const spaces = (await call("GET", "/knowledge/workspaces", undefined, "guest")).json<
            { id: string }[]
          >();
          assert.equal(
            spaces.some((s) => s.id === privateSpace.id),
            false,
          );
          const located = (
            await call("GET", `/knowledge/documents/${shared.id}/locate`, undefined, "guest")
          ).json<{
            catalogId: string | null;
            catalogPath: unknown[];
            workspaceName: string;
            workspaceIcon: string | null;
          }>();
          assert.equal(located.catalogId, null);
          assert.deepEqual(located.catalogPath, []);
          assert.equal(located.workspaceName, "与我共享");
          assert.equal(located.workspaceIcon, null);
          for (const view of ["all", "recent", "favorites"]) {
            const result = (
              await call(
                "GET",
                `/documents?view=${view}&workspaceId=${privateSpace.id}&limit=1`,
                undefined,
                "guest",
              )
            ).json<{ hasMore: boolean; items: { id: string; workspaceName: string }[] }>();
            assert.deepEqual(
              result.items.map((item) => item.id),
              [shared.id],
            );
            assert.equal(result.items[0]?.workspaceName, "与我共享");
            assert.equal(result.hasMore, false);
          }
          const search = (
            await call(
              "GET",
              `/knowledge/search?q=${encodeURIComponent("边界验收")}&limit=1`,
              undefined,
              "guest",
            )
          ).json<{
            hasMore: boolean;
            items: { id: string; workspaceName: string; path: string[] }[];
          }>();
          assert.deepEqual(
            search.items.map((item) => item.id),
            [shared.id],
          );
          assert.equal(search.hasMore, false);
          assert.equal(search.items[0]?.workspaceName, "与我共享");
          assert.deepEqual(search.items[0]?.path, []);
          for (const catalogId of [privateSpace.rootCatalogId, folder.id])
            await call(
              "GET",
              `/knowledge/workspaces/${privateSpace.id}/catalogs/${catalogId}/children`,
              undefined,
              "guest",
              404,
            );
          await call("GET", `/knowledge/documents/${shared.id}/locate`, undefined, "other", 404);
          const ownerLocation = (
            await call("GET", `/knowledge/documents/${shared.id}/locate`)
          ).json<{ catalogPath: { id: string }[]; workspaceName: string }>();
          assert.deepEqual(
            ownerLocation.catalogPath.map((segment) => segment.id),
            [privateSpace.rootCatalogId, folder.id],
          );
          assert.equal(ownerLocation.workspaceName, "保密个人空间");
          await call(
            "DELETE",
            `/documents/${shared.id}/acl/${localUserId("guest")}`,
            undefined,
            "owner",
            204,
          );
          for (const view of ["all", "recent", "favorites"])
            assert.deepEqual(
              (
                await call(
                  "GET",
                  `/documents?view=${view}&workspaceId=${privateSpace.id}`,
                  undefined,
                  "guest",
                )
              ).json<{ items: unknown[] }>().items,
              [],
            );
        },
      );
      await t.test(
        "team creators follow current membership and explicit grants remain independently revocable",
        async () => {
          const created = (
            await call(
              "POST",
              "/documents",
              { title: "编辑成员创建", workspaceId: space.id },
              "editor",
              201,
            )
          ).json<{ id: string; canManage: boolean; canWrite: boolean }>();
          assert.equal(created.canManage, false);
          assert.equal(created.canWrite, true);
          const createdPath = `/documents/${created.id}`;
          await call("PUT", `/knowledge/workspaces/${space.id}/members/${localUserId("editor")}`, {
            role: "viewer",
            displayName: "editor",
          });
          assert.equal(
            (await call("GET", createdPath, undefined, "editor")).json<{ canWrite: boolean }>()
              .canWrite,
            false,
          );
          await call("PUT", `${createdPath}/acl/${localUserId("editor")}`, { actions: ["read"] });
          await call(
            "DELETE",
            `/knowledge/workspaces/${space.id}/members/${localUserId("editor")}`,
            undefined,
            "owner",
            204,
          );
          await call("GET", createdPath, undefined, "editor");
          await call(
            "DELETE",
            `${createdPath}/acl/${localUserId("editor")}`,
            undefined,
            "owner",
            204,
          );
          for (const suffix of ["", "/content", "/versions", "/comments"])
            await call("GET", `${createdPath}${suffix}`, undefined, "editor", 404);
          await call("GET", `/knowledge/documents/${created.id}/locate`, undefined, "editor", 404);
          await call("POST", `${createdPath}/collaboration-session`, {}, "editor", 404);
          for (const view of ["all", "mine", "recent", "favorites", "archived", "trash"]) {
            const list = (
              await call(
                "GET",
                `/documents?view=${view}&workspaceId=${space.id}`,
                undefined,
                "editor",
              )
            ).json<{ items: { id: string }[] }>();
            assert.equal(
              list.items.some((item) => item.id === created.id),
              false,
            );
          }
          await call("PUT", `/knowledge/workspaces/${space.id}/members/${localUserId("editor")}`, {
            role: "editor",
            displayName: "editor",
          });
        },
      );
      await t.test(
        "breaking inheritance and deleting or demoting the last manager roll back",
        async () => {
          const created = (
            await call(
              "POST",
              "/documents",
              { title: "管理连续性", workspaceId: space.id },
              "owner",
              201,
            )
          ).json<{ id: string; metadataRevision: number }>();
          const restrictedPath = `/documents/${created.id}`;
          await call(
            "PATCH",
            `${restrictedPath}/access`,
            { accessMode: "restricted", metadataRevision: created.metadataRevision },
            "owner",
            409,
          );
          assert.equal(
            (await call("GET", restrictedPath)).json<{ metadataRevision: number }>()
              .metadataRevision,
            created.metadataRevision,
          );
          await call("PUT", `${restrictedPath}/acl/${localUserId("guest")}`, { role: "admin" });
          await call("PATCH", `${restrictedPath}/access`, {
            accessMode: "restricted",
            metadataRevision: created.metadataRevision,
          });
          await call("GET", restrictedPath, undefined, "owner", 404);
          await call(
            "DELETE",
            `${restrictedPath}/acl/${localUserId("guest")}`,
            undefined,
            "guest",
            409,
          );
          await call(
            "PUT",
            `${restrictedPath}/acl/${localUserId("guest")}`,
            { role: "viewer" },
            "guest",
            409,
          );
          assert.equal(
            (await call("GET", restrictedPath, undefined, "guest")).json<{ canManage: boolean }>()
              .canManage,
            true,
          );
          await call(
            "PUT",
            `${restrictedPath}/acl/${localUserId("admin")}`,
            { role: "admin" },
            "guest",
          );
          await call(
            "DELETE",
            `${restrictedPath}/acl/${localUserId("guest")}`,
            undefined,
            "guest",
            204,
          );
          await call("GET", restrictedPath, undefined, "guest", 404);
          await call("GET", restrictedPath, undefined, "admin");
          await call(
            "PUT",
            `/knowledge/workspaces/${space.id}/permissions/document/admin`,
            { actions: ["read"] },
            "owner",
            409,
          );
          assert.equal(
            (await call("GET", restrictedPath, undefined, "admin")).json<{ canManage: boolean }>()
              .canManage,
            true,
          );
        },
      );
      await t.test(
        "share delegation is bounded, upgrades viewers, and stops when the grantor loses authority",
        async () => {
          const expiresAt = new Date(Date.now() + 3600000).toISOString();
          await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["share"] });
          await call("POST", `${path}/shares`, { permission: "read", expiresAt }, "guest", 404);
          await call("POST", `${path}/shares`, { permission: "edit", expiresAt }, "guest", 404);
          await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["read", "share"] });
          await call("POST", `${path}/shares`, { permission: "edit", expiresAt }, "guest", 404);
          const readLink = (
            await call("POST", `${path}/shares`, { permission: "read", expiresAt }, "guest", 201)
          ).json<{ id: string }>();
          assert.equal(
            (await call("POST", `/shares/${readLink.id}/join`, undefined, "guest")).json<{
              joined: boolean;
            }>().joined,
            false,
          );
          assert.equal(
            (await documentService.get(principals.get("guest")!, doc.id)).canWrite,
            false,
          );
          await call("PUT", `${path}/acl/${localUserId("guest")}`, {
            actions: ["read", "share", "write"],
          });
          const editLink = (
            await call("POST", `${path}/shares`, { permission: "edit", expiresAt }, "guest", 201)
          ).json<{ id: string }>();
          const publicPath = `/public/shares/${editLink.id}`;
          assert.equal(
            (await call("GET", publicPath, undefined, "")).json<{ state: string }>().state,
            "active",
          );
          await call("GET", `${publicPath}/content`, undefined, "");
          assert.equal(
            (await call("POST", `/shares/${editLink.id}/join`, undefined, "viewer")).json<{
              joined: boolean;
            }>().joined,
            true,
          );
          assert.equal(
            (await documentService.get(principals.get("viewer")!, doc.id)).canWrite,
            true,
          );

          assert.equal(
            (await call("POST", `/shares/${editLink.id}/join`, undefined, "viewer")).json<{
              joined: boolean;
            }>().joined,
            false,
          );
          const share = (await shareService.list(owner, doc.id)).find(
            (row) => row.id === editLink.id,
          );
          assert.equal(share?.joinCount, 1);
          await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["read", "share"] });
          assert.equal(
            (await call("GET", publicPath, undefined, "")).json<{ state: string }>().state,
            "unknown",
          );
          await call("GET", `${publicPath}/content`, undefined, "", 404);
          await call("POST", `/shares/${editLink.id}/join`, undefined, "editor", 404);
          // The retained invitation policy keeps already accepted membership independent.
          assert.equal(
            (await documentService.get(principals.get("viewer")!, doc.id)).canWrite,
            true,
          );
          await call("DELETE", `${path}/shares/${editLink.id}`, undefined, "owner", 204);
          await call("DELETE", `${path}/shares/${editLink.id}`, undefined, "owner", 204);
          await call("DELETE", `${path}/acl/${localUserId("viewer")}`, undefined, "owner", 204);
          await call("DELETE", `${path}/acl/${localUserId("guest")}`, undefined, "owner", 204);
          const revokedLink = (
            await call("POST", `${path}/shares`, { permission: "read", expiresAt }, "owner", 201)
          ).json<{ id: string }>();
          await call("DELETE", `${path}/shares/${revokedLink.id}`, undefined, "owner", 204);
          assert.equal(
            (await call("GET", `/public/shares/${revokedLink.id}`, undefined, "")).json<{
              state: string;
            }>().state,
            "revoked",
          );
          await call("POST", `/shares/${revokedLink.id}/join`, undefined, "guest", 404);
          const expiredLink = (
            await call("POST", `${path}/shares`, { permission: "read", expiresAt }, "owner", 201)
          ).json<{ id: string }>();
          await db
            .update(schema.documentShares)
            .set({
              createdAt: new Date(Date.now() - 120000),
              expiresAt: new Date(Date.now() - 60000),
            })
            .where(eq(schema.documentShares.id, expiredLink.id));
          assert.equal(
            (await call("GET", `/public/shares/${expiredLink.id}`, undefined, "")).json<{
              state: string;
            }>().state,
            "expired",
          );
          await call("POST", `/shares/${expiredLink.id}/join`, undefined, "guest", 404);
        },
      );
      await t.test(
        "share creation and joining commit audit, grant and counter atomically",
        async () => {
          const expiresAt = new Date(Date.now() + 3600000).toISOString();
          const link = (
            await call("POST", `${path}/shares`, { permission: "edit", expiresAt }, "owner", 201)
          ).json<{ id: string }>();
          const before = await shareService.list(owner, doc.id);
          await pg.exec(`create function reject_share_audit() returns trigger language plpgsql as $$ begin
          if new.action = 'document.share-created' or new.details->>'operation' = 'share-join' then raise exception 'injected audit failure'; end if;
          return new; end $$;
          create trigger reject_share_audit before insert on document_audit_events for each row execute function reject_share_audit();`);
          try {
            await call("POST", `${path}/shares`, { permission: "read", expiresAt }, "owner", 500);
            assert.deepEqual(await shareService.list(owner, doc.id), before);
            await call("POST", `/shares/${link.id}/join`, undefined, "guest", 500);
            await assert.rejects(documentService.get(principals.get("guest")!, doc.id), {
              code: "NOT_FOUND",
            });
            const unchanged = (await shareService.list(owner, doc.id)).find(
              (row) => row.id === link.id,
            );
            assert.equal(unchanged?.joinCount, 0);
          } finally {
            await pg.exec(
              "drop trigger reject_share_audit on document_audit_events; drop function reject_share_audit();",
            );
          }
        },
      );
      const copied = (
        await call("POST", `${path}/copy`, { title: "权限响应副本" }, "owner", 201)
      ).json<{ canWrite: boolean; canManage: boolean }>();
      assert.equal(copied.canWrite, true);
      assert.equal(copied.canManage, true);
      const imported = (
        await call("POST", "/documents/import", {
          format: "zhishu.document",
          formatVersion: 1,
          title: "权限响应导入",
          schemaVersion: CURRENT_DOCUMENT_SCHEMA_VERSION,
          extensions: [],
          content: { type: "doc", content: [] },
        })
      ).json<{ status: string; document: { canWrite: boolean; canManage: boolean } }>();
      assert.equal(imported.status, "completed");
      assert.equal(imported.document.canWrite, true);
      assert.equal(imported.document.canManage, true);
      await call("GET", path, undefined, "guest", 404);
      await call("GET", `${path}/content`, undefined, "other", 404);
      await call("GET", path, undefined, "", 401);
      await call(
        "PATCH",
        path,
        { title: "不允许", metadataRevision: doc.metadataRevision },
        "viewer",
        404,
      );
      await call("DELETE", path, undefined, "editor", 404);
      const session = (
        await call("POST", `${path}/collaboration-session`, {}, "viewer", 201)
      ).json<{ readOnly: boolean }>();
      assert.equal(session.readOnly, true);
      const childrenPath = `/knowledge/workspaces/${space.id}/catalogs/${space.rootCatalogId}/children`;
      await call("GET", childrenPath, undefined, "guest", 404);
      const editorView = (await call("GET", path, undefined, "editor")).json<{
        canWrite: boolean;
        canManage: boolean;
      }>();
      assert.equal(editorView.canWrite, true);
      assert.equal(editorView.canManage, false);
      const adminTree = (await call("GET", childrenPath, undefined, "admin")).json<{
        documents: { canManage: boolean; canMove: boolean }[];
      }>();
      assert.equal(adminTree.documents[0]?.canManage, true);
      assert.equal(adminTree.documents[0]?.canMove, true);
      await call("PUT", `${path}/acl/${localUserId("guest")}`, { role: "editor" });
      const sharedSpaces = (await call("GET", "/knowledge/workspaces", undefined, "guest")).json<
        { id: string; canManage: boolean }[]
      >();
      assert.equal(
        sharedSpaces.some((s) => s.id === space.id),
        false,
      );
      assert.equal(
        (await call("GET", path, undefined, "guest")).json<{ canWrite: boolean }>().canWrite,
        true,
      );
      const listAcl = (await call("GET", `${path}/acl`)).json<
        { userId: number; role?: string; actions: string[] }[]
      >();
      assert.equal(listAcl.find((r) => r.userId === localUserId("guest"))?.role, "editor");
      await call(
        "PUT",
        `/knowledge/workspaces/${space.id}/permissions/document/editor`,
        { actions: ["read"] },
        "admin",
        404,
      );
      await call(
        "PUT",
        `/knowledge/workspaces/${space.id}/permissions/document/editor`,
        { actions: ["read"] },
        "owner",
        204,
      );
      assert.ok(revoked.includes(doc.id));
      assert.equal(
        (await call("GET", path, undefined, "editor")).json<{ canWrite: boolean }>().canWrite,
        false,
      );
      assert.equal(
        (await call("GET", path, undefined, "guest")).json<{ canWrite: boolean }>().canWrite,
        false,
      );
      await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["write"] });
      assert.equal(
        (await call("GET", path, undefined, "guest")).json<{ canWrite: boolean }>().canWrite,
        true,
      );
      await call("PUT", `${path}/acl/${localUserId("guest")}`, { actions: ["move"] });
      assert.equal(
        (await call("GET", path, undefined, "guest")).json<{
          canMove: boolean;
          canWrite: boolean;
        }>().canMove,
        true,
      );
      assert.equal((await documentService.get(principals.get("guest")!, doc.id)).canWrite, false);
      await call("PUT", `${path}/acl/${localUserId("guest")}`, { role: "admin" });
      await call(
        "PATCH",
        `${path}/access`,
        {
          accessMode: "restricted",
          metadataRevision: (await call("GET", path)).json<{ metadataRevision: number }>()
            .metadataRevision,
        },
        "owner",
        200,
      );
      for (const kind of resourceTypes) assert.ok(actionsForResource[kind].includes("read"));
    } finally {
      await app.close();
      await pg.close();
    }
  },
);
