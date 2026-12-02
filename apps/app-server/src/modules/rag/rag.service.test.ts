import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DrizzleQueryError } from "drizzle-orm";
import { createDatabase, createPool } from "../../../database/index.js";
import { loadConfig } from "../../config.js";
import { AiDocumentAccess } from "../documents/ai-document-access.js";
import { createRagClients } from "./rag.config.js";
import { RagRepository, type IndexJob } from "./rag.repository.js";
import { RagService } from "./rag.service.js";

type FailureDetails = Parameters<ConstructorParameters<typeof RagService>[5]>[1];

function setup(t: TestContext, onFailure?: () => void) {
  const config = loadConfig({
    NODE_ENV: "test",
    AUTH_MODE: "mock",
    DATABASE_URL: "postgresql://test:test@127.0.0.1:1/unused",
    AI_EMBEDDING_MODEL: "test-embedding",
    AI_EMBEDDING_API_KEY: "test-key-never-log",
    QDRANT_URL: "http://127.0.0.1:1",
    RAG_POLL_INTERVAL_MS: "100",
  });
  // The pool is lazy; every operation used below is mocked, so no database/network is contacted.
  const pool = createPool({ connectionString: config.DATABASE_URL });
  t.after(() => pool.end());
  const db = createDatabase(pool);
  const documents = new AiDocumentAccess(db, {
    snapshot: async () => {
      throw new Error("Unexpected document read");
    },
    apply: async () => {
      throw new Error("Unexpected document write");
    },
  });
  const repository = new RagRepository(db);
  const clients = createRagClients(config);
  assert.ok(clients);
  const failures: { code: string; details: FailureDetails }[] = [];
  const service = new RagService(repository, documents, db, clients, config, (code, details) => {
    failures.push({ code, details });
    onFailure?.();
  });
  t.after(() => service.close());
  return { service, repository, clients, failures };
}

test(
  "claim failures retain PostgreSQL causes without SQL or parameters and polling continues",
  { timeout: 5000 },
  async (t) => {
    let count = 0;
    let resolveRetries = () => {};
    const retries = new Promise<void>((resolve) => {
      resolveRetries = resolve;
    });
    const { service, repository, failures } = setup(t, () => {
      if (++count === 2) resolveRetries();
    });
    const cause = Object.assign(new Error("operator does not exist: text = bigint"), {
      code: "42883",
      severity: "ERROR",
      routine: "op_error",
      detail: "private-document-content",
      hint: "private-hint",
    });
    const error = new DrizzleQueryError(
      "select secret_sql from documents",
      ["test-key-never-log"],
      cause,
    );
    t.mock.method(repository, "claim", async () => {
      throw error;
    });

    service.start();
    await retries;
    await service.close();

    assert.equal(failures.length, 2);
    const failure = failures[0]!;
    assert.equal(failure.code, "INDEX_WORKER_FAILED");
    assert.equal(failure.details.stage, "claim");
    assert.deepEqual(failure.details.errors[1], {
      name: "Error",
      code: "42883",
      routine: "op_error",
      message: "operator does not exist: text = bigint",
    });
    assert.doesNotMatch(
      JSON.stringify(failures),
      /secret_sql|test-key-never-log|private-document-content|private-hint/,
    );
  },
);

test("the original provider failure is logged before a failed release with document context", async (t) => {
  const { service, repository, clients, failures } = setup(t);
  const job: IndexJob = {
    tenantId: "t1",
    documentId: "doc1",
    workspaceId: null,
    documentTitle: "private-title",
    leaseToken: "private-lease",
    generationId: null,
    durableSeq: null,
    metadataRevision: null,
    schemaVersion: 5,

    extensions: [],
    content: { type: "doc", content: [] },
  };
  t.mock.method(repository, "claim", async () => job);
  const providerError = Object.assign(new Error("401 API key test-key-never-log; private-body"), {
    status: 401,
    code: "invalid_api_key",
    body: "private-body",
  });
  t.mock.method(clients.client, "delete", async () => {
    throw providerError;
  });
  const releaseError = Object.assign(new Error("connection refused with private-credentials"), {
    code: "ECONNREFUSED",
    syscall: "connect",
  });
  t.mock.method(repository, "release", async () => {
    throw releaseError;
  });

  await assert.rejects(service.processNext(), (error) => error === releaseError);

  assert.deepEqual(
    failures.map(({ code, details }) => [code, details.stage]),
    [
      ["EMBEDDING_AUTH_FAILED", "delete"],
      ["INDEX_WORKER_FAILED", "release"],
    ],
  );
  assert.equal(failures[0]!.details.documentId, job.documentId);
  assert.equal(failures[0]!.details.tenantId, job.tenantId);
  assert.equal(failures[0]!.details.errors[0]!.status, 401);
  assert.equal(failures[1]!.details.errors[0]!.code, "ECONNREFUSED");
  assert.doesNotMatch(JSON.stringify(failures), /test-key-never-log|private-/);
});

test("cyclic error causes are bounded and PostgreSQL value errors omit private values", async (t) => {
  const { service, repository, failures } = setup(t);
  const cause = Object.assign(new Error('invalid input syntax for type bigint: "private-value"'), {
    code: "22P02",
    severity: "ERROR",
  });
  Object.assign(cause, { cause });
  t.mock.method(repository, "claim", async () => {
    throw cause;
  });

  await assert.rejects(service.processNext(), (error) => error === cause);

  assert.equal(failures[0]!.details.errors.length, 1);
  assert.equal(failures[0]!.details.errors[0]!.code, "22P02");
  assert.doesNotMatch(JSON.stringify(failures), /private-value/);
});
