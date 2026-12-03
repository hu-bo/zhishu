# 知书数据库与持久化精简方案

## 单公司模型补充（2026-12-03，当前实现）

在下文 33 表 / 345 字段的精简阶段基础上，已移除 31 个 `tenant_id` 字段，并为 `identity_profiles` 增加自增数字 `id`，当前为 **33 表 / 315 字段**。下文的逐表数量与迁移记录保留当时阶段含义。

- `identity_profiles.id` 为本地用户主键，`identity_id` 唯一存放已验证的 Casdoor 身份标识。所有业务用户关联使用本地数字 ID 与用户外键，不新增用户表或租户注册表。
- 移除租户复合主键、查询/索引维度、协同和访客票据中的租户字段。空间、文档、来源及会话的外键约束与当前授权检查继续生效。
- API、成员选择、离线缓存、协同主体、评论/正文提及、通知、审计及助手会话同步使用本地用户 ID。文档 v8 的提及属性为 `userId: number`；不保留字符串身份转换分支。
- RAG 按空间、文档和当前授权键过滤，候选与证据继续复核权威权限和版本。重建旧索引及离线缓存。
- 按用户要求，本轮不改写或生成 migration，也不操作业务数据库。自行清空旧表后使用服务端 `db:push` 从当前模型建表并安装 `database/authorization-hooks.sql`。本轮不以 migration 历史作为空库初始化依据。

状态：按最终选择完成代码与新增迁移，已在当前配置的空库完成初始化。实施与验收日期：2026-12-02～03。维护范围：app-server 的数据库、文档持久化、授权与 AI 存储。

> 2026-12-03 迁移历史重建后的修复：当前入口为 `0000_curvy_lily_hollister` 空库基线与 `0001_authorization_hooks`。基线中被外键引用的 8 组唯一索引已从源 Schema 改为唯一表约束，避免外键先于独立索引创建的 42830 错误。0001 保留不能由表 Schema 自动生成的授权/身份触发器。下文关于原 0002/0003 增量升级的内容为历史验收记录，不适用于当前重建后的迁移目录；现有旧库不能直接套用空库基线。本次已在独立 PostgreSQL 16 上验证初次迁移、重复迁移和 9 个授权/身份触发器，真实多连接与 WebSocket 权限回归 20 项通过；现有文档、权限、AI、架构及 lint 检查通过。

2026-12-03，用户确认目前没有数据后，已在当前配置的 `127.0.0.1:15000/zhishu` 执行现行三份迁移。执行前 public 业务表为 0；执行后为 33 张业务表、9 个授权/身份触发器、0 个 `legacy_*` 关系、0 张含业务行的表。仅初始化该空库，其他数据库未操作。

本次按最终选择实施 **S01～S06、O01、O02**；S07 不采用，O03/O04 延后。工作树基线 **37 张表、370 个字段 → 33 张表、345 个字段**，净减少 4 张表、25 个字段。下文包含原调研方案，未采用项目的收益不计入实施结果。

- 正文 JSON 现在保存在 `document_generations.content`，随 `durable_seq` 原子更新；generation/version 检查点分别进入所属表。正文与版本列表显式选取元信息，Yjs 字节与后续增量仍是重放来源。
- 删除投影 outbox、投影 repository、Worker、队列健康指标及专用 smoke。提及通知先读取锁内上一版 JSON，再提交当前正文，重放不重复通知。
- `personalOwnerId` API 继续按个人空间的 `created_by` 派生。附件只存 `actual_size`：完成前用于配额预留和预签名限制，完成后必须等于已验证对象大小；`completed_at` 是唯一完成时间。旧附件状态保留。
- O01 从存储、输出和输入契约中完整删除 `snapshotRevision`，不保留旧输入解析或丢弃字段的兼容分支；快照使用 generation/sequence。RAG 使用当前快照身份，已退役的索引与旧证据须重新构建、检索；重建前显示索引尚未就绪。
- 新增 `0002_database_simplification.sql`，先检查、回填，再删除来源表列。新增 `0003_authorization_hooks.sql` 补回迁移基线重整遗漏的授权/身份触发器；代次授权事件只记录身份和状态，不带合表后的正文或检查点。

升级须停止全部 API 和 Worker，先备份，再运行 `pnpm --dir apps/app-server projection:backfill --offline`，逐代次重建当前及退休代次的 JSON（校验检查点哈希和连续增量）；不兼容或缺失数据会失败。然后显式运行 `db:migrate` 并启动新版本。迁移也可直接使用精确序号的已发布 JSON 或 outbox 载荷回填；缺失/滞后、附件大小冲突、不可合并的旧时间都会阻止删表。离线修复脚本同时支持合表前后结构。恢复旧二进制需要恢复备份与旧结构，不能仅回滚应用。

前期验证使用隔离测试库；当前配置的空库现已完成初始化。真实 PostgreSQL 多连接、WebSocket 和离线升级已验证；性能测量为本机 SQL 路径对照，仍需部署环境验证完整链路。验收与限制见第 10 节。

- 当前验证：核心权限/身份/正文/架构回归 37 项、真实 PostgreSQL 多连接与 WebSocket 21 项、社区 114 个 HTTP 检查、知识库/应用/AI 冒烟、真实 Qdrant 9 项、AI 全套测试及独立消费检查通过；前后端构建与 API 生成漂移检查通过。验证使用隔离测试实例，业务库未操作。

## 1. 二次调整入口

下表“最终选择”为本次实施范围；后续调研章节保留原始推荐与取舍。

| 编号 | 议题                                                        | 推荐                                      | 最终选择与调整意见   |
| ---- | ----------------------------------------------------------- | ----------------------------------------- | -------------------- |
| S01  | 删除 `workspaces.personal_owner_id`，按空间类型从创建者派生 | 采用                                      | 采用                 |
| S02  | 删除 `assets.uploaded_at`，保留完成时间                     | 采用，先核对历史数据                      | 采用                 |
| S03  | 正文事务同步写 JSON 投影，删除 `document_outbox`            | 优先实施，先验证写入延迟与失败回滚        | 采用                 |
| S04  | generation 检查点合并进 `document_generations`              | 采用，保留独立检查点序号                  | 采用                 |
| S05  | version 检查点合并进 `document_versions`                    | 采用，保留延后生成能力                    | 采用                 |
| S06  | JSON 投影合并进 `document_generations`                      | 在 S03 后采用，先保留 `snapshot_revision` | 采用                 |
| S07  | 收藏与最近访问合成用户文档状态表                            | 可采用，排在正文链路之后                  | 不采用               |
| O01  | 退役独立的 `snapshot_revision`                              | 延后至契约与 RAG 指纹迁移                 | 采用                 |
| O02  | 合并附件声明大小与实际大小                                  | 延后，需核对历史数据及写入边界            | 采用，只保留实际大小 |
| O03  | 删除 `ai_events.entity_id`，从事件载荷推导                  | 可延后，收益较小                          | 延后                 |
| O04  | 清理附件旧上传状态                                          | 延后至历史状态处理完成                    | 延后                 |

## 2. 基线与范围

基线为当前工作树的 `apps/app-server/database/schema/*.table.ts`：37 张业务表、370 个字段。工作树包含上一轮字段精简和迁移历史整理的未提交改动；实施时应重新核对基线，不回写已发布 migration。

本方案保留协同编辑、durable ack、离线恢复、历史版本、权限撤销、附件访问、知识检索和统一助手。允许通过合表改变查询方式，但性能影响需实测。正文 JSON 继续由协同状态派生，应用不能通过新建的全文保存接口覆盖协同正文。

本方案未连接业务数据库，尚需核对历史字段差异、投影积压和旧上传状态。源码中存在外键、租约、哈希或修订号时，先确认它承担的约束，再决定存储位置。

当前实现入口：

- [文档与权限表定义](../../apps/app-server/database/schema/document.table.ts)、[AI 表定义](../../apps/app-server/database/schema/ai.table.ts)、[原生执行存储](../../apps/app-server/database/schema/ai-native.table.ts)。
- [正文写入事务](../../apps/app-server/src/modules/documents/document.repository.ts)、[投影读写与队列](../../apps/app-server/src/modules/documents/document-projection.repository.ts)、[历史重放与压缩](../../apps/app-server/src/modules/documents/document-history.repository.ts)。
- [当前授权规则](../authorization.md)、[服务端现行说明与上一轮盘点](app-server.md)。

## 3. 开源案例与采用边界

以下参考固定到调研时的提交。案例只能证明对应实现的选择；是否适合知书，仍取决于当前协议、权限与恢复要求。

| 案例                         | 已核对的实现                                                                                                   | 适合借鉴的部分                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docmost，`28dafef2d152`      | `pages` 保存 JSON、Yjs 二进制和文本投影，保存流程可在同一事务内更新 JSON 与 Yjs 状态                           | JSON 投影可随持久化事务更新，减少单独转存流程。[表定义](https://github.com/docmost/docmost/blob/28dafef2d1527d1f5361a40b705b93953364bf4f/apps/server/src/database/migrations/20240324T086300-pages.ts)、[保存实现](https://github.com/docmost/docmost/blob/28dafef2d1527d1f5361a40b705b93953364bf4f/apps/server/src/collaboration/extensions/persistence.extension.ts) |
| AFFiNE，`5b779b42fa03`       | `Snapshot` 保存快照，`Update` 保存增量，`SnapshotHistory` 直接携带历史快照字节                                 | 保留检查点、增量与历史，评估将内容直接放进所属记录。[Schema](https://github.com/toeverything/AFFiNE/blob/5b779b42fa036f7a29fa7913ce8a2ef2c44bb094/packages/backend/server/schema.prisma)                                                                                                                                                                               |
| HedgeDoc 1.x，`7e4a59406ac8` | 当前 Markdown 正文保存在 Note，历史正文及差异保存在 Revision                                                   | 当前正文与历史版本分别承载内容；其 Markdown/OT 模型与知书不同，不按其表数量设目标。[Note](https://github.com/hedgedoc/hedgedoc/blob/7e4a59406ac8cbeaeb7cf15e9a1e5767fffa88af/lib/models/note.js)、[Revision](https://github.com/hedgedoc/hedgedoc/blob/7e4a59406ac8cbeaeb7cf15e9a1e5767fffa88af/lib/models/revision.js)                                                |
| Outline，`307b385a98d5`      | Document 的 JSON 与 Yjs 状态在事务内更新，`stateGeneration` 防止旧代次覆盖当前状态；Revision 直接保存历史 JSON | 合并存储载体，同时保留代次隔离和明确的历史记录。[保存实现](https://github.com/outline/outline/blob/307b385a98d56e95657797227660cf2ec080a664/server/commands/documentCollaborativeUpdater.ts)、[Revision](https://github.com/outline/outline/blob/307b385a98d56e95657797227660cf2ec080a664/server/models/Revision.ts)                                                   |

Outline 当前为 BSL 公开源码案例，许可本身声明其不属于开源许可；此处只用于设计比较。[许可原文](https://github.com/outline/outline/blob/307b385a98d56e95657797227660cf2ec080a664/LICENSE)

Hocuspocus 支持通过持久化 hook 保存、加载协同状态，但其示例不等于知书的 durable ack、撤权与恢复协议。Yjs 更新具备幂等性，业务回执、通知等副作用仍由应用保证。[Hocuspocus 持久化](https://tiptap.dev/docs/hocuspocus/guides/persistence)、[Yjs 更新语义](https://docs.yjs.dev/api/document-updates)

## 4. 主方案

### S01 删除个人空间所有者的重复存储

当前 `workspaces_personal_owner_check` 已约束：个人空间的 `personal_owner_id` 非空且等于 `created_by`；其他空间的该字段为空。

建议删除物理列，所有读取统一按以下规则派生：

```text
kind = personal：personalOwnerId = created_by
其他类型：personalOwnerId = null
```

保留 `owner_identity_id`，用于团队空间所有权转移。这里不改变文档 `created_by` 的授权含义，也不把文档创建者变成权限事实。

同步调整个人空间查询、权限 SQL、策略映射、数据库函数或触发器中的列引用。现有 API 若继续返回 `personalOwnerId`，在查询投影或响应边界派生，避免为删数据库列强制修改客户端协议。迁移前确认已有约束有效且无异常数据。

收益：净减少 1 个字段，减少个人所有者的重复写入与读取分支。

### S02 合并附件上传完成时间

当前 `AssetRepository.finalizeUpload` 在上传验证成功后，将 `uploaded_at` 与 `completed_at` 同时设为同一个时间。当前业务读取 `completed_at`，未发现读取 `uploaded_at` 的正常业务入口。

建议删除 `uploaded_at`，保留 `completed_at`。上线前按附件状态检查两列是否存在不同值或单列有值的旧记录；出现差异时，先明确需要保留的历史语义，再决定转换方式。

本项保留 `status`、上传期限、声明大小、实际大小与哈希；旧上传状态的清理放在 O04 单独处理。

收益：净减少 1 个字段及重复写入。

### S03 删除正文 JSON 投影转存队列

当前正文持久化调用 `insertProjectionOutbox` 时已经持有完整 JSON。事务先把 JSON 写入 outbox，后台 Worker 再发布到投影表，并维护领取、租约、重试、死信和完成状态。

建议在现有正文写入事务内直接更新 JSON 投影，与协同更新、generation 序号及相关业务记录原子提交。第一阶段保留投影表本身，便于将流程调整与合表分开验证。

```mermaid
flowchart LR
  A[协同更新与正文校验] --> B[现有授权及文档事务]
  B --> C[写增量与持久化序号]
  C --> D[写 JSON 投影及关联业务记录]
  D --> E[事务提交]
  E --> F[返回 durable ack]
```

实施要求：

- 继续使用既有授权锁、文档行锁和 generation 校验，保持锁顺序。
- JSON 必须对应本次持久化序号；投影写入失败时整笔事务回滚，不发成功回执。
- 覆盖普通编辑、导入、复制、版本恢复、内容迁移和结构操作等正文写入入口。
- 保留从 Yjs 重建派生 JSON 的离线修复能力，复用现有重放与转换，不维护第二套正文事实。
- RAG 构建继续使用独立任务状态；模型与向量存储不进入正文事务。

完成替代后删除 `document_outbox`、`DocumentProjectionWorker`、仅服务该队列的领取/重试逻辑、装配、健康指标及旧 smoke 流程。相关现有测试改为验证新的事务行为，队列特有用例随队列删除。

收益：减少 1 张表、14 个字段，以及一套投影任务状态机。当前投影 repository 与 Worker 共 358 行，但读取、修复等能力仍需保留，不将该行数全部算作净删除量。

性能取舍：JSON 生成已在现有链路中发生；变化主要在数据库写入位置。应比较提交耗时、锁等待、WAL 与长文档表现，不预设性能改善。若写入延迟不可接受，可保留独立投影表，并继续评估队列是否确有必要。

### S04 generation 检查点合并进代次记录

`document_generation_checkpoints` 的主键为 `(document_id, generation_id)`，每个 generation 最多一个检查点；generation ID 本身全局唯一。

建议将检查点内容合并进 `document_generations`，新增：

| 目标字段                 | 来源                   | 语义                                           |
| ------------------------ | ---------------------- | ---------------------------------------------- |
| `checkpoint_seq`         | 原检查点 `durable_seq` | 检查点覆盖到的序号，不能复用当前 `durable_seq` |
| `checkpoint_state_bytes` | 原 `state_bytes`       | Yjs 检查点二进制                               |
| `checkpoint_state_hash`  | 原 `state_hash`        | 二进制完整性校验值                             |
| `checkpoint_created_at`  | 原检查点 `created_at`  | 检查点生成时间                                 |

四列同时为空表示尚未生成检查点；存在时必须完整，且 `0 <= checkpoint_seq <= durable_seq`。原有代次身份、状态、唯一活动代次约束和校验逻辑继续保留。

例如当前 `durable_seq = 120`、`checkpoint_seq = 100`，加载仍需重放 101～120。合表后查询显式选择列，元信息读取不携带检查点字节。

收益：减少 1 张表；原 6 列改为新增 4 列，净减少 2 个字段及一对一 JOIN。

### S05 version 检查点合并进历史版本

`document_version_checkpoints` 以 `version_id` 为主键，每个版本最多一个检查点。

建议在 `document_versions` 增加 `checkpoint_state_bytes`、`checkpoint_state_hash`、`checkpoint_created_at` 三列，允许三列同时为空，继续支持延后生成。版本的 `generation_id`、`durable_seq` 共同确定其内容位置。

版本列表只读取元信息。历史压缩继续遵守原有规则：先为所有将失去增量重放条件的版本保存可验证的检查点，再清空被覆盖的增量字节；全部操作保持事务与并发校验。

收益：减少 1 张表；原 4 列改为新增 3 列，净减少 1 个字段及一对一 JOIN。

### S06 JSON 投影合并进代次记录

依赖 S03。只有 JSON 与 generation 的持久化序号始终在同一事务内提交，才能共享当前 `durable_seq`，移除独立投影序号。

建议把 `document_projection_snapshots` 合并进 `document_generations`，新增 `content`、`projected_at`、`snapshot_revision` 三列：

- 原投影的 `tenant_id`、`document_id`、`generation_id` 不再重复存储；访问通过 generation 关联的文档复核租户和权限。
- JSON 与代次当前序号保持原子对应，移除原投影表单独的 `durable_seq`。
- 首期迁移保留现有 `snapshot_revision` 值及其递增语义，避免合表同时改变快照契约。退役计数器放在 O01。
- 移除投影表复合外键后，保留 generation 到文档的外键和等价的授权查询边界；禁止只凭 generation ID 向调用方返回正文。

切换前逐代次追平 JSON 到对应持久化序号。已有投影落后、outbox 为 dead 或载荷缺失时，使用检查点与增量重建并核对内容；无法兼容读取或无法重建的代次阻止切换，不能用空 JSON 补齐。

收益：减少 1 张表；原 7 列改为新增 3 列，净减少 4 个字段。若 O01 一并完成，则净减少 5 个字段。

### S07 收藏与最近访问合并为用户文档状态（最终不采用）

两表主键均为 `(tenant_id, document_id, identity_id)`，列表分别 JOIN 两次。

建议新增 `document_user_states`：

| 字段             | 约束或语义                              |
| ---------------- | --------------------------------------- |
| `tenant_id`      | 租户范围                                |
| `document_id`    | 文档身份，保留租户复合外键              |
| `identity_id`    | 当前用户                                |
| `favorited_at`   | 可空；承接收藏表的 `created_at`         |
| `last_opened_at` | 可空；承接最近访问表的 `last_opened_at` |

主键保持三列组合。收藏状态由 `favorited_at` 是否为空派生，无需增加 `is_favorite`。至少一个时间非空；两者都为空时可删除状态行。分别保留按用户、收藏时间及最近访问时间查询所需的索引。

取消收藏只清空收藏时间，打开文档只更新访问时间；并发 upsert 只修改所属列，避免用旧整行覆盖另一项状态。合并历史数据使用两表主键的并集，保留各自时间及当前排序行为。

收益：两张各 4 列的表合成一张 5 列表，减少 1 张表、3 个字段和一次列表 JOIN。

## 5. 可选项

| 编号 | 方案                                                                 | 收益                      | 采用条件                                                                                                                                                                            |
| ---- | -------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| O01  | 删除物理 `snapshot_revision`，快照身份统一到 generation 与持久化序号 | 再减少 1 个字段和计数更新 | 处理 `document-contracts`、API、公开分享及独立消费兼容。`sourceSnapshotId` 当前对完整来源对象计算摘要，不能直接改变字段后继续复用原索引与证据身份；明确兼容期、重建与旧证据失效规则 |
| O02  | 将 `declared_size`、`actual_size` 合成一个 `size`                    | 再减少 1 个字段           | 当前完成接口要求实际大小等于声明大小。需确认旧数据满足关系、所有入口都验证存储对象、配额预留仍成立；ready 前表示声明值，ready 后表示已验证值                                        |
| O03  | 从事件类型及载荷派生 `ai_events.entity_id`                           | 再减少 1 个字段及重复传参 | 为每类事件明确推导规则；实体事件取载荷中的 ID，会话事件取 `conversation_id`；核对历史载荷并保留 SSE 外部契约                                                                        |
| O04  | 收缩附件旧上传状态和兼容分支                                         | 减少状态数量，不减少字段  | 当前代码注明 `uploaded`、`failed` 已不再由新流程写入。先核对各旧状态及对象存储事实，处理完在途和异常记录，再调整约束与清理逻辑                                                      |

本次已采用 O01/O02，合计 345 字段；O03/O04 延后。O04 不能仅按状态名批量转换历史记录。

## 6. 目标模型与收益口径

正文链路当前 8 张表：`documents`、`document_generations`、`document_generation_checkpoints`、`collaboration_updates`、`document_versions`、`document_version_checkpoints`、`document_projection_snapshots`、`document_outbox`。

完整采用 S03～S06 后收敛为 4 张：

| 目标表                  | 内容                                                                           |
| ----------------------- | ------------------------------------------------------------------------------ |
| `documents`             | 文档标题、目录、标签、访问模式及元信息修订                                     |
| `document_generations`  | 原代次字段，加 JSON 正文、投影时间及可空的四个检查点字段，共 13 列；O01 已采用 |
| `collaboration_updates` | 增量、去重身份和持久化回执信息，共 9 列                                        |
| `document_versions`     | 原版本字段，加可空的三个检查点字段，共 12 列                                   |

`content` 始终是对应 generation、durable sequence 的派生 JSON；Yjs 检查点与后续增量继续承载协同状态。两种表示在同一事务边界下维护，不开放独立的 JSON 正文写入路径。

| 项目                       | 表净减少 | 字段净减少 |
| -------------------------- | -------- | ---------- |
| S01 个人所有者             | 0        | 1          |
| S02 附件完成时间           | 0        | 1          |
| S03 投影队列               | 1        | 14         |
| S04 generation 检查点      | 1        | 2          |
| S05 version 检查点         | 1        | 1          |
| S06 JSON 投影，含 O01      | 1        | 5          |
| O02 附件大小               | 0        | 1          |
| S07 用户文档状态（不采用） | 0        | 0          |
| 合计                       | **4**    | **25**     |

本次最终模型：33 张表、345 个字段，已含 O01/O02，未含 S07；检查点时间与校验字段保留。代码收益相对开工工作树统计，排除测试、迁移、生成物和文档，见第 10 节。

## 7. 全部 37 张表的处置

“保留”表示本方案保留其职责，不代表未来每个字段都不可调整。现行字段数以本次源码基线为准。

| 表                                | 基线字段数 | 建议处置                                                       |
| --------------------------------- | ---------- | -------------------------------------------------------------- |
| `workspaces`                      | 12         | S01 删除重复的个人所有者列；保留团队所有者、授权修订与离线策略 |
| `catalogs`                        | 11         | 保留目录结构、排序及继承边界；本方案不改为页面树               |
| `knowledge_preset_installations`  | 6          | 保留，删除示例后仍需防止重新播种                               |
| `documents`                       | 15         | 保留元信息；状态、删除时间、元信息修订各有用途                 |
| `document_audit_events`           | 9          | 保留文档审计，与跨实例撤权事件职责分开                         |
| `document_migration_snapshots`    | 11         | 保留迁移步骤及历史内容证据；保留周期可另行讨论                 |
| `api_idempotency_records`         | 9          | 保留原请求摘要、响应与期限，保障重试语义                       |
| `document_favorites`              | 4          | 保留；S07 不采用                                               |
| `document_recents`                | 4          | 保留；S07 不采用                                               |
| `document_shares`                 | 10         | 保留分享种类、期限、撤销及历史接受次数                         |
| `document_generations`            | 7          | S04、S06 承接检查点和 JSON；保留代次隔离                       |
| `document_generation_checkpoints` | 6          | S04 合并后删除表                                               |
| `document_versions`               | 9          | S05 承接历史检查点；保留名称、类型、作者和定位序号             |
| `document_version_checkpoints`    | 4          | S05 合并后删除表                                               |
| `collaboration_updates`           | 9          | 保留增量与两种更新哈希，压缩后继续保留回执身份                 |
| `document_projection_snapshots`   | 7          | S06 合并后删除表                                               |
| `document_outbox`                 | 14         | S03 完成同步投影后删除表                                       |
| `assets`                          | 15         | S02/O02 删除重复时间和声明大小；旧状态 O04 延后                |
| `asset_references`                | 7          | 保留代次、序号、资产与块关联，支持访问及历史恢复               |
| `identity_profiles`               | 6          | 保留可信身份投影，`active` 参与授权                            |
| `workspace_invitations`           | 11         | 保留 token 摘要、接受主体、撤销及到期事实                      |
| `notifications`                   | 11         | 保留独立通知与幂等键，资源删除后通知仍可存续                   |
| `document_comments`               | 7          | 保留评论和提及对象，当前正文文本不能完整替代提及身份           |
| `resource_acl`                    | 11         | 保留租户、资源外键及授权来源，不改为失去外键的通用资源字符串   |
| `authorization_events`            | 9          | 保留，跨实例消费者依赖有序事件撤销会话                         |
| `role_permissions`                | 9          | 保留空间内策略覆盖；删除需先决定取消相应产品能力               |
| `ai_conversations`                | 15         | 保留会话身份、范围、配置及上下文修订                           |
| `ai_runs`                         | 18         | 保留任务状态、幂等、attempt、租约及 fencing                    |
| `ai_messages`                     | 11         | 保留阶段提交、客户端消息身份及生成尝试                         |
| `ai_artifacts`                    | 16         | 保留审阅、应用状态与正式写入回执                               |
| `ai_events`                       | 7          | 保留回放职责；实体 ID 可按 O03 推导                            |
| `ai_sessions`                     | 10         | 保留执行恢复日志；`next_seq` 参与并发检查和轻量计数读取        |
| `ai_image_jobs`                   | 10         | 保留外部副作用状态，结果未知时不能盲目重放                     |
| `qa_sites`                        | 18         | 保留站点业务修订与访问凭据修订的不同失效范围                   |
| `qa_site_sources`                 | 8          | 保留工作区委托来源                                             |
| `qa_site_documents`               | 10         | 保留逐文档批准及来源归属复合约束                               |
| `document_indexes`                | 14         | 保留已发布索引身份、构建租约及来源版本，继续独立于正文事务     |

进一步减少表数量时，可单独讨论自定义角色策略、公开问答审批、逐步骤迁移留痕等能力是否收缩；不将这些能力删除计入本轮无损精简收益。

## 8. 迁移与实施顺序

### 阶段一 删除明确冗余列

执行 S01、S02。先核对历史数据和所有读取、约束、触发器，再新增迁移并修改调用方。外部字段若继续保留，则通过边界派生维持兼容。

### 阶段二 同步投影并退出队列

执行 S03。先在现有投影表上建立事务内写入，覆盖所有正文入口；用隔离环境验证后安排切换。停旧实例和 Worker，冻结旧写入，处理现存队列，并逐代次核对投影与正文持久化序号。

新版本完全不依赖旧队列、派生 JSON 已追平后，再删除队列存储与运行代码。过渡期不能让旧 Worker 与新同步写入破坏投影修订和顺序语义。

### 阶段三 合并内容表

执行 S04～S06。先添加目标列、按原值回填并核对，再切换读取及写入，最后删除旧表。保留当前代次、历史版本、检查点时间与校验值；正文列表等查询统一显式选列。

DDL 回填与 Yjs 重建分别由适合的迁移或维护入口完成。大规模重放不放入长时间持锁的 schema migration。未追平的代次阻止最终切换。

### 阶段四 处理已选择的可选项

本次不执行 S07，收藏与最近访问保留原表。O01 随内容合表处理快照契约与 RAG 指纹失效，O02 随附件检查处理大小字段；O03/O04 延后。

各阶段使用新增迁移，不改写已发布文件。删除列或表前保留可恢复备份，并明确回退读取所需的数据。收缩之后旧二进制通常不能直接回滚；需要恢复兼容结构并重建数据，或采用向前修复。

## 9. 验收与证据要求

在现有测试中扩展必要用例。仅在权限、并发、事务、数据正确性、bug 回归或对外契约范围内增加断言，不为字段名和装配代码增加镜像测试。

| 风险域     | 必须验证的行为                                                                            |
| ---------- | ----------------------------------------------------------------------------------------- |
| 数据迁移   | 空库安装、已有库升级、检查点为空和非空、滞后投影、dead/缺载荷任务、旧上传状态均有明确处理 |
| 正文事务   | 增量、序号、JSON 与关联业务记录一致；投影写失败整笔回滚且无成功 ack                       |
| 并发与权限 | 保持锁顺序；撤权、版本恢复和旧代次更新并发时，非法写入不能提交                            |
| 历史与压缩 | 保存重开、命名/自动版本恢复、延后生成检查点、压缩后恢复及重复更新回执仍正确               |
| 内容链路   | 导入、复制、内容迁移、结构操作、公开分享与导出读取正确版本                                |
| 用户状态   | S07 不采用，收藏与最近访问保留原表及原有语义                                              |
| 契约与检索 | 快照字段、公开响应和独立消费兼容；RAG 证据不误认迁移前后的快照身份                        |
| 性能       | 相同数据与并发下比较提交延迟、锁等待、WAL、正文读取和列表负载，记录长文档结果             |

按实际改动范围使用现有命令：

```sh
pnpm --filter @zhishu/app-server typecheck
pnpm --filter @zhishu/app-server test:architecture
pnpm --filter @zhishu/app-server test:authorization
pnpm --filter @zhishu/app-server test:documents
pnpm test:ai
pnpm check:ai-packages
```

包测试消费编译产物时先按依赖顺序构建。真实 PostgreSQL 多连接、WebSocket 和对象存储链路使用专用测试环境；PGlite 结果不能替代真实多连接验证。

若 API 或公开内容契约发生变化，遵守源定义、OpenAPI、Orval 的生成顺序，并验证相关 `examples/*`。实施验收记录实际净减少的表、字段、手写代码、任务状态和 SQL 往返，以及所有未通过或未执行的检查。

## 10. 实施验收记录（2026-12-02～03）

### 结果与收益

- TypeScript AST 统计当前 Schema：**33 张表、345 个字段**，相对开工的 37/370 净减少 **4 张表、25 个字段**。
- 相对开工文件备份，非测试手写 TypeScript 净减少约 **800 行**，包括 Schema 与维护脚本；排除 SQL migration、生成文件和文档。删除文件为投影 repository、Worker 和队列 smoke，不以拆文件计收益。
- JSON 投影的 pending/processing/done/dead 状态、租约、重试和死信流程全部退出。权限事件和 RAG 仍保留各自独立职责。
- 常规正文事务中，原来的 generation 序号更新、outbox 插入、旧载荷收尾 3 次 SQL，合并为一次 generation 的序号/JSON 更新，净减少 **2 次 SQL 往返/提交**；不计共同的判权、增量和附件逻辑，也不计已取消的 Worker 查询。

### 已通过

- `app-server build`、服务端 lint、前端直接 TypeScript 检查；OpenAPI 离线导出及 Orval 生成。
- `test:architecture`、`test:authorization` 与当前 `test:documents` 通过；当前正文回归 6 项，覆盖服务层格式迁移、版本恢复重开、租户隔离、过期基线和损坏历史拒绝。一次性隔离验证另已覆盖投影失败回滚、重复回执、压缩与检查点校验、延后生成和授权事件正文隔离。
- `pnpm test:ai`：AI/Chat/DSH/插件/运行时/RAG/服务端/前端 Chat 测试通过；真实 Qdrant 用例依其环境条件跳过 1 项。`pnpm check:ai-packages` 的隔离安装、声明和官方助手独立消费通过。
- 独立 PostgreSQL 16 Alpine 临时容器、随机回环端口、无业务数据卷：`test:authorization:postgres` 21 项通过，包含真实多连接排队撤权、WebSocket 合法更新落盘与回执、撤权后及只读伪造更新拒绝。修正旧测试在撤权前采样序号的竞争，基线改在排他锁内读取，另核对被拒更新哈希没有回执和落库。
- `smoke:community` 114 项 HTTP 检查通过，覆盖提及通知与持久化、分享、权限继承、邀请竞争和通知隔离；移除队列等待并补齐限制访问前必须显式保留管理员的夹具。
- PGlite 验证空库安装、迁移重入、检查点非空/为空、字节/哈希/时间保留、附件预留值、滞后 JSON 和索引身份失效；缺载荷、大小冲突与时间冲突会阻止切换。
- 真实 PostgreSQL 合表前离线升级：退休代次检查点与当前代次检查点＋后续增量，缺少 JSON、dead outbox 且缺载荷；`projection:backfill --offline` 重建 2 个代次后 `db:migrate` 成功，JSON 原文保留，当前 seq=2/checkpoint=1 与退休 seq=1/checkpoint=1 均正确。合表后另重建 16 个测试代次成功。

### 性能对照

同一临时 PostgreSQL 实例、两个独立库，分别使用 0001 队列模型与合表模型。相同 64KB/512KB JSON、同文档 1/4 并发，每组 40 次提交，128 字节增量；保留共享授权锁、文档/代次行锁及增量插入，比较原先的 3 次投影相关 SQL 与合并后的 1 次更新。每组另测 20 次正文读取及显式选列的元信息列表。

这是存储 SQL 微基准，未执行真实 Yjs 解析、完整 ACL、HTTP/WebSocket 或旧 Worker，也未独立测量纯锁等待；“锁语句”包括网络往返和 SQL 执行。WAL 为该组提交期间的增量，不含随后模拟的旧投影发布。样本小、未随机交错运行，不据此推断生产吞吐。

| JSON / 并发 | 提交 p50 ms 前→后 | 提交 p95 ms 前→后 | 行锁语句 p95 ms 前→后 | WAL 字节/提交 前→后 | 正文读取 p50 ms 前→后 | 元信息列表 p50 ms 前→后 |
| ----------- | ----------------- | ----------------- | --------------------- | ------------------- | --------------------- | ----------------------- |
| 64KB / 1    | 15.45 → 13.45     | 60.05 → 27.26     | 4.3 → 1.46            | 55529 → 54774       | 2.95 → 2.97           | 1.22 → 1.33             |
| 64KB / 4    | 42.77 → 35.98     | 119.3 → 107.15    | 93.41 → 68.77         | 55533 → 54779       | 3.22 → 3.92           | 1.51 → 1.8              |
| 512KB / 1   | 73.07 → 64.39     | 145.69 → 153.35   | 6.48 → 3.66           | 437753 → 425905     | 16.77 → 20.57         | 1.67 → 1.85             |
| 512KB / 4   | 153.77 → 183.02   | 344.8 → 351.67    | 268.32 → 303.73       | 426634 → 428067     | 16.09 → 20.65         | 1.55 → 1.78             |

64KB 样本提交延迟下降；512KB、4 并发提交 p50 约增加 19%、p95 约增加 2%，正文读取也有回退。当前选择优先取消任务状态机并保证同步 JSON，不据此宣称全面性能改善；部署前需用真实文档、连接数和目标硬件复测完整请求链路。

### 未通过或未执行

- `smoke:knowledge` 仍停在旧 `ws_default must be auto-provisioned` 夹具；当前首用流程创建个人空间，不再自动生成该共享空间。该脚本需要另行更新共享空间初始化与旧权限场景；本轮不改回产品初始化行为。其完整导入导出/目录组合链路未据此宣告通过。
- 未运行真实对象存储上传/下载、真实 Qdrant、完整根目录 `pnpm check`、生产数据回填或生产负载测试；当前配置库仅完成空库初始化，未写入业务数据。
- 此前收尾时 Docker daemon 不可连接，暂未确认临时容器清理。2026-12-03 修复迁移时 Docker 已恢复，已确认旧 `zhishu-db-simplify-376ff717` 容器不存在；本次修复使用的独立测试容器也已清理。
