import { createHash } from "node:crypto";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import type { ImageJob } from "@zhishu/ai-plugins/contracts";
import type { ImagePorts } from "@zhishu/ai-plugins/image";
import type { Database } from "../../../database/index.js";
import { aiImageJobs } from "../../../database/schema/index.js";
import type { AppConfig } from "../../config.js";
import { AssetObjectStorage } from "../assets/asset-storage.js";
import type { Principal } from "../identity/identity.types.js";
import { DomainError } from "../../shared/domain-error.js";

interface BufferedPng {
  base64: string;
  width: number;
  height: number;
}
interface ReadyMeta {
  width: number;
  height: number;
  mime: "image/png";
}
type JobRow = {
  status: ImageJob["status"];
  assetId: string | null;
  providerResult: (ReadyMeta & Partial<BufferedPng>) | null;
};

/** Image jobs are external side effects: pending/unknown outcomes are never blindly replayed. */
export class AiImages {
  constructor(
    private readonly db: Database,
    private config: AppConfig,
    private storage: AssetObjectStorage | null,
  ) {}
  capability() {
    const configured = !!(
      this.config.AI_IMAGE_MODEL &&
      this.config.AI_IMAGE_API_KEY &&
      this.storage
    );
    return {
      available: configured,
      reason: configured
        ? "每次一张 1024×1024 PNG；停止不会撤销已产生的外部费用"
        : "图片服务或私有存储尚未配置",
    };
  }
  private idFor = (key: string) =>
    `image_${createHash("sha256").update(key).digest("hex").slice(0, 48)}`;

  ports(ctx: { principal: Principal; conversationId: string; runId: string }): {
    ports: ImagePorts;
    jobEvents: () => ImageJob[];
  } {
    const observed: ImageJob[] = [];
    const { principal, conversationId, runId } = ctx;
    const rowFor = async (key: string): Promise<JobRow | undefined> => {
      const [row] = await this.db
        .select({
          status: aiImageJobs.status,
          assetId: aiImageJobs.assetId,
          providerResult: aiImageJobs.providerResult,
        })
        .from(aiImageJobs)
        .where(and(eq(aiImageJobs.id, key), eq(aiImageJobs.conversationId, conversationId)))
        .limit(1);
      return row && { ...row, providerResult: row.providerResult as JobRow["providerResult"] };
    };
    const jobFrom = (key: string, row: JobRow): ImageJob | undefined => {
      if (row.status === "ready" && row.assetId && row.providerResult)
        return {
          id: this.idFor(key.replace(/:\d+$/, "")),
          status: "ready",
          assets: [
            {
              assetId: row.assetId,
              mime: row.providerResult.mime,
              width: row.providerResult.width,
              height: row.providerResult.height,
            },
          ],
        };
      if (row.status === "ready") return;
      return {
        id: row.assetId ?? this.idFor(key),
        status: row.status,
        ...(row.status === "failed" ? { code: "IMAGE_FAILED" } : {}),
      };
    };
    const ports: ImagePorts = {
      load: async (key) => {
        const row = await rowFor(key);
        return row ? jobFrom(key, row) : undefined;
      },
      save: async (key, job) => {
        observed.push(job);
        const toolCallId = key.slice(key.indexOf(":") + 1);
        // The provider pipeline validates single PNG 1024x1024 before store; meta stays png.
        const meta: ReadyMeta | null =
          job.status === "ready"
            ? { width: job.assets[0]!.width, height: job.assets[0]!.height, mime: "image/png" }
            : null;
        await this.db
          .insert(aiImageJobs)
          .values({
            id: key,
            tenantId: principal.tenantId,
            conversationId,
            runId,
            toolCallId: toolCallId.slice(0, 160),
            status: job.status,
            assetId: job.status === "ready" ? job.assets[0]!.assetId : null,
            providerResult: meta,
          })
          .onConflictDoUpdate({
            target: aiImageJobs.id,
            set: {
              status: job.status,
              assetId: job.status === "ready" ? job.assets[0]!.assetId : null,
              providerResult: sql`coalesce(${meta}, ${aiImageJobs.providerResult})`,
              updatedAt: new Date(),
            },
          });
      },
      reserve: async (key, signal) => {
        signal.throwIfAborted();
        const [counted] = await this.db
          .select({ n: count() })
          .from(aiImageJobs)
          .where(eq(aiImageJobs.conversationId, conversationId));
        if (Number(counted?.n ?? 0) >= 2)
          throw new DomainError("RESOURCE_LIMIT", "本次对话的图片额度已用完");
        const [unsettled] = await this.db
          .select({ id: aiImageJobs.id })
          .from(aiImageJobs)
          .where(
            and(
              eq(aiImageJobs.conversationId, conversationId),
              inArray(aiImageJobs.status, ["unknown", "pending"]),
            ),
          )
          .limit(1);
        if (unsettled)
          throw new DomainError("CONFLICT", "原图片任务结果尚未确认，请先查询或重试保存");
        void key;
      },
      provider: this.capability().available
        ? {
            create: async (input, signal) => {
              const jobId = this.idFor(input.idempotencyKey);
              const response = await fetch(
                `${(this.config.AI_IMAGE_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "")}/images/generations`,
                {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${this.config.AI_IMAGE_API_KEY}`,
                  },
                  body: JSON.stringify({
                    model: this.config.AI_IMAGE_MODEL,
                    prompt: input.prompt,
                    n: 1,
                    size: "1024x1024",
                    output_format: "png",
                  }),
                  signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.AI_TIMEOUT_MS)]),
                },
              );
              if (!response.ok || !response.body)
                throw new DomainError("SERVICE_UNAVAILABLE", "图片生成未能确认，请查询原任务状态");
              let bytes = 0;
              const chunks: Uint8Array[] = [];
              for await (const chunk of response.body) {
                bytes += chunk.byteLength;
                if (bytes > 28_000_000) throw new Error("IMAGE_RESPONSE_LIMIT");
                chunks.push(chunk);
              }
              const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                data?: { b64_json?: unknown }[];
              };
              const base64 = value.data?.length === 1 ? value.data[0]?.b64_json : undefined;
              if (typeof base64 !== "string" || base64.length > 27_000_000)
                throw new Error("INVALID_IMAGE_RESPONSE");
              const png = Buffer.from(base64, "base64");
              if (
                png.toString("base64") !== base64 ||
                png.length < 24 ||
                !png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
              )
                throw new Error("INVALID_IMAGE_BYTES");
              const width = png.readUInt32BE(16),
                height = png.readUInt32BE(20);
              if (width !== 1024 || height !== 1024) throw new Error("INVALID_IMAGE_DIMENSIONS");
              const buffered: BufferedPng = { base64, width, height };
              await this.db
                .update(aiImageJobs)
                .set({ providerResult: buffered, updatedAt: new Date() })
                .where(
                  and(
                    eq(aiImageJobs.id, input.idempotencyKey),
                    eq(aiImageJobs.conversationId, conversationId),
                  ),
                );
              return { jobId };
            },
            poll: async (jobId, signal) => {
              const [row] = await this.db
                .select({ providerResult: aiImageJobs.providerResult })
                .from(aiImageJobs)
                .where(
                  and(
                    eq(aiImageJobs.conversationId, conversationId),
                    eq(aiImageJobs.id, jobId),
                  ),
                )
                .limit(1);
              void signal;
              const buffered = row?.providerResult as BufferedPng | null;
              if (!buffered?.base64)
                throw new DomainError("CONFLICT", "图片外部结果未确认，不能重复生成");
              return {
                status: "ready" as const,
                images: [
                  {
                    bytes: Buffer.from(buffered.base64, "base64"),
                    mime: "image/png" as const,
                    width: buffered.width,
                    height: buffered.height,
                  },
                ],
              };
            },
          }
        : undefined,
      store: async (key, image, signal) => {
        signal.throwIfAborted();
        if (!this.storage) throw new DomainError("SERVICE_UNAVAILABLE", "私有存储不可用");
        const assetId = this.idFor(key.replace(/:\d+$/, ""));
        await this.storage.put({
          objectKey: this.objectKey(principal, conversationId, assetId),
          bytes: Buffer.from(image.bytes),
          mediaType: image.mime,
          sha256: createHash("sha256").update(image.bytes).digest("hex"),
        });
        return { assetId, mime: image.mime, width: image.width, height: image.height };
      },
    };
    return { ports, jobEvents: () => observed };
  }

  private objectKey(principal: Principal, id: string, assetId: string) {
    // Storage layout predates the unified assistant; existing objects keep their keys.
    return `tenants/${principal.tenantId}/writing/${id}/${assetId}.png`;
  }

  async list(
    tenantId: string,
    conversationId: string,
  ): Promise<{ key: string; runId: string; job: ImageJob }[]> {
    const rows = await this.db
      .select({
        id: aiImageJobs.id,
        runId: aiImageJobs.runId,
        status: aiImageJobs.status,
        assetId: aiImageJobs.assetId,
        providerResult: aiImageJobs.providerResult,
      })
      .from(aiImageJobs)
      .where(and(eq(aiImageJobs.tenantId, tenantId), eq(aiImageJobs.conversationId, conversationId)))
      .orderBy(asc(aiImageJobs.updatedAt))
      .limit(20);
    return rows.flatMap<{ key: string; runId: string; job: ImageJob }>((r) => {
      const result = r.providerResult as JobRow["providerResult"];
      if (r.status === "ready" && r.assetId && result)
        return [
          {
            key: r.id,
            runId: r.runId,
            job: {
              id: this.idFor(r.id.replace(/:\d+$/, "")),
              status: "ready" as const,
              assets: [
                {
                  assetId: r.assetId,
                  mime: result.mime,
                  width: result.width,
                  height: result.height,
                },
              ],
            } satisfies ImageJob,
          },
        ];
      return [
        {
          key: r.id,
          runId: r.runId,
          job: {
            id: this.idFor(r.id.replace(/:\d+$/, "")),
            status: r.status === "ready" ? "unknown" : r.status,
          } satisfies ImageJob,
        },
      ];
    });
  }

  /** Re-delivers only object storage for an already fetched provider result; never regenerates. */
  async refresh(principal: Principal, conversationId: string, jobKey: string) {
    const [row] = await this.db
      .select({ status: aiImageJobs.status, providerResult: aiImageJobs.providerResult })
      .from(aiImageJobs)
      .where(and(eq(aiImageJobs.id, jobKey), eq(aiImageJobs.conversationId, conversationId)))
      .limit(1);
    if (!row) throw new DomainError("NOT_FOUND", "图片任务不可访问");
    if (row.status !== "pending" || !row.providerResult) return { status: row.status } as const;
    const buffered = row.providerResult as BufferedPng;
    if (!this.storage) throw new DomainError("SERVICE_UNAVAILABLE", "私有存储不可用");
    const assetId = this.idFor(jobKey.replace(/:\d+$/, ""));
    await this.storage.put({
      objectKey: this.objectKey(principal, conversationId, assetId),
      bytes: Buffer.from(buffered.base64, "base64"),
      mediaType: "image/png",
      sha256: createHash("sha256").update(buffered.base64).digest("hex"),
    });
    await this.db
      .update(aiImageJobs)
      .set({
        status: "ready",
        assetId,
        providerResult: { width: buffered.width, height: buffered.height, mime: "image/png" } satisfies ReadyMeta,
        updatedAt: new Date(),
      })
      .where(and(eq(aiImageJobs.id, jobKey), eq(aiImageJobs.conversationId, conversationId)));
    return { status: "ready" as const, assetId };
  }

  async access(principal: Principal, conversationId: string, assetId: string) {
    const [row] = await this.db
      .select({ assetId: aiImageJobs.assetId, status: aiImageJobs.status })
      .from(aiImageJobs)
      .where(
        and(
          eq(aiImageJobs.conversationId, conversationId),
          eq(aiImageJobs.assetId, assetId),
          eq(aiImageJobs.tenantId, principal.tenantId),
        ),
      )
      .limit(1);
    if (!row || row.status !== "ready" || !this.storage)
      throw new DomainError("NOT_FOUND", "图片不可访问");
    return this.storage.createReadUrl({
      objectKey: this.objectKey(principal, conversationId, assetId),
      fileName: "生成图片.png",
      mediaType: "image/png",
      expiresIn: this.config.ASSET_ACCESS_URL_TTL_SECONDS,
    });
  }

  /** Conversation deletion must also drop job rows (module-owned GC hook). */
  async purgeConversation(
    tx: Pick<Database, "delete">,
    tenantId: string,
    conversationId: string,
  ) {
    await tx
      .delete(aiImageJobs)
      .where(and(eq(aiImageJobs.tenantId, tenantId), eq(aiImageJobs.conversationId, conversationId)));
  }
}
