# opencode 全面测试说明书

## 1. 文档目的

本说明书用于规范 opencode 的完整自测与回归验证，覆盖两个核心运行场景：

1. **非 PG 场景**：默认 SQLite / 单实例本地模式。
2. **PG 场景**：PostgreSQL 共享存储 / 多实例 / 多租户模式。

两个场景都必须覆盖：

- skill 新增与删除
- MCP 新增、重载与删除
- plugin 新增、删除与重新加载
- 会话、消息、工具、权限、question、event 等核心功能
- 真实模型与 mock 模型链路
- AOT 构建与运行态冒烟

PG 场景额外必须重点覆盖：

- **无状态多实例**：同一用户的连续 message 可以从实例 A 进入，下一条从实例 B 进入，实例不依赖本地内存或粘性会话
- DDL 与 rasesql 规则兼容
- 代码、DDL、本地数据库三处对齐
- 双实例跨实例一致性
- 多租户隔离
- 共享缓存、执行租约、事件投影、工具运行等 PG 专属表行为

---

## 2. 核心测试场景矩阵

| 场景 | 存储模式 | 实例数 | 多租户 | 必测动态能力 |
|---|---|---|---|---|
| 非 PG 场景 | 默认 SQLite | 单实例 | 否 | skill 增删、MCP 增删、plugin 增删 |
| PG 场景 | PostgreSQL | 双实例、无状态 | 是 | 同一用户连续消息 A/B 交替进入、session 不粘实例；skill 增删、MCP 增删、plugin 增删；双实例同步与租户隔离 |

---

## 3. 测试环境准备

### 3.1 本地 PostgreSQL

- 地址：`postgresql://127.0.0.1:15432/laipllma`
- 应用账号：`laipllmaopr` / `0I40T_!Yd`
- 超级用户：`postgres` / `postgres`
- 目标 schema：`public`
- 表前缀：`oc_`

应用账号只用于 DML 和运行态验证，不授予 DDL 权限。本地建表、清理、重建由超级用户在测试环境执行。

### 3.2 固定测试目录（强制，禁止用 /tmp 代替）

所有场景必须使用以下真实固定环境，禁止在 `/tmp` 下创建 `.opencode` 或放置测试 skill、plugin、MCP：

- 业务 directory：`/data/agentic/hub/domain4/sandbox4/sess1`
- 项目级固定 `.opencode`：`/data/agentic/hub/domain4/sandbox4/.opencode`
- 服务启动的 `cwd` 必须是业务 directory（如 `/data/agentic/hub/domain4/sandbox4/sess1`），由 opencode 从 directory 向上查找并加载 `/data/agentic/hub/domain4/sandbox4/.opencode`；禁止把 `.opencode` 建在临时项目根目录下绕过向上查找链路。
- skill 测试路径：`/data/agentic/hub/domain4/sandbox4/.opencode/skills/<name>/SKILL.md`
- plugin 测试路径：`/data/agentic/hub/domain4/sandbox4/.opencode/plugins/<name>/index.ts`
- MCP 测试配置：`/data/agentic/hub/domain4/sandbox4/.opencode/opencode.json` 的 `mcp` 字段
- 已有基线必须保留：`skills/couplet`、`skills/meta-reader`、`plugins/hahapl`、`mcp.liu_gh_grep`；动态增删改前后必须完整备份并恢复。
- 严禁修改 `/data/agentic/hub/domain4/sandbox4/.opencode/opencode.json` 中的 `provider`、`model`、`enabled_providers` 等模型配置，只允许谨慎调整 `mcp` 等热加载测试字段。
- `/tmp` 仅可用于测试脚本、日志、接口摘要、catalog 对比结果等非 skill/plugin/MCP 证据文件；不得作为测试用 `.opencode`、skill、plugin、MCP 的安装位置。

### 3.3 常用环境变量

PG 场景：

- `OPENCODE_STORAGE=postgres`
- `OPENCODE_PG_URL=postgresql://127.0.0.1:15432/laipllma`
- `OPENCODE_PG_USERNAME=laipllmaopr`
- `OPENCODE_PG_PASSWORD=0I40T_!Yd`

非 PG 场景：

- 不设置 `OPENCODE_STORAGE=postgres`
- 使用默认本地 SQLite 存储
- 使用固定业务 directory `/data/agentic/hub/domain4/sandbox4/sess1` 和固定 `.opencode` `/data/agentic/hub/domain4/sandbox4/.opencode`，禁止在 `/tmp` 下安装测试 skill/plugin/MCP

### 3.4 测试数据隔离规范

- 每次测试使用独立的 `app_id`、`user_id`、session ID、message ID 和独立测试数据，避免污染历史状态；动态 skill/plugin/MCP 测试文件必须备份并在测试结束后恢复。
- PG 多租户测试必须同时准备至少两个租户：
  - 租户 A：`app_a` / `user_a`
  - 租户 B：`app_b` / `user_b`
- 测试结束后清理测试数据；全量重置时只保留 `oc_data_migration` 中一条 `postgres_b2_v1` 记录。
- 不得使用测试数据覆盖生产或用户已有业务数据。

---

## 4. 通用功能测试场景

以下场景两个大场景都要执行。

### 4.1 基础服务与配置

| 编号 | 测试项 | 预期 |
|---|---|---|
| GEN-01 | 服务启动、健康检查 | 启动成功，健康接口正常响应 |
| GEN-02 | 鉴权 Header 校验 | 正确 Header 通过，错误或缺失 Header 按预期拒绝 |
| GEN-03 | 自定义 provider 配置 | 配置生效，模型请求发送到指定地址 |
| GEN-04 | agent 选择 | 指定 agent 生效，模型请求中 agent 配置正确 |
| GEN-05 | skill 列表接口 | `GET /skill` 返回当前可用 skill |
| GEN-06 | config 查询 | 返回当前项目配置，热更新后反映最新配置 |
| GEN-07 | 文件接口 | 文件读取/写入按预期工作 |
| GEN-08 | MCP 接口 | MCP server 状态、工具、资源、prompt 可查询 |
| GEN-09 | AOT / Web UI | 构建产物可启动，内嵌 Web UI 静态资源可访问 |

### 4.2 会话与消息

| 编号 | 测试项 | 预期 |
|---|---|---|
| GEN-10 | v2 session 创建、查询、列表 | 创建成功，查询和列表返回一致 |
| GEN-11 | legacy session 创建与查询 | 创建成功，消息接口正常 |
| GEN-12 | v2 prompt 投递 | 请求成功，用户消息和模型回复持久化 |
| GEN-13 | legacy prompt_async 投递 | 请求成功，异步消息完成后可读取 |
| GEN-14 | 消息列表顺序 | 消息顺序、role、parts、时间字段正确 |
| GEN-15 | 工具调用 | bash/read 等工具被调用，tool part 状态和输出落库 |
| GEN-16 | `input.sessionMetadata` | 元数据持久化，读取时保持一致 |
| GEN-17 | session 删除 | session 及相关消息、part、permission、question、todo 等按设计清理 |
| GEN-18 | message 删除 | 指定消息及关联 part 清理，session 其他消息不受影响 |

### 4.3 权限与问题

| 编号 | 测试项 | 预期 |
|---|---|---|
| GEN-19 | permission 提问 | 需要授权时进入 pending，列表和接口可见 |
| GEN-20 | permission reject | 本次及同 session 未决请求按当前语义拒绝 |
| GEN-21 | permission once | 仅本次允许，不写入持久 grant |
| GEN-22 | permission always | 写入 grant，后续同 permission + pattern 自动命中 |
| GEN-23 | question 提问与回答 | question 进入 pending，回答后状态和内容正确 |
| GEN-24 | question reject/cancel | 状态流转正确，不再重复出现 |

### 4.4 事件

| 编号 | 测试项 | 预期 |
|---|---|---|
| GEN-25 | v2 event 订阅 | 请求/响应/工具事件按顺序到达 |
| GEN-26 | legacy event 订阅 | legacy 会话事件正常 |
| GEN-27 | 全局 event 端点 | 全局事件可读取，列表接口正常 |
| GEN-28 | 事件持久化 | 事件写入后可从存储读取，顺序和聚合 ID 正确 |

### 4.5 Skill 新增与删除

两个场景都必须执行。

| 编号 | 测试项 | 预期 |
|---|---|---|
| SKILL-01 | 初始 skill 列表 | 仅有基线 skill，无测试 skill |
| SKILL-02 | 运行中新增 skill | API 列表、system prompt、用户提醒均出现新 skill |
| SKILL-03 | 修改 skill description | 新 description 生效，触发可用 skill 变化提醒 |
| SKILL-04 | 仅修改 skill body | skill 列表不变，不触发新的可用 skill 变化提醒 |
| SKILL-05 | 运行中删除 skill | API 列表移除，system prompt 和提醒中不再包含 |
| SKILL-06 | 同一轮之间 add + remove | 最终列表未变化，不触发 reminder |
| SKILL-07 | 多轮之间多次变化 | 只生成一次 reminder，内容为最终列表 |
| SKILL-08 | 无 description 的 skill | 被过滤，不出现在列表和模型请求中 |
| SKILL-09 | 轮次中途通过 bash 新增/删除 skill | 下一次模型请求生效，reminder 行为正确 |
| SKILL-10 | 提醒次数与存储 snapshot | 每轮最多一个 `<system-reminder>`，snapshot 内容与实际列表一致 |

PG 场景额外验证：

| 编号 | 测试项 | 预期 |
|---|---|---|
| SKILL-P01 | A 实例新增 skill，B 实例请求 | B 实例感知最新列表 |
| SKILL-P02 | A 实例删除 skill，B 实例请求 | B 实例移除，且只出现一次 reminder |
| SKILL-P03 | 两个实例存储的 synthetic snapshot | 内容一致 |
| SKILL-P04 | 不同租户 skill/cache 状态 | 租户 A 的 skill 变化不泄漏到租户 B |

### 4.6 MCP 新增、重载与删除

两个场景都必须执行。

| 编号 | 测试项 | 预期 |
|---|---|---|
| MCP-01 | 初始配置无测试 MCP | `/command` 和模型工具列表无测试 MCP |
| MCP-02 | 配置热新增 MCP server | server 启动，tools/resources/prompts 可见 |
| MCP-03 | 模型请求包含 MCP tool | 新 MCP tool 出现在模型 tool 列表并可调用 |
| MCP-04 | MCP tool 调用 | tool 返回预期结果并持久化到消息/part |
| MCP-05 | MCP resources/read | resources/list 和 resources/read 正常 |
| MCP-06 | MCP prompt command | `/command` 暴露 MCP prompt，执行返回正确内容 |
| MCP-07 | 修改 MCP env 后热重载 | 新 env 生效，旧进程被替换或无残留 |
| MCP-08 | 热删除 MCP | `/command` 和模型工具列表移除，active session 仍可继续发消息 |
| MCP-09 | MCP 异常退出/不存在命令 | 错误可观测，不导致整个服务不可用 |

PG 场景额外验证：

| 编号 | 测试项 | 预期 |
|---|---|---|
| MCP-P01 | 两个实例同时热新增 MCP | 每个实例各自启动一个 server，工具均可见 |
| MCP-P02 | 两个实例热重载 MCP env | 两个实例均切换到新 env |
| MCP-P03 | 两个实例热删除 MCP | 两个实例均隐藏 MCP，旧 server 退出或不可用 |
| MCP-P04 | 删除后继续 active session | 会话正常响应，无悬空 MCP tool |
| MCP-P05 | 不同租户 MCP 缓存/工具状态 | 租户隔离，不出现跨租户泄漏 |

### 4.7 Plugin 新增、删除与重载

两个场景都必须执行。

| 编号 | 测试项 | 预期 |
|---|---|---|
| PLUGIN-01 | 初始无测试 plugin | 正常消息路径无测试插件 hook |
| PLUGIN-02 | 运行中新增 plugin v1 | 同一 active session 下一次请求触发 hook |
| PLUGIN-03 | 插件 hook 版本 | 所有 hook 记录版本为 v1 |
| PLUGIN-04 | 运行中删除 plugin | 同一 session 后续请求不再触发 hook |
| PLUGIN-05 | 再次新增 plugin v2 | 同一 session 后续请求触发 v2 hook |
| PLUGIN-06 | plugin 注册工具/hook | 工具可用，hook 参数和结果正确 |
| PLUGIN-07 | 非法或损坏 plugin | 错误可观测，不影响其他插件和核心会话 |

PG 场景额外验证：

| 编号 | 测试项 | 预期 |
|---|---|---|
| PLUGIN-P01 | A 实例新增 plugin，B 实例使用 | 两个实例均可观察到新 plugin 行为 |
| PLUGIN-P02 | A 实例删除 plugin，B 实例请求 | 两个实例停止触发 hook |
| PLUGIN-P03 | 两个实例新增版本一致 | hook 调用次数和版本一致 |
| PLUGIN-P04 | 不同租户 plugin/config cache | 租户隔离，A 租户插件不影响 B 租户 |

### 4.8 真实模型测试

| 编号 | 测试项 | 预期 |
|---|---|---|
| REAL-01 | 普通文本对话 | 真实模型返回，消息正确落库 |
| REAL-02 | 真实工具调用（bash/read） | 模型发起工具调用，工具结果回传模型并生成最终回复 |
| REAL-03 | 插件拦截消息 | 真实模型请求经过插件 hook 后内容正确 |
| REAL-04 | 真实模型下 skill 更新 | 新 prompt/system context 生效 |
| REAL-05 | 真实模型下 MCP/plugin 热更新 | 变更后下一次真实模型请求生效 |
| REAL-06 | 模型响应日志 | 日志可读，无无关传输噪声头信息泄漏 |

PG 场景额外验证：

| 编号 | 测试项 | 预期 |
|---|---|---|
| REAL-P01 | 两实例 + 真实模型 | 任一实例写入，另一实例可读消息和 session |
| REAL-P02 | 真实模型 + 多租户 | 两租户各自模型请求和数据独立 |

---

## 5. 非 PG 场景专项

### 5.1 场景配置

- 默认 SQLite 存储
- 单实例服务
- 无 PG 环境变量
- 使用独立临时数据目录

### 5.2 必测流程

1. 启动服务，确认使用 SQLite。
2. 执行 GEN 通用功能场景。
3. 执行 SKILL-01 ~ SKILL-10，确认新增、修改、删除均生效；必须操作 `/data/agentic/hub/domain4/sandbox4/.opencode/skills`，服务 directory 使用 `/data/agentic/hub/domain4/sandbox4/sess1`。
4. 执行 MCP-01 ~ MCP-09，确认配置热新增、env 重载、热删除均生效；必须修改 `/data/agentic/hub/domain4/sandbox4/.opencode/opencode.json` 的 `mcp` 字段，不得触碰模型配置。
5. 执行 PLUGIN-01 ~ PLUGIN-07，确认 active session 内新增、删除、重载 plugin 生效；必须操作 `/data/agentic/hub/domain4/sandbox4/.opencode/plugins`。
6. 执行 REAL 真实模型场景。
7. 重启服务后确认 SQLite 数据和配置仍可读取（按当前持久化设计验证）。
8. 执行 AOT 构建和运行态冒烟。

### 5.3 非 PG 验收标准

- SQLite 模式单实例运行正常。
- skill/MCP/plugin 新增和删除均能生效且无残留。
- 不出现依赖 PG 专属配置才能启动的问题。
- 服务重启后本地数据符合预期。
- AOT 构建产物可启动并服务基本请求。

---

## 6. PG 场景专项

### 6.1 DDL 规则兼容检查

上传文件只能是：

`session-tools/opencode-pg-b2-ddl.sql`

每次 DDL 变更必须检查：

| 编号 | 规则 | 预期 |
|---|---|---|
| DDL-01 | 表数量 | 21 张父表 + 180 张月分区 |
| DDL-02 | 父表及字段注释 | 21 张父表表注释和所有字段注释齐全 |
| DDL-03 | 主键命名 | 所有主键约束 `pk_` 开头 |
| DDL-04 | 唯一索引命名 | 所有唯一索引 `uk_` 开头 |
| DDL-05 | 联合索引字段数 | 所有主键和索引字段数 ≤ 4 |
| DDL-06 | 重复索引 | 无重复索引、无前缀冗余索引 |
| DDL-07 | 二级索引 | 二级索引不包含该表主键字段 |
| DDL-08 | 外键 | 无 `FOREIGN KEY`、无 `ON DELETE`/`ON UPDATE` |
| DDL-09 | JSON 类型 | 无 `jsonb`，JSON 字段使用 `text` |
| DDL-10 | 权限语句 | 无 `GRANT` |
| DDL-11 | 排序索引 | 索引无 `DESC` |
| DDL-12 | 平台敏感语法 | 无 `ALTER INDEX`，无分区子表 `COMMENT`，无 `CREATE SCHEMA`，无 `now()`，无 `BEGIN;`/`COMMIT;` |
| DDL-13 | DML | 文件末尾包含 `oc_data_migration` 的 `INSERT ... ON CONFLICT DO NOTHING` |
| DDL-14 | 分区 | 5 张分区表按月 RANGE 分区，范围按 Asia/Shanghai 月初换算 UTC 毫秒 |
| DDL-15 | 新增字段 | 新增字段必须带注释 |

### 6.2 代码、DDL、本地数据库三处对齐

每次 schema/DDL 变更必须按顺序完成：

1. 修改 `packages/core/src/database/pg-ddl.ts`。
2. 修改对应运行时 PG SQL 代码（如列名、冲突目标、JSON 处理）。
3. 更新 `packages/core/test/pg-foundation.test.ts`。
4. 重新生成 `session-tools/opencode-pg-b2-ddl.sql`。
5. 用最终 DDL 重建本地 `public` schema。
6. 恢复本地 `laipllmaopr` 的 DML 权限。
7. 运行 catalog 全量对比，差异必须为 0。
8. 运行 `PgValidate`。
9. 涉及写入/冲突更新的表，做真实 SQL 写入/更新测试并回滚或清理。

本地数据库验收标准：

| 编号 | 检查项 | 预期 |
|---|---|---|
| DB-01 | 表数量 | public 下 201 张表，全部 `oc_` 前缀 |
| DB-02 | 字段 | 名称、类型、非空、默认值与 DDL 完全一致 |
| DB-03 | 注释 | 父表表注释和字段注释与 DDL 一致 |
| DB-04 | 约束 | 主键、CHECK、约束名称与 DDL 一致 |
| DB-05 | 索引 | 索引名、列、唯一性、部分索引条件与 DDL 一致 |
| DB-06 | 分区 | 分区键、分区边界、父子关系与 DDL 一致 |
| DB-07 | 外键/触发器 | 外键 0，用户触发器 0 |
| DB-08 | 初始化数据 | 仅 `oc_data_migration` 存在 1 条 `postgres_b2_v1` |
| DB-09 | 应用权限 | `laipllmaopr` 有 public USAGE 和全表 DML 权限 |
| DB-10 | 运行时校验 | `PgValidate` 作为 `laipllmaopr` 通过 |

### 6.3 无状态多实例交替测试（重点）

PG 场景的核心前提：**opencode 实例是无状态的，任何用户请求都不能要求粘性路由到上一台实例**。同一个用户的连续 message 必须允许从实例 A 进入、下一条从实例 B 进入、再下一条回到 A，所有上下文、队列、权限、事件和租约都从 PostgreSQL 共享状态恢复。

测试方式：

- 启动 A、B 两个实例连接同一 PostgreSQL。
- 使用同一租户、同一用户、同一 session（部分场景可换 session）交替请求 A/B。
- 至少连续交替 4 轮以上，推荐压测 10~20 轮。
- 不允许通过 gateway 固定 session affinity；请求必须真实落到不同实例。
- 每一轮都检查服务端日志、PG 数据和 /session/message 返回，确认请求实际由目标实例处理。

| 编号 | 测试项 | 预期 |
|---|---|---|
| SS-01 | 同一租户/用户/session：第 1 条 message 发 A，第 2 条发 B，第 3 条发 A，第 4 条发 B | 每一轮都成功；B 能看到 A 的消息和完整历史；A 能看到 B 的消息；无 404/500/重复消息 |
| SS-02 | 模型上下文跨实例续接 | B 实例处理第 2 轮时，发给模型的 messages 包含 A 实例第 1 轮产生的 user/assistant/tool 历史 |
| SS-03 | 模型调用/tool call 跨轮切换实例 | A 完成工具调用后，下一轮由 B 继续，工具结果和 part 状态正确，不重复执行上一轮工具 |
| SS-04 | 长流式/慢请求进行中，下一条消息发到另一实例 | 按 delivery 语义正确排队或 steer，队列顺序和 promoted_seq/admitted_seq 正确 |
| SS-05 | 同一用户不同 session 交替 A/B | 各 session 数据独立且跨实例可读，不串 session |
| SS-06 | A 发起 permission 提问，B 查询 pending 并回复 | B 能读取并回复；reply/always grant 在 A 和 B 都生效；后续请求自动允许 |
| SS-07 | A 发起 question，B 回答 | B 能读取问题并提交答案，A 后续请求能看到答案状态 |
| SS-08 | A 创建/发送消息，B 订阅 event | B 收到对应事件，事件顺序和持久化记录一致 |
| SS-09 | A 执行中，从 B 发起 abort/cancel | 执行停止，取消状态通过 PG 共享，A/B 后续查询一致 |
| SS-10 | A 创建 session，B 删除 session | B 删除成功，A 后续查询返回不存在，关联消息/part/permission/question/todo 清理一致 |
| SS-11 | A 创建 session，B fork/export/import | 跨实例操作结果完整，导入后任一实例可读 |
| SS-12 | 同一 message ID 先在 A 发送，重试请求发到 B | 相同 session/prompt/mode 精确重试幂等；冲突字段重试按预期拒绝；不产生重复消息 |
| SS-13 | A 处理完成后 B 接管同一 session 执行 | execution lease 正确释放/接管，不出现双执行、旧 owner 覆盖新状态 |
| SS-14 | 两实例全部重启后，下一轮换实例继续发送 | 从 PG 恢复历史、inbox、权限、租约和缓存状态，继续对话成功 |
| SS-15 | 交替 A/B 过程中挂载/修改/删除 skill | A/B 下一次请求都反映最新 skill 列表和 reminder 语义 |
| SS-16 | 交替 A/B 过程中热新增/热重载/热删除 MCP | 两实例 MCP 工具/prompt 状态一致，下一步请求使用正确工具集合 |
| SS-17 | 交替 A/B 过程中热新增/删除/重载 plugin | 两实例 hook 版本和调用时机一致，删除后不再触发 |
| SS-18 | 多租户 + 无状态交替：租户 A 消息发 A，租户 B 消息发 B，租户 A 下一条发 B，租户 B 下一条发 A | 每轮数据均归属正确租户，无跨租户历史/事件/缓存/permission 泄漏 |
| SS-19 | 并发交替：同一 session 同时从 A/B 发起新 prompt | 经 PG durable inbox/sequence 串行化，无重复执行、无序号冲突、最终状态一致 |
| SS-20 | 反复交替 10~20 轮并记录实例日志 | 每轮请求确实分发到 A/B；无粘性依赖、无实例本地状态残留、无失败重试 |

无状态验收重点：

- 任意一轮把请求切到另一实例都能继续，不需要用户重新创建 session 或重新登录租户上下文。
- 所有阻塞式状态（session input、prompt queue、permission、question、event、lease、shared cache）都以 PostgreSQL 为准。
- 不允许出现“只在 A 可见、B 查不到”的会话/消息/权限/问题/缓存状态。
- 不允许同一 session 在 A/B 同时重复执行模型 turn。

### 6.4 双实例跨实例一致性

PG 测试必须启动两个 opencode 实例（A/B），连接同一 PostgreSQL 数据库。

| 编号 | 测试项 | 预期 |
|---|---|---|
| PG-01 | A 创建 session，B 查询/列表 | B 可读取一致结果 |
| PG-02 | A 投递 v2 prompt，B 读取消息 | 消息、parts、状态一致 |
| PG-03 | legacy session 跨实例 | A 创建，B 可读取和继续消息 |
| PG-04 | legacy prompt_async 跨实例 | 异步消息在 B 可读 |
| PG-05 | prompt exact retry 幂等 | 相同 session/prompt/mode 重试返回一致结果 |
| PG-06 | prompt retry 冲突 | 相同 message ID 但 session/mode 冲突返回错误 |
| PG-07 | durable prompt admission | prompt 先持久化再调度，跨实例不重复执行 |
| PG-08 | queue/steer delivery | steer 及时注入，queue 在安全边界提升 |
| PG-09 | 慢流式响应 | 流式事件连续，不丢失、不重复 |
| PG-10 | queue promotion | pending 队列按顺序提升，每轮符合 continuation 规则 |
| PG-11 | 跨实例 abort | 任一实例 abort 后执行停止，状态一致 |
| PG-12 | 并发不同 session | 两个实例可并发，不互相阻塞 |
| PG-13 | fork session | fork 后父子关系、消息副本正确 |
| PG-14 | export/import | 导出内容完整，导入后可读取 |
| PG-15 | 删除 session | 关联消息、part、permission、question、todo 等跨实例消失 |
| PG-16 | event 跨实例 | v2/legacy event 在另一实例可订阅和读取 |
| PG-17 | permission 跨实例 | A 提问，B 查询并回复，状态同步 |
| PG-18 | permission grant 跨实例 | A 回复 always，B 自动命中 grant |
| PG-19 | question 跨实例 | A 提问，B 回答，状态同步 |
| PG-20 | execution lease | 同 session 执行租约互斥，过期/释放后可接管 |
| PG-21 | shared cache | 跨实例缓存失效基于 generation 正确，不读到旧值 |
| PG-22 | tool run 状态 | 跨实例可见 running/completed/failed/interrupted |
| PG-23 | event projection | checkpoint 和 lease 正确更新 |
| PG-24 | 服务重启恢复 | 重启后数据仍在，租约/锁按设计恢复或过期 |

### 6.5 多租户隔离测试

PG 场景必须把多租户作为重点专项测试。

租户通过请求 Header `x-message-meta` 传入：

```json
{"app_id":"tenant_a","user_id":"user_1"}
```

另准备租户 B：

```json
{"app_id":"tenant_b","user_id":"user_2"}
```

#### 6.5.1 租户上下文与鉴权

| 编号 | 测试项 | 预期 |
|---|---|---|
| TEN-01 | 合法租户 Header | 请求进入对应租户上下文 |
| TEN-02 | 缺失租户 Header | 需要租户的接口按设计 fail-closed，不落入默认租户 |
| TEN-03 | 非法 JSON/缺 app_id/user_id | 请求被拒绝，不产生脏数据 |
| TEN-04 | 公共端点豁免 | health、log、静态资源等公共端点按白名单正常访问 |
| TEN-05 | 非豁免接口无租户 | 拒绝访问或要求租户上下文 |
| TEN-06 | 同租户不同用户 | 用户数据隔离，不互相读写 |

#### 6.5.2 业务数据隔离

以下所有租户表都要验证 A/B 隔离：

- `oc_project`
- `oc_project_directory`
- `oc_workspace`
- `oc_permission`
- `oc_event_sequence`
- `oc_session`
- `oc_message`
- `oc_part`
- `oc_session_message`
- `oc_event`
- `oc_session_input`
- `oc_session_context_epoch`
- `oc_todo`
- `oc_ns_shared_cache`
- `oc_ns_session_execution_lease`
- `oc_ns_permission_request`
- `oc_ns_session_question`
- `oc_ns_session_permission_grant`
- `oc_ns_session_tool_run`
- `oc_ns_event_projection`

| 编号 | 测试项 | 预期 |
|---|---|---|
| TEN-07 | 租户 A 创建 session，租户 B 查询/列表 | B 不可见，查询返回不存在/404 |
| TEN-08 | 租户 A 消息/part，租户 B 读取 | B 不可见，不可修改、删除 |
| TEN-09 | 相同 session ID 跨租户 | 两个租户数据互不覆盖，不发生主键冲突 |
| TEN-10 | 租户 A prompt，租户 B event | B 收不到 A 的租户事件 |
| TEN-11 | 租户 A permission/question，租户 B 查询/回复 | B 不可见、不可回复 |
| TEN-12 | 租户 A permission grant，租户 B 使用 | B 不命中 A 的 grant |
| TEN-13 | 租户 A todo/context epoch，租户 B 读取 | B 不可见 |
| TEN-14 | 租户 A project/workspace，租户 B 查询 | B 不可见、不可修改 |
| TEN-15 | 租户 A shared cache 失效 | 不影响租户 B 缓存 |
| TEN-16 | 租户 A execution lease | 不影响租户 B 执行和锁 |
| TEN-17 | 租户 A tool run/projection | 不影响租户 B 记录 |
| TEN-18 | 全局 event / 列表端点 | 不返回其他租户 session/message 信息 |
| TEN-19 | 删除租户 A session | 不影响租户 B 数据 |
| TEN-20 | 租户 A 配置/skill/plugin/MCP 缓存 | 不泄漏到租户 B（按租户缓存的数据） |

#### 6.5.3 多租户与动态能力组合

必须分别在两个租户下重复验证 skill/MCP/plugin 增删：

| 编号 | 测试项 | 预期 |
|---|---|---|
| TEN-21 | 租户 A 新增/删除 skill，租户 B 请求 | 按租户缓存语义隔离，不串数据 |
| TEN-22 | 租户 A 新增/删除 MCP，租户 B 请求 | B 不受影响或按全局配置预期表现 |
| TEN-23 | 租户 A 新增/删除 plugin，租户 B 请求 | 不出现跨租户 hook 泄漏 |
| TEN-24 | 租户 A 会话权限 always，租户 B 同路径 | B 仍需按自己的权限策略判断 |
| TEN-25 | 两个租户并发请求同一实例/不同实例 | 数据、event、缓存互不污染 |

### 6.6 PG 场景动态能力专项

除通用 SKILL/MCP/PLUGIN 场景外，PG 必须额外确认：

1. skill 新增/删除在 A/B 两实例生效。
2. MCP 新增、env 重载、删除在 A/B 两实例生效，且每实例 MCP server 进程收敛。
3. plugin 新增、删除、重新加载在 A/B 两实例生效。
4. 变更后活动 session 继续请求，不出现旧配置残留在模型请求中的情况。
5. 租户隔离下重复上述变更，确认不同租户状态不串。

### 6.7 PG 事务、锁与异常场景

| 编号 | 测试项 | 预期 |
|---|---|---|
| PG-TX-01 | 并发写同 session prompt | 序列分配不重复，admitted_seq 唯一 |
| PG-TX-02 | 并发 permission grant 同 key | 唯一约束正确，冲突更新合并为一条 |
| PG-TX-03 | 执行租约抢占/续租/过期 | 同一时刻只有有效 owner 执行 |
| PG-TX-04 | 事务异常回滚 | 部分写入不残留，状态一致 |
| PG-TX-05 | 非法 SQL 参数/约束冲突 | 错误可见，不污染数据库 |
| PG-TX-06 | 数据库短暂断开后重连 | 连接恢复，租约/缓存按设计处理 |
| PG-TX-07 | 大量事件/消息写入 | 分区路由正确，查询正常 |
| PG-TX-08 | 保留期清理 | 按配置清理过期事件/数据，不影响有效租户数据 |

---

## 7. 日志与可观测性验收

| 编号 | 检查项 | 预期 |
|---|---|---|
| LOG-01 | 请求日志 | 包含方法、路径、耗时、状态码 |
| LOG-02 | 模型请求日志 | 不泄漏无关传输噪声 Header |
| LOG-03 | 工具调用日志 | 工具名、状态、耗时清晰可查 |
| LOG-04 | 错误日志 | 包含可定位的错误信息，不吞异常 |
| LOG-05 | 热加载日志 | skill/MCP/plugin 新增、删除、重载均可见 |
| LOG-06 | PG 连接/校验错误 | schema 校验失败时 fail-closed 并给出原因 |

---

## 8. 回归专项场景

每次涉及 PG 存储、DDL、热加载或核心会话的改动，至少回归：

1. 非 PG：
   - skill 新增/删除
   - MCP 新增/重载/删除
   - plugin 新增/删除/重载
   - session + prompt + tool
   - permission + question
   - AOT 启动冒烟
2. PG：
   - **无状态交替：同一用户连续 message 依次从 A/B/A/B 进入同一 session，至少 4 轮**
   - 全部 DDL 规则检查
   - 代码/DDL/本地数据库 catalog 对比
   - 双实例 session/message/event/permission/question
   - 多租户隔离（至少 TEN-01 ~ TEN-20 核心项）
   - 双实例 skill/MCP/plugin 新增与删除
   - `PgValidate` 作为应用账号通过
   - 数据清理后仅保留 `oc_data_migration` 一条
3. 涉及 JSON 字段或列变更：
   - 写入后读取一致
   - 无 `::jsonb` 依赖
   - 默认值、NULL、部分索引条件正确
4. 涉及唯一索引/主键/冲突目标变更：
   - 首次写入成功
   - 重复写入按 `ON CONFLICT` 更新或忽略
   - 不同自然 key 不误合并

---

## 9. 退出标准

一次交付只有同时满足以下条件才算通过：

- 两个大场景（非 PG、PG）均完成必测项。
- 两个场景均完成 skill、MCP、plugin 的新增和删除测试。
- PG 已完成无状态交替测试：同一用户连续 message 从 A 进入、下一条从 B 进入，跨至少 4 轮仍保持上下文和状态一致。
- PG 多租户核心隔离项全部通过。
- PG 双实例跨实例核心项全部通过。
- DDL 文件通过全部 rasesql 已知规则检查。
- 代码、DDL、本地数据库三处 catalog 对比差异为 0。
- `bun typecheck`、`PgDdl` 测试、`PgValidate` 通过。
- 测试数据清理完成，数据库不残留测试垃圾数据。
- 保留测试证据：日志、接口响应摘要、catalog 对比结果和测试命令结果。

---

## 10. 已知平台限制与禁忌

测试环境禁忌：

- 严禁在 `/tmp` 下创建 `.opencode` 或在该目录下安装/变更测试用 skill、plugin、MCP。
- 严禁把临时项目根目录当作业务 directory 绕过 `/data/agentic/hub/domain4/sandbox4/sess1` 向上查找 `/data/agentic/hub/domain4/sandbox4/.opencode` 的真实链路。
- 严禁修改 `/data/agentic/hub/domain4/sandbox4/.opencode/opencode.json` 的模型/provider 配置。
- 动态修改 `/data/agentic/hub/domain4/sandbox4/.opencode` 下内容前必须备份，测试结束必须恢复原状。

针对 rasesql 上传/执行，当前明确禁止：

- `FOREIGN KEY ... ON DELETE/ON UPDATE`
- `jsonb`
- `GRANT`
- 排序索引 `DESC`
- 索引列包含主键字段
- 联合索引字段数超过 4
- 重复/前缀冗余索引
- `ALTER INDEX`（包括分区主键重命名）
- 对分区子表单独执行 `COMMENT ON TABLE/COLUMN`
- DDL 中出现 `CREATE SCHEMA`、`now()`、`BEGIN;`/`COMMIT;`
- 主键命名不以 `pk_` 开头
- 唯一索引命名不以 `uk_` 开头

如需新增表、列、索引或约束，先检查是否触碰以上规则，再同步更新代码生成器、DDL 文件和本地数据库。
