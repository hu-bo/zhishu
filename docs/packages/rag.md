# 知识索引与授权检索

2026-12-03 起采用单公司模型：索引、payload 和检索范围不再含 `tenantId`，`document_indexes` 按文档唯一定位；point ID 由 document/indexVersion/ordinal 生成。用户键来自本地数字用户 ID，空间/文档范围与当前权限复核继续执行。下述早期租户设计记录不代表当前字段，接口以 `packages/rag/src` 为准。

知书用 Embedding 和 Qdrant 检索当前获准的文档切片。统一助手的问答、调研和写作共享检索端口。包的独立用法见 [rag README](../../packages/rag/README.md)，助手入口见 [统一助手](../apps/ai-assistant-and-public-qa.md#当前入口)。

## 启用知识索引

1. 准备 PostgreSQL 和已迁移的数据库。开发环境可运行 `pnpm compose:up:ai` 启动 PostgreSQL 和本地 Qdrant。
2. 在后端 `.env` 设置 `AI_EMBEDDING_MODEL`、`QDRANT_URL`（本地默认映射至 `http://127.0.0.1:6333`）。私有 Qdrant 另外配置 `QDRANT_API_KEY`。
3. 对独立的 OpenAI 兼容 Embedding 服务设置 `AI_EMBEDDING_BASE_URL` 和 `AI_EMBEDDING_API_KEY`。兼容聊天服务可复用聊天地址和密钥。Anthropic 聊天接口使用独立的 Embedding 配置。将 `AI_EMBEDDING_DIMENSIONS` 设置为模型实际返回的维度，默认 1024。集合名 `QDRANT_COLLECTION` 默认 `zhishu_documents`。
4. 构建服务端依赖后，运行 `pnpm --dir apps/app-server ai:setup`。命令显式创建或核对集合和 payload 索引，普通请求使用已有集合。随后启动后端，由索引 Worker 处理待索引文档。

## 索引与授权边界

- PostgreSQL 的 `document_indexes` 跟踪目标正文代次、序列、配置指纹与已发布索引。Worker 领取任务，从已持久化投影构建切片，再核对租约和版本后发布。默认轮询 10 秒，正文安静 30 秒后可构建，持续编辑时最长等待 10 分钟后可领取任务。
- 向量查询使用租户、`metadata.workspaceId`、授权键与适用的文档范围预筛。团队继承文档和个人空间文档可分别用 space、user 键覆盖，其他范围通过文档键表达。公开问答只在站点当前批准的文档中检索。
- 服务端按当前权限、正文代次、版本和索引配置逐批批准候选，再读取精确 point 的正文。发出证据前重新校验当前授权和正文版本。文档归档、删除、移动等可见性由 PostgreSQL 当前状态决定。
- 检索使用当前已就绪的资料。没有就绪资料时区分尚在索引与已记录的索引失败。模型及客户端消费受校验的证据和引用。

配置与指纹见 [rag.config.ts](../../apps/app-server/src/modules/rag/rag.config.ts)，发布和检索见 [rag.service.ts](../../apps/app-server/src/modules/rag/rag.service.ts)。

## 索引排错

| 现象                   | 检查                                                                     |
| ---------------------- | ------------------------------------------------------------------------ |
| 知识检索未启用         | Embedding 模型、密钥、地址和 `QDRANT_URL`                                |
| 集合不存在或维度不匹配 | 运行 `ai:setup` 核对集合。更换向量维度时准备新的兼容集合并重建索引       |
| 资料尚未完成索引       | 确认正文已持久化、投影已推进、Worker 在运行，并等待索引安静窗口          |
| 资料索引失败           | 查看服务端索引日志，检查 Embedding 响应、Qdrant 可达性及配置，修复后重试 |
| 检索返回部分资料       | 看所选范围内文档的索引就绪情况及当前 AI 权限                             |

`ai:setup --rebuild` 会重置当前配置指纹对应的索引状态，让 Worker 重建。执行前确认数据库和集合属于目标环境。

## 早期设计与验收

下文保留早期选型、字段草案及容量目标。历史模型与 Qdrant 的真实验证见 [2026-10-30 验收记录](../ai-knowledge-verification.md)，现行运行配置以上文和源码为准。

## 1. 选型与首期范围

| 能力                  | 复用能力                                                                                                                                                               | 知书负责                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 分块                  | `@langchain/textsplitters`                                                                                                                                             | 中文参数、Block 到原文区间的映射            |
| Embedding / Retriever | LangChain core 与模型适配包                                                                                                                                            | 模型配置、预算、当前版本和权限              |
| 向量与切片存储        | Qdrant；[LangChain QdrantVectorStore](https://docs.langchain.com/oss/javascript/integrations/vectorstores/qdrant)，`@langchain/qdrant` 与官方 `@qdrant/js-client-rest` | 切片文本、向量、ACL payload、同步发布与清理 |
| 多轮研究              | Deep Agents 调用 searchKnowledge/readSource                                                                                                                            | 授权工具、证据登记与引用校验                |

2026-10-19 决策更新：Qdrant 保存切片、向量和稳定的资源授权键 readAclKeys；团队共享文档用 space 键，个人文档用 user 键，独立授权用 document 键，不再向每个切片展开成员名单。PostgreSQL 保存空间成员、文档直接授权与访问模式，服务端每次检索据此计算可用键并复核。普通加人/踢人不更新 Qdrant；向量阶段仍只有一张新增 SQL document_indexes 和一个 collection，不使用 pgvector 或 SQL document_chunks。

本包不负责回答生成、任务调度、数据库事务或文档写入。应用装配 LangChain 的 Embedding/Qdrant 适配；需要候选字段投影、确定 point ID、批量读取/删除时直接使用官方客户端，不强行绕过能力边界套用通用 similaritySearch。本包不再包装通用向量库接口或索引编排框架。混合检索与重排按实际质量再启用。

## 2. 一张 SQL 表、一个 collection 与稳定授权键

| 存储/字段                       | 内容                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL `workspace_members`  | 复用 tenant/workspace/identity/role，维护真实团队成员关系                                                                       |
| PostgreSQL `document_acl`       | 复用 tenant/document/identity/action，维护独立文档分享和动作授权                                                                |
| 现有表新增业务列                | workspaces.kind=personal/team；documents.accessMode=space/restricted                                                            |
| PostgreSQL `document_indexes`   | 每租户/文档一行，保存正文目标与已发布版本、active/buildingIndexVersion、状态、片段数/摘要、租约和重试；不存主体名单、切片或向量 |
| Qdrant，例如 `zhishu_chunks_v1` | 每个 point 保存一个版本中的切片、向量、来源定位和少量 readAclKeys，所有租户共享 collection 并强制租户过滤                       |
| `IndexOptions`                  | collection、模型/维度/距离、分块版本与预算，派生配置指纹；不新增配置表                                                          |

普通成员增删修改已有关系表，改变的是服务端查询授权键，不改变文档的稳定键，不推进该文档的索引目标。accessMode、个人空间归属主体、文档所在空间等使键本身变化时，推进 document_indexes 目标并重建该文档的新 indexVersion；成员读取与撤权不能依赖索引侧状态。

这些是待审的新业务语义。当前代码尚无 kind/accessMode，空间角色仅管组织，不能把新规则标记为已经生效。字段属于应用元数据，不是 DocumentContent 的节点属性，不新增权限、来源、profile 或主体展开表。

document_indexes 主键为 tenantId/documentId，每篇文档一个目标配置。正文构建分配新 indexVersion，point ID 根据 tenant/document/indexVersion/chunkOrdinal 生成确定 UUID；已发布正文、向量和授权键载荷不可变。授权键变化同样分配新 indexVersion 并重建，不就地改写已发布 points。

### 用户、空间与文档分别授权

把“空间默认继承”和“独立文档授权”显式分开，首期不引入 deny 规则或父目录 ACL 继承：

| 场景                                     | 业务读取规则                                                            | point 的 readAclKeys          |
| ---------------------------------------- | ----------------------------------------------------------------------- | ----------------------------- |
| 团队空间、accessMode=workspace-inherited | 当前真实空间成员按空间角色读取；组织者/编辑者的写权限按统一业务策略计算 | `["space:s1", "document:d1"]` |
| 个人空间文档                             | 默认 owner 可读；单篇分享使用原 document_acl                            | `["user:u1", "document:d1"]`  |
| 团队空间受限文档、accessMode=restricted  | 不接受空间默认授权，沿用文档 owner 与显式 document_acl                  | `["document:d2"]`             |
| 目录链被 restricted 切断的继承文档       | 只能靠目录级或文档级授权读取，成员身份不足以覆盖该子树                  | `["document:d3"]`             |

document 键只是“已获权读取这篇文档”的资源标识，不是一个凭 ID 即可加入的组。所有场景都预置 document 键：团队继承文档除成员外还可能有跨空间受邀者或仅有目录级授权者，他们只能凭这个键被召回，因此即使已有 space 键也不能省略它。检索侧按“能覆盖就只用组键”签发：成员持有的 space 键覆盖整个空间的继承文档，个人归属主体键覆盖自己的个人空间，覆盖不到的文档才逐篇签 document 键，使“我的全部资料”这类范围的键数从 O(文档) 降到 O(空间)。个人 user 键取自已校验的归属 owner；个人空间的 owner/文档归属须保持一致，不能把分享者或任意创建者误作 owner。单篇受邀不允许列出整个个人空间或其他文档目录。同一文档的所有切片使用同一组键，不按用户复制向量。空间键只授给真实 owner 或空间级授权行，目录浏览的 viewer 回退不构成成员证明。

团队 space 模式的空间成员默认可读，文档创建者身份本身不绕过当前成员检查；restricted 模式的空间 admin/editor 不自动获得正文权限。space 模式下删除某人的直接文档授权不会消除其空间继承权限；如果要求只允许部分人读取，应把该文档改成 restricted。针对不同人的只读/编辑/导出/AI 等差异仍由业务授权计算，readAclKeys 只表示读取，不能赋予其他 action。

移出空间撤销空间继承授权；restricted 文档中的独立分享按原文档规则单独管理。产品的“撤销全部访问”必须同时收回相关直接分享，不能把“移出空间”描述为已经清除一切独立授权。若该主体还是受限文档 owner，须显式处理文档归属或身份禁用，删除 ACL 行不能撤销隐式所有权。普通成员关系调整仍只修改 PostgreSQL，不改稳定 document 键；个人 owner 变更属于需要同步资源键的归属变更。

### 服务端计算查询键

每次查询先按当前租户、身份和选定知识范围读取主库或有撤权一致性保证的关系，得到：

- 自身个人主体键，例如 `user:u1`，不允许由分享关系推导出其他人的 user 键。
- 当前确实是成员且该角色允许读取的团队空间键，例如 `space:s1`。
- restricted/个人文档中，当前 owner 或显式 action 规则判定可读的 document 键，例如 `document:d2`。

已有 workspaceAccess 对非成员返回 viewer，用于目录浏览；这个回退角色不是成员证明，绝不能直接据此签发 space 键。必须检查空间 owner 或真实 workspace_members 记录，不能让“知道 spaceId”变成正文授权。匿名分享不开放知识库检索，服务端生成键，客户端/模型均不能自报授权键。

检索条件为 tenant、选定 workspace/document 范围、正文配置/状态和“readAclKeys 与服务端可用键至少一个相交”共同成立。不同资源键之间用 OR，整体仍与租户/范围做 AND，使用 Qdrant [match any](https://qdrant.tech/documentation/search/filtering/#match-any)，不依赖 Prompt。

查询键过多时按 token 数/请求字节有界拆批、固定相同租户/范围条件，合并分数并按 point ID 去重，再统一权限复核；不得改成无授权过滤，也不能静默截掉部分文档而声称完整结果。个人/受限文档很多时，document 键解析和筛选成本仍须压测，不宣称所有读取 O(1)。

### Qdrant point 与 ACL payload

沿用 LangChain 可配置的 content/metadata 载荷；过滤和 payload 索引使用 metadata. 前缀。具体 SDK 参数在锁定版本验证，不发布新的公共 Qdrant 类型。

| point 字段           | 内容                                                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| id / vector          | 构建内稳定 UUID，一个首期 dense 向量空间，维度/Cosine 由 collection 配置确定                                                           |
| payload.content      | 切片原文，检索前缀与摘录区间分开                                                                                                       |
| metadata 来源字段    | tenantId、workspaceId、documentId、indexVersion、snapshotId、chunkOrdinal、blockId、UTF-16 区间、原文/Embedding 输入摘要和有限标题路径 |
| metadata 版本字段    | generationId、durableSeq、metadataRevision、configFingerprint                                                                          |
| metadata.readAclKeys | space/user/document 三类稳定键，首期每 point 通常一至两个；没有键默认拒绝                                                              |

collection 创建时先建立 tenantId、workspaceId、documentId、indexVersion、readAclKeys、configFingerprint、generationId、durableSeq、metadataRevision 的 keyword 索引；durableSeq 与 metadataRevision 使用无损十进制字符串。不再保存 readIdentityIds、切片级用户 action 名单、切片级策略修订号或切片可见性标记——文档下架与删除走物理删点，载荷不承载需要事后纠正的状态。旧载荷必须重建/显式迁移，不把空键或旧 viewer 角色回退成全空间可读。

### 对象也保持精简

复用 document-contracts 的 DocumentSnapshot、ai-contracts 的 EvidenceItem/SourceReference/EvidenceBundle。配置和检索继续使用 IndexOptions 与 KnowledgeRetriever；新增格式输入 RagDocumentSource、DocumentParseOptions 和平台无关 ImageStorage，源码与完整示例见包 README。不另建向量存储接口或 SDK 类型体系。

```ts
import type { DocumentSnapshot } from "@zhishu/document-contracts";
import type { EvidenceBundle, EvidenceItem } from "@zhishu/ai-contracts";

export interface IndexOptions {
  collectionName: string;
  embeddingFingerprint: string;
  dimensions: number;
  metric: "cosine";
  normalizerVersion: string;
  chunkerVersion: string;
  aclKeyVersion: string;
  targetTokens: number;
  maxTokens: number;
  overlapTokens: number;
}

export interface KnowledgeRetriever<Scope> {
  retrieve(input: {
    query: string;
    scope: Scope;
    contextTokenBudget: number;
    signal: AbortSignal;
  }): Promise<EvidenceBundle>;
}

export declare function prepareDocumentChunks(
  snapshot: DocumentSnapshot,
  options: IndexOptions,
): Promise<readonly EvidenceItem[]>;
```

Scope 是应用在服务端创建的授权上下文，不是模型或浏览器可提交的权限声明。具体构造参数在实施时按选定的 LangChain 类型收敛；本节不另外维护一套 SDK 类型体系。

## 3. 文档分块与来源定位

原生正文直接读取可信 DocumentSnapshot。首期以单个可寻址 Block 为边界，长段落用现成 splitter 切分，保存对应原文 UTF-16 半开区间；不跨块拼装需要多套来源映射的大 chunk。标题路径可作为检索前缀，但不能冒充原文摘录。

列表只遍历一次，保留层级上下文；代码优先按行切分。原生、GFM 和 HTML 表格保留行关系与表头上下文，优先按行切分；原生合并单元格展开到规范化网格。原生表格以表格 blockId 定位，外部文档以 sectionId 定位，区间对应 prepareDocument 返回的规范化 blocks 文本。CSV 支持 BOM、引号内逗号/换行、转义引号、重复表头、可选分隔符和无表头模式，公式作为文字保留。

图片通过公开 ImageStorage.readImage/uploadImage 适配任意 OSS。内嵌 data URI 直接解码，知书 assetId、外部 URL 和相对路径由宿主授权读取；包不自行下载任意网址或读取本地路径。实际类型检测、SHA-256 去重和大小/数量预算后调用上传接口，将解析结果的图片替换为稳定 URL，再执行分块/Embedding。原始知书正文继续保留 assetId，不新增持久化图片 URL 属性。上传失败和取消不返回成功结果，已有对象的生命周期由上传适配器管理。

prepareDocument 同时返回规范化全文、逐块文本、EvidenceItem[] 和上传清单。图片链接作为完整单元保留，预算不足时明确失败。上传清单参与派生来源版本，内部 rag-parser-v2 进入索引指纹，因此旧的单元格分块索引必须重建。外部来源可通过 writeDocumentIndex 的 source/version/parsing 参数走同一授权索引链路，版本与实际资源权限由宿主提供。OCR、视觉内容理解和 Word/PDF 二进制解析仍后置。

分块预算从 target 500、max 800、overlap 80 tokens 起测；标题和重复上下文也计入预算。模型返回向量数量、维度与有限数值需要验证。缓存向量属于后续优化，首期不新增 Embedding 缓存表。

SourceReference 的 sourceId 对应 documentId，snapshotId 可以由文档 generation/durableSeq/Schema/摘要确定性编码产生，都是值引用，不代表新增来源或快照记录。研究证据与最终引用复用相同的来源结构。

## 4. 索引更新，不单独建任务表

当前 JSON 在 document_generations 的正文事务中同步提交，已删除投影 outbox 与 Worker。RAG 独立发现正文序号、元信息和索引指纹变化并构建，不进入正文事务。2026-12-02 升级快照 ID 算法及配置指纹，忽略旧 snapshotRevision 输入；迁移撤销旧索引发布身份与租约，所有旧证据须重新检索，索引重建后恢复覆盖。

Worker 用 SELECT FOR UPDATE SKIP LOCKED 和租约领取同一索引行。正文/配置/授权键目标变化都使旧构建无法发布，一律走新构建。策略视图与正文版本由同一可信视图固定，发布时再次核对。

1. 正文构建领取新 buildingIndexVersion/leaseToken，加载最新可信投影；投影滞后则退避。
2. 事务外分块/Embedding，使用新 point ID 和锁定版本支持的 insert_only 写入完整切片与初始资源键，等待完成并核对摘要。重传忽略已有 ID，禁止旧普通 upsert 覆盖已发布载荷，见[官方 Update Mode](https://qdrant.tech/documentation/manage-data/points/?q=batch)。
3. PostgreSQL 重新核对文档有效性、正文/配置目标和 leaseToken/buildingIndexVersion，才发布 activeIndexVersion；目标已再次变化则保留 pending，不覆盖新目标。
4. 失败重试留在原行。旧 Worker 无法发布；按明确废弃 indexVersion 清理，先核对当前 active/building，不能删除其他仍可能发布的构建。

空文档允许零片段。删除/撤出索引保留 tombstone，文档硬删除后不级联丢失清理责任；确认旧 Worker 结束、Qdrant 清理完成才删除该记录。跨服务没有原子事务；Qdrant wait/ordering 不能代替业务版本条件，见[一致性说明](https://qdrant.tech/documentation/scaling/consistency-guarantees/)。

### 4.1 高频成员变更仅更新授权关系

普通加人、踢人、角色/文档 action 调整，仅提交 PostgreSQL 关系与审计，定向失效受影响主体的权限上下文/协同会话/AI 交付；下一次请求重算查询键。不等待 Qdrant、不更新 points、不重传向量、不调用 Embedding。个人共享首次加人也使用预置 document 键，不需切换 payload。

相同内容的 no-op/幂等重放不反复触发失效；批量操作使用有大小上限的业务命令。不同文档可并行，同一热点关系仍受 PostgreSQL 行锁约束，需有界准入/排队，不能为 2,000 名员工创建 2,000 个数据库连接，也不能让热点锁等待占满连接池。新增权限不踢无关会话，撤权定向通知并由每次受保护操作重新检查；通知不能是唯一安全依据，多实例传播失效的要求仍需落实。

只有 accessMode、个人归属主体或空间归属等使稳定键变化时，才需要 Qdrant 同步。同步方式是重建该文档，不是修改已发布 points；因此这里要控制的是重建的合并窗口与并发，而不是 payload 追平。可按文档短窗口合并最新的键目标，窗口/最大等待与失败退避分开；它不用于每次成员修改。参数与完成时延经过测试确定，不预先承诺 SLA。

### 4.2 授权键变化通过重建收敛

正文与模型配置不变而仅稳定授权键变化时，应用推进 document_indexes 目标，Worker 领取新 indexVersion 重新构建该文档：

1. 从当前业务规则编译少量 readAclKeys，不枚举空间/文档全部成员；应用侧盖章与签发使用同一条判定，不会各写一套规则。
2. 新 indexVersion 按 insert_only 一次性写入正文、向量与这组键；旧 activeIndexVersion 在新版本发布前继续可检索，因此不存在改了一半的中间载荷。
3. PostgreSQL 以 leaseToken、活动版本和头部条件发布新版本；旧 indexVersion 由清理流程删除，先核对当前 active/building。
4. 跨空间移动与 accessMode 切换都已递增 documents.metadataRevision，当前实现由同一条脏检测触发重建，不需要额外的策略修订号；键语义本身变更递增 aclKeyVersion，配置指纹随之改变，全部旧载荷自动判定过期。

锁定版本必须验证 insert_only、多副本及旧写入晚到。只有模式/归属变更才承担与该文档切片数成正比的重建成本；普通成员关系变更的 Qdrant point 更新数为零。重建可复用向量的前提仍是分块、前缀、实际 Embedding 输入摘要和模型完全一致，标题前缀变化不能只比较原文。

### 4.3 容量与迁移验收

2,000 人在线、2,000 个同时在途请求、持续 2,000 次写入/秒是不同负载。当前无相应实测；默认单实例连接池上限 10 不是容量结论。分别测试分散文档、同一空间/文档热点、持续阶梯负载，并固定员工/空间/文档数、切片数、直接授权数量和硬件，同时运行编辑与检索。

记录成功吞吐、接纳/拒绝数、P95/P99、连接池/锁等待、授权键解析与过滤字节、撤权拦截、重连数，以及模式变化的重建追平时延。普通成员增删须验证 Qdrant points/vector/Embedding 更新为零；429/超时单列，不算成功吞吐。容量目标通过测试前约定的场景与结果确认。

旧文档统一按 restricted 回填，保留原文档 owner/显式授权，不因增加 kind/accessMode 自动开放给所有空间成员。团队 space 继承由显式选择启用；个人空间分类和 owner 一致性也需确认，不能按“某用户创建了空间”自动认定为个人。所有 HTTP/WS/搜索/协同写入/导出/AI 共用同一新授权策略，不能仅把 Qdrant 改成继承而其他接口继续旧规则。未完成模式回填、payload 重建和越权验收前，不启用新检索键。

## 5. 检索、权限与新鲜度

应用只交付当前 activeIndexVersion 且 generation/durableSeq/metadataRevision/配置与业务头部一致的正文。Qdrant 资源键是召回过滤投影，不是权限权威库；知道 space/user/document ID 不授予访问。

最小流程：认证/选定范围 → 从当前关系解析可用键 → query Embedding → Qdrant 按 tenant/范围/稳定键检索 → 候选 ID/分数/最小版本字段 → PostgreSQL 批量复核当前模式、成员/直接授权及正文发布版本 → 按精确 point ID 取 Qdrant 文本 → 定位/摘要/预算 → EvidenceBundle。首轮 with_payload 不取正文、标题或授权名单，原始候选不对外展示；先授权再送 reranker/LLM。

不能用浏览器传入的 spaceId 列表或长效 JWT 的旧成员声明直接生成键。第一阶段按请求读取当前关系；若以后缓存，必须处理可靠失效与撤权一致性，最终复核仍走主库或能证明已追上变更的一致性读，不使用固定 TTL 的旧允许缓存。批量复核避免每个切片单独查询 SQL。

普通成员变更不改变稳定键，因此已有索引下新授权可在下一次关系读取后参与搜索，撤权者下一次解析不再获得对应键；定向通知停止其在途后续交付。已经交付的文本无法收回，模型使用前、最终结果和引用打开仍复核。仅模式/归属变化涉及重建时延；旧键偶尔召回也须被当前业务检查拦截，新版本尚未发布时允许少结果。

旧构建/候选可能占 Top-K，允许有界扩大候选、排除已处理 ID；达到时间/数量上限返回不足，禁止放宽 tenant、范围或资源键。关键词、混合召回与重排遵守相同授权。删除/移动/新 generation 先由当前业务状态排除，后异步清理。全文/历史回看走原文档能力，不承诺保留任意旧来源独立快照。

Qdrant 是私有服务依赖，不向浏览器或模型工具暴露密钥/直连接口。首期不缓存带正文的完整答案，不增加检索权限事实表或单独 ACL collection。

## 6. 部署、模型升级与后置能力

SQL schema/migration 保留在 apps/app-server/database，Qdrant collection 与 payload 索引由应用的显式初始化/升级流程管理，普通请求不自动建 collection。配置包含 QDRANT_URL、服务端 QDRANT_API_KEY、QDRANT_COLLECTION 及超时/批量/候选上限；未启用 RAG 的独立文档模式不要求 Qdrant，OpenAPI 离线导出不连接它。

索引 Worker 可用同一服务包的独立入口，停止、租约和有界并发由应用管理；仅通过 document_indexes 领取/重建。RAG 不使用 LangGraph checkpoint；AI 研究的 PostgresSaver 仍在现有 PostgreSQL 的独立 schema 中。全部启用后共六张新增 SQL 表与一个 Qdrant collection，不增加消息中间件、检索 ACL 表或 IndexProfile 管理系统。

模型、维度、存储精度与 Qdrant 配置一并验证。相同配置空间内升级通过新指纹重新构建；不同维度/距离等不兼容变更创建新 collection 并显式更新配置、重建，首期接受可用性下降。不要直接向旧 collection 写不同维度，也不提前实现多 profile 零停机切换。

Qdrant 可独立备份以缩短恢复时间，切片/向量/ACL payload 都按正文敏感数据保护；权威正文与 ACL 可从 PostgreSQL 重建。Qdrant 备份恢复或丢数据后先将相关索引状态置为待核对/重建，核对实际 points 和完整版本后才恢复检索，不能继续信任 PostgreSQL 旧的“已同步”标记。

外部 PDF/Word、Docling 解析、独立来源同步、复杂片段拼接和完整历史证据回看后置。实际出现这些需求时，再决定是否拆 knowledge_sources 或不可变来源快照表，不能先把规划都变成表。

## 7. 交付与验收

RG-01：真实 LangChain 分块/Embedding、Qdrant point 和 Block 定位，覆盖中文、代码/表格、重复标题、空文档和无损序列号。

RG-02：一张索引表和一个 collection 验证租约/条件发布、部分写入、旧 Worker 晚到、insert_only 重放不覆盖已发布载荷、Top-K 挤占、tombstone、清理竞争和恢复后的重核。

RG-ACL：验证团队继承、个人单篇分享、restricted 文档、不同空间的不同角色、同租户直接分享、跨租户同名 ID、非成员 viewer 回退、空查询键、客户端伪造键、模式切换与移动、在途撤权/缓存来源恢复。禁止把个人单篇分享变成 owner 的整个个人空间权限，旧文档回填不能扩大访问。

RG-LOAD：测试 4.3 的负载矩阵；普通加人/踢人/角色变更不触发 Qdrant 写入或 Embedding，热点 SQL 有界，定向失效不反复踢无关用户。大量 restricted 文档的键解析/拆批和资源模式变更需单独测量。

RG-03：固定中文问题/gold sources，报告 Recall@K、引用正确性、无答案识别、P95、成本。此项需要实际模型与业务语料，当前不将确定性向量测试视为语义质量验收。包测试运行 `pnpm test:ai`，设置隔离实例的 `QDRANT_TEST_URL` 后启用真实 Qdrant 测试；测试 collection 使用随机名称并在 finally 删除。
