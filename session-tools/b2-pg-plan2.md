# B2 Plan 2：PostgreSQL 纯无状态多实例增补需求

> 本文是 [b2-pg-plan.md](./b2-pg-plan.md) 之后的**需求增量**，不修改原 plan 正文；两者冲突时，PG 模式下的多实例行为以本文为准。
>
> 核心变更：**PG 模式要做到纯无状态多实例**——任意 Pod 可处理任意请求（warmup、session 创建、message 可以分别落到不同 Pod），不依赖 sticky routing 作为正确性前提；skill/warmup 缓存和 `SessionExecution` 等进程内状态统一下沉到 PostgreSQL。
>
> 命名约定：目标平台只支持 `public` schema，本文件 SQL 示例中的实际表名均带 `oc_` 前缀（如 `public.oc_ns_shared_cache`）；正文未加前缀的 `ns_*` 名称指代对应逻辑表。

---

## 1. 背景与问题

原 plan 中仍保留了这些进程内状态：

- `InstanceStore`（按 directory 缓存）
- `Warmup` 的 `enabled` / `root` / `data` / `inflight`
- Legacy `Skill` 的 `parseCache`、`scanCache`、`InstanceState` `skill.discovery`/`skill.state`
- Core `SkillV2` 的 layer 内 `cache` Map
- `SessionExecution` / `SessionRunCoordinator` 本地 coordinator
- `SessionStatus` / `SessionRunState` / `SessionRequestMeta`
- `EventV2` PubSub / projector
- `Permission` / `Question` pending 状态
- SSE / WebSocket 连接与工具运行进度

多 Pod 部署时：

- warmup 从 Pod1 进入，session 创建从 Pod2 进入，message 从 Pod3 进入；
- Pod1 的 warmup 产物只在 Pod1 内存，Pod2/Pod3 仍会重新扫描、读盘、解析 skill；
- 同一 session 的 message 落到不同 Pod 时，两个 Pod 看不到彼此的本地执行协调器，存在重复 drain、abort 找不到执行者、事件/权限/问题状态不一致风险；
- 原 `Warmup` 还是进程全局单 `root`，同一 Pod 多个工程 root 会互相清空缓存，不适合云端多租户多项目。

---

## 2. 目标与边界

### 2.1 目标

- PG 模式下任意 Pod 处理任意请求，不要求 warmup、session、message 同 Pod。
- 跨请求的正确性状态和共享缓存统一落 PostgreSQL；Pod 本地内存只允许作为可丢弃的 L1 缓存或当前正在执行的资源。
- Legacy `Skill` 与 `SkillV2` 的 skill 发现/解析结果都从 PG 共享缓存读取；warmup 产物跨 Pod 复用。
- `SessionExecution` 的任务归属、调度、状态、取消和事件协调改为 PG 可协调，Pod 故障后其他 Pod 可接管；不依赖跨 Pod 唤醒/同步通道。
- 单机 SQLite 模式保留现有进程内实现，不强行引入分布式开销。

### 2.2 纯无状态边界

纯无状态不等于执行进程可以瞬间迁移。以下仍是某个 Pod 的本地执行资源：

- 正在进行的 provider HTTP 流；
- 工具子进程、正在执行的 shell/命令；
- 插件模块代码的加载/转译与执行；
- 当前 SSE/WebSocket 连接 socket；
- MCP/LSP 长连接、文件 watcher、provider SDK client。

要求是：这些资源的**持久状态、可恢复信息和后续请求判断**都在 PG；Pod 失败后其他 Pod 能按第 4 节接管策略继续处理后续请求，而不是依赖旧 Pod 内存。

### 2.3 前置假设（必须显式保证）

- **源文件可达性**：PG 共享缓存缓存的是“扫描/解析结果”，不是源文件本身。项目 `.opencode`、skill 文件、插件包必须在所有 Pod 使用同一绝对路径可见（共享挂载/镜像），否则再好的 PG 缓存也无法加载 skill。若业务要求文件也只在单 Pod 本地，需要另做文件上传/对象存储同步，不在本文范围。
- **目录语义一致**：`directory` 经 `realpath` 规范化；同一业务目录在不同 Pod 必须映射到同一路径。若挂载前缀不同，必须在进入 opencode 前统一映射，不能把不同路径混用同一 cache key。
- **租户必须可信**：`app_id`/`user_id` 只来自已认证请求上下文（现有 `PgTenant.TenantContext`），绝不从请求 body 自由指定；缺失租户的 PG 模式请求直接报错，不落默认租户。
- **数据库是权威**：PG 模式中 PG 不可用时，涉及权威状态的请求失败，不能降级为“只写本 Pod 内存继续跑”。

---

## 3. PG 共享缓存：Warmup / Skill / 派生状态

### 3.1 表定义（编码级规范）

所有时间戳沿用现有 DDL 约定使用 UTC epoch ms `bigint`；数据库时间统一用：

```sql
(extract(epoch from clock_timestamp()) * 1000)::bigint
```

```sql
CREATE TABLE "public"."oc_ns_shared_cache" (
  app_id text NOT NULL,
  user_id text NOT NULL,
  namespace text NOT NULL,
  cache_key text NOT NULL,
  scope_key text NOT NULL DEFAULT '',   -- 用于按项目/目录批量失效；根级全局项为 ''
  fingerprint text NOT NULL,            -- sha256 hex
  schema_version integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL,
  lock_owner text,
  lock_expires_at bigint,
  expires_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT shared_cache_pk PRIMARY KEY (app_id, user_id, namespace, cache_key)
);
CREATE INDEX shared_cache_scope_idx
  ON "public"."oc_ns_shared_cache" (app_id, user_id, namespace, scope_key);
CREATE INDEX shared_cache_expire_idx
  ON "public"."oc_ns_shared_cache" (app_id, user_id, expires_at)
  WHERE expires_at IS NOT NULL;
```

规则：

- `payload` 只存**可公开于该租户内部的结果数据**，不得存 API key、token、cookie 或任何凭证；需要凭证的派生结果运行时用现有 `credential` 表注入，且其指纹包含凭证版本（不包含凭证明文）。
- 单行序列化后上限 **1 MiB**；超过时不写缓存、直接返回计算结果并记 warning。单个 skill 的正文通常远小于此值。
- `expires_at IS NULL` 表示不按时间过期，只按指纹/显式失效；`expires_at` 到期的行视为 miss，读到后异步或写回时覆盖即可。
- 缓存行损坏/反序列化失败：视为 miss，重新计算并 `UPDATE` 覆盖；不能把损坏内容返回给调用方。
- 解析错误、网络错误不缓存（不做负缓存）。合法的“某个 source 没有 skill”可以缓存空数组，但 TTL 最长 60 秒或指纹变化立即失效。

### 3.2 namespace 与 payload 约定

固定使用下列 namespace；增加新 namespace 必须同时定义 payload schema，不能塞任意对象：

| namespace | cache_key | scope_key | payload |
| --- | --- | --- | --- |
| `skill.legacy.scan` | `legacyScopeKey(directory, worktree)`（向上找到的 `.opencode` 根；无则请求目录） | 同上 | Legacy 发现结果 `{ dirs, skills: Record<name, Skill.Info> }` 的可序列化结构 |
| `skill.legacy.state` | 同上 | 同上 | Legacy 加载状态 `{ skills: Record<name, Skill.Info>, dirs: string[] }`（反序列化时 `dirs` 还原为 Set） |
| `skill.v2` | `Source.key`（SkillV2 现有 source key，须保证跨 Pod 稳定） | 同上 | `{ "skills": SkillV2.Info[] }` |
| `warmup` | `/global/warmup` 的 `.opencode` 规范化根目录 | 同上 | `{ "confpath": string, "directory": string, "warmedAt": number, "generation": number, "keys": [ { "namespace": string, "cacheKey": string, "fingerprint": string } ], "failed": string[] }` |
| `config.derived` | 规范化 `directory + "\0" + stopRoot` | 同上 | 现阶段仅允许 `{ "directories": string[], "skillPaths": string[], "configFingerprint": string }`；完整 config 含敏感字段时不得入缓存 |
| `agent.derived` / `tool.derived` / `command.derived` | 规范化目录与依赖集合摘要 | 同上 | 仅当输出可 JSON 序列化且不依赖本地模块实例时；每个 namespace 单独定 schema |

约定：

- **Legacy**：`scanCache`/发现结果写入 `skill.legacy.scan`；完整加载状态 `skill.state` 写入 `skill.legacy.state`（指纹由 `legacyFingerprint` 汇总各 root 的 manifest 得到，覆盖文件内容变更的快速 stat 校验）；不再单独持久 `skill.legacy.parsed`。`Info` 中的不可序列化字段（如内部对象引用）在序列化前转成普通对象，反序列化时重新构造。
- **SkillV2**：layer 内 `cache: Map<Source.key, Info[]>` 在 PG 模式只保留为带 fingerprint 校验的 L1；每次 `list()` 先校验指纹再尝试 L1，否则查 `skill.v2`。
- **插件**：插件模块本身不入 PG；插件对 skill source/config 的产出若可序列化，按 `source.key` 写 `skill.v2`/`config.derived`，指纹必须包含插件包版本+插件配置摘要。插件 hook 的运行时副作用不可缓存。
- **Warmup**：`warmup` 行只是“预热完成记录与产物索引”，不替代各 namespace 的实际 payload；读取业务缓存时仍按目标 namespace 查，避免重复拷贝大对象。`generation` 是本次 warmup 的递增序号，调用方可据此判断 warmup 是否已覆盖自己需要的 key。

### 3.3 cache_key、scope_key 与目录 scope

- `canonicalPath(p) = realpathSync(p)`（失败则 `path.resolve` 并记 warning）。按 POSIX 风格去除尾随 `/`（根 `/` 除外）。
- 项目级发现依赖两个边界：请求 `directory` 和向上发现的终止目录（Legacy worktree / V2 `location.project.directory`）。因此 scope 统一表示为：
  - 若 `stopRoot` 存在且是 `directory` 祖先：`scope_key = canonical(directory) + "\0" + canonical(stopRoot)`；
  - 全局/根级配置：`scope_key = ""`；
  - `cache_key` 中需要区分目录时也必须包含相同二元组，不能只用 `directory`，防止同一项目内不同子目录向上发现范围不同却误命中。
- 环境变量/平台差异（如 home 目录、PATH 中插件路径）如果会影响结果，必须进入指纹；否则不同 Pod 会共享错误结果。云端部署应固定 `HOME`/配置根，或将其纳入指纹。
- 租户隔离是主键前两列；同一个绝对路径在不同租户下是不同行。

### 3.4 fingerprint 算法

所有指纹统一为 UTF-8 canonical JSON 的 SHA-256 hex，canonical JSON 要求：对象 key 按字典序、数组保持语义顺序（文件列表按路径排序）、无多余空白。输入至少包含：

1. `cache_schema_version`（常量，与 `schema_version` 一致）与 opencode 版本/build id；
2. 与 namespace 相关的配置摘要：`skills.paths`、`skills.urls`、Legacy/V2 发现开关、`dot` 规则、插件配置摘要；
3. 本地文件 source：按 root 排序的各 manifest，entries 按相对路径排序，每项 `{ path: 相对 root 的路径, type: "file"|"symlink"|"dir", size, mtimeNs }`（`PgSharedCache.manifest` 的快速校验只 lstat 快照条目，不读文件正文、不递归 readdir）；
4. URL source：`{ url, etag, lastModified }`（来自上次成功响应）；需要刷新时对 URL 发条件 GET，服务器返回 304 且指纹不变则复用 payload，200 则更新指纹和 payload；禁止每次请求无条件拉取；
5. `scope_generation`：来自 `ns_shared_cache` 中固定行 `namespace='scope.version', cache_key=scope_key` 的 `payload.generation`（整数，不存在视为 0）。显式 reload/refresh 在同一事务里递增该值。

**每次请求的高性能磁盘/PG 一致性查验（必须这样实现，不能每次递归读盘或读文件内容）：**

1. 每个 Pod 在内存维护 `manifestSnapshot[root+filterKey] = { rootStat, entries, fingerprint }`。entries 只记录目录项和被过滤规则选中的文件（如 skill 相关的 `SKILL.md`/`.md` 文件），每项保存 `type`、`size`、`mtimeNs`（bigint 纳秒字符串，避免毫秒精度漏掉同毫秒修改）。
2. 每次使用缓存前做“快速校验”：只 `lstat` 快照中已记录的**根目录 + 每个条目**，逐个比较 `type/size/mtimeNs`。O(已有 skill/目录数量) 次 stat，不做 `readdir`、不读文件正文、不计算文件内容 hash。根目录或任一子目录 mtime 变化即可发现新增/删除文件；文件 mtime/size 变化即可发现编辑。
3. 若快速校验全部一致：直接复用快照中的 `fingerprint`，用一次 PG 主键查询 `WHERE app_id,user_id,namespace,cache_key AND fingerprint=$diskFingerprint` 判断磁盘与 PG 是否相同：
   - 命中（`fingerprint` 相同且 payload 有效）→ 直接反序列化读 PG，不 load 磁盘；
   - PG 无行或 `fingerprint` 不同 → 说明磁盘变了或本 Pod 尚未缓存，进入 load/解析并写回 PG。
4. 快速校验发现任意项不同（或冷 Pod 首次没有快照）：才执行一次目录扫描重建 manifest 和 fingerprint，再按第 3 步比较 PG。目录未变化时普通请求永不进入重建分支。
5. `scope.version` / 显式 reload 作为额外失效条件：显式 reload 递增 `scope.version` 后，新的 fingerprint 必然不同于 PG 旧行，从而触发重建；不能用本地内存版本替代 PG 比较。
6. 上述流程每次都会得到明确结论“磁盘指纹 == PG 指纹（读 PG）”或“不同/缺失（重新 load）”，Pod 本地快照只是加速 stat 校验，不是缓存权威。文件 watcher 仅作为本 Pod 可选的提前失效优化；没有 watcher 也不影响正确性。

补充约束：

- 一次请求内对同一 scope 的目录扫描只做一次；
- 保持 `manifestSnapshot` 缓存，避免每次请求重新递归 `readdir`；显式 reload 或本 Pod watcher 事件时清对应快照；
- 不能为了校验而每次读取全部 skill 文件内容或对整个项目目录递归遍历；manifest 的根只包含 skill/配置相关目录，过滤无关文件。

### 3.5 跨 Pod single-flight（不依赖 LISTEN/NOTIFY）

同一 `(tenant, namespace, cache_key, fingerprint)` 的 miss 使用表内短锁，不新增长连接：

1. 先读缓存：命中且未过期直接返回。
2. 未命中时在短事务中尝试成为计算者：
   ```sql
   INSERT INTO "public"."oc_ns_shared_cache"
     (app_id, user_id, namespace, cache_key, scope_key, fingerprint,
      schema_version, payload, lock_owner, lock_expires_at, updated_at)
   VALUES ($1,$2,$3,$4,$5,$6,$7,'{}'::jsonb,$owner,
           now_ms() + 10000, now_ms())
   ON CONFLICT (app_id, user_id, namespace, cache_key) DO UPDATE
   SET lock_owner = EXCLUDED.lock_owner,
       lock_expires_at = EXCLUDED.lock_expires_at,
       fingerprint = EXCLUDED.fingerprint,
       updated_at = EXCLUDED.updated_at
   WHERE oc_ns_shared_cache.fingerprint <> EXCLUDED.fingerprint
      OR oc_ns_shared_cache.expires_at IS NOT NULL AND oc_ns_shared_cache.expires_at <= now_ms()
      OR oc_ns_shared_cache.lock_owner IS NULL
      OR oc_ns_shared_cache.lock_expires_at <= now_ms()
   RETURNING lock_owner = $owner AS acquired;
   ```
   - 注意 `payload='{}'` 只出现在计算中的占位行；读缓存时必须校验 `lock_owner IS NULL` 且 `fingerprint` 匹配才有资格命中，绝不能用占位 payload 当结果。
   - 计算超过 10 秒时计算者可在工作间隙用条件更新续 `lock_expires_at`；Pod 崩溃后锁自动过期。
3. 获取锁成功：读源、计算 payload，在事务中把 `payload` 写成结果、清 `lock_owner`/`lock_expires_at`、写 `fingerprint`/`expires_at`。若写回时发现租户/行已被显式删除或 generation 已前进，仍然可以写入但需保证 fingerprint 对应最新内容；否则丢弃结果并重新读。
4. 获取锁失败：说明另一 Pod 正在算。等待者以 100ms 起、指数退避到 500ms 轮询该行，最长等待 **5 秒**；期间若行变为有效结果则直接返回；超时则不阻塞业务，自己按普通 reader 直接计算并尝试写回（写回用 `ON CONFLICT` 条件更新，只有 fingerprint 匹配/锁属于自己时覆盖，保证幂等）。
5. 任何路径都不得在持有 PG 事务/行锁时执行文件扫描、插件加载、网络请求等慢操作；锁必须是有 TTL 的短租约。

### 3.6 失效、清理与 Warmup 契约

- **显式刷新**：`/global/warmup`、配置/skill reload 先递增 `scope.version`（`INSERT ... ON CONFLICT DO UPDATE SET payload = jsonb_set(payload,'{generation}', (coalesce((payload->>'generation')::bigint,0)+1)::text`），再预热目标 namespace。新指纹自然不命中旧行；旧行可留待清理。
- **单 Pod dispose/reload**：只清本 Pod L1 与本地 `Warmup` 对象，绝不删除 `ns_shared_cache` 行。需要跨 Pod 失效时走上面的 `scope.version` 递增。
- **清理**：后台低频任务按 `shared_cache_expire_idx` 删除 `expires_at <= now_ms()` 且 `lock_expires_at` 为空或已过期的行；`scope.version` 行不过期。清理频率可配置，默认 10 分钟，按租户分批 `LIMIT 1000`。
- **Warmup 表结构改造**：`Warmup` 在 PG 模式下改为按 `(tenant, directory)` 索引的数据结构，不再有进程全局单 `root`；`enter/clear` 只影响当前执行上下文/本地 L1。`get` 的行为改为：查询 PG 对应 `warmup`/skill 行并校验指纹，命中返回，未命中按普通读穿加载。多个目录在同一 Pod 并存互不清空。
- **`/global/warmup` 请求/响应契约**：
  - 租户必须由认证中间件注入 `PgTenant.TenantContext`，缺失时返回 401/400，不写默认租户；
  - 目标目录由现有 `confpath`（必须是绝对路径且 basename 为 `.opencode`）推导为 `dirname(confpath)`，并规范化；响应保留现有字段，只做增量扩展，新增 `{ tenant, directory, generation, warmedKeys, failedKeys }`；
  - 处理器同步完成“计算并写回 PG + 写 `warmup` 完成记录”后才返回成功；单个 source 失败写 `failedKeys` 并返回部分成功状态，不能把半成品标为已命中；
  - 任意 Pod 后续收到该目录的 skill 请求，先查 PG 缓存，命中后不必再访问磁盘正文（仍需按 3.4 校验指纹）；
  - 未携带目录的全局 warmup 使用 `scope_key=""` 的全局来源，禁止把项目级结果写入全局空间。
- **Bootstrap preload**：PG 模式下 `InstanceStore` 首次创建实例时的 `forkDetach` 预加载只作为本 Pod 优化，不改变请求正确性；请求路径必须能自行懒加载/读穿 PG。bootstrap 失败不影响其他 Pod，也不得让请求依赖“某 Pod 已经 bootstrap 过”。

### 3.7 派生状态接入原则

`InstanceState` 内的状态分三类处理，编码时逐一归类，不允许“看起来能缓存就缓存”：

1. **纯配置/扫描派生且可 JSON 序列化**：进入 `ns_shared_cache`，按上面的 namespace/fingerprint 读取，例如 skill 发现/解析、有效的 agent/command/tool 定义摘要（注意脱敏）、project directories。每次使用都校验指纹或走 L1 TTL。
2. **依赖本地运行时对象**：如 MCP 连接、LSP、provider client、插件模块、watcher，按请求/首次使用懒初始化，属于 Pod 本地资源；其“已初始化”不能作为跨 Pod 前置条件。请求落到新 Pod 时自行初始化。
3. **只读常量/编译期内容**：仍可留在本地内存，不需要落 PG，但不得包含租户/项目可变数据。

---

## 4. SessionExecution 跨 Pod 协调（仅靠 PG 读写）

现有 PG 已持久化 `session_input`、`session_message`、`event`、`session_context_epoch`；但 `SessionExecution.local` 的 coordinator、active drain、wake、abort 目标仍是进程内。PG 模式增加集群协调实现，使 session drain 不再绑定某个 Pod。

**方案约束：不使用跨 Pod 唤醒、LISTEN/NOTIFY、Redis、消息队列或任何额外同步通道；正确性只依赖 PostgreSQL 事务、条件更新、行锁和轮询。**

### 4.1 执行租约表与 fencing（编码级规范）

```sql
CREATE TABLE "public"."oc_ns_session_execution_lease" (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  owner_id text,                       -- NULL 表示无主；格式见下
  lease_epoch bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle','running','cancelling')),
  status_payload jsonb,                -- SessionStatus.Info 的权威物化值；仅 running 时有效
  lease_expires_at bigint,             -- idle/无主时为 NULL
  heartbeat_at bigint,
  active_turn_id text,                 -- 当前 durable turn 标识，崩溃恢复用
  active_tool_call_id text,            -- 当前正在执行的工具调用（对应 part/message）
  cancel_requested_at bigint,
  cancel_requested_epoch bigint,       -- 只取消指定 epoch 的执行
  updated_at bigint NOT NULL,
  CONSTRAINT session_execution_lease_pk PRIMARY KEY (app_id, user_id, session_id),
  CONSTRAINT session_execution_lease_session_fk
    FOREIGN KEY (app_id, user_id, session_id, session_time_created)
    REFERENCES "public"."oc_session" (app_id, user_id, id, time_created)
    ON DELETE CASCADE
);
CREATE INDEX session_execution_lease_expire_idx
  ON "public"."oc_ns_session_execution_lease" (app_id, user_id, lease_expires_at)
  WHERE owner_id IS NOT NULL;
```

- `owner_id` 必须是**进程实例唯一 ID**，格式 `podName/uuid`（启动时生成 UUID，Pod 重启即变化）；不能只用 Pod 名，避免同一 Pod 重启后旧请求误认自身。
- `lease_epoch` 从 0 单调递增，每次新抢占 +1，永不复用；fencing 以 `(owner_id, lease_epoch)` 双条件。
- 时间比较一律使用 DB 的 `clock_timestamp()` 转毫秒，不使用 Pod 时钟。

#### 4.1.1 抢锁 SQL 与事务

抢占在单个短事务中完成（不包含任何 LLM/工具/IO 慢操作）：

1. 先读 `session` 得到 `time_created`（不存在则报 SessionNotFound，不写租约）。
2. 对租约行做原子 upsert：
   ```sql
   WITH t AS (SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS now_ms)
   INSERT INTO "public"."oc_ns_session_execution_lease" AS l
     (app_id, user_id, session_id, session_time_created, owner_id,
      lease_epoch, status, status_payload, lease_expires_at,
      heartbeat_at, updated_at)
   SELECT $1,$2,$3,$4,$owner,1,'running',$status_payload,
          t.now_ms + $ttl_ms, t.now_ms, t.now_ms
   FROM t
   ON CONFLICT (app_id, user_id, session_id) DO UPDATE
   SET owner_id = EXCLUDED.owner_id,
       lease_epoch = l.lease_epoch + 1,
       status = 'running',
       status_payload = EXCLUDED.status_payload,
       lease_expires_at = EXCLUDED.lease_expires_at,
       heartbeat_at = EXCLUDED.heartbeat_at,
       active_turn_id = NULL,
       active_tool_call_id = NULL,
       cancel_requested_at = CASE WHEN l.cancel_requested_epoch IS DISTINCT FROM l.lease_epoch
                                  THEN l.cancel_requested_at ELSE NULL END,
       cancel_requested_epoch = CASE WHEN l.cancel_requested_epoch IS DISTINCT FROM l.lease_epoch
                                     THEN l.cancel_requested_epoch ELSE NULL END,
       updated_at = EXCLUDED.updated_at
   WHERE l.owner_id IS NULL
      OR l.lease_expires_at <= EXCLUDED.heartbeat_at
   RETURNING l.lease_epoch, l.owner_id;
   ```
   返回行即抢锁成功，拿到 `lease_epoch`；无返回表示别人持有有效租约（包含同 Pod 其他实例/其他 Pod）。
   - 同一进程已经持有且租约有效时，不重复抢占也不递增 epoch，而是加入本地 coordinator 的同一 drain；这属于优化，跨进程仍以数据库结果为准。
   - 抢占成功后必须在同一事务或紧接着检查 `session_input`/continuation 是否有工作；没有工作可直接释放，避免空占。
3. **释放事务**（正常空闲）：
   ```sql
   UPDATE "public"."oc_ns_session_execution_lease"
   SET owner_id = NULL, status = 'idle', status_payload = NULL,
       lease_expires_at = NULL, active_turn_id = NULL,
       active_tool_call_id = NULL, updated_at = now_ms()
   WHERE app_id=$1 AND user_id=$2 AND session_id=$3
     AND owner_id=$owner AND lease_epoch=$epoch
   RETURNING 1;
   ```
   释放前在同一事务内用 `SELECT EXISTS` 检查是否仍有 pending `session_input` 或需要继续的 continuation；有则沿用当前租约继续下一轮，不释放。若释放更新返回 0 行，说明租约已被接管/过期丢失，立即停止本地执行。
   - 与并发 admit 的竞态：admit 事务先提交 `session_input`，再尝试抢租约；释放事务检查 pending 后若未发现（admit 尚未提交），释放先提交，admit 随后抢锁会成功；若发现 pending 则 owner 不释放。不会出现“输入已提交但无人执行且无人抢锁”的双重遗漏。
4. **续约 SQL**（每 `heartbeat_interval` 执行一次，长流期间由独立 fiber 执行）：
   ```sql
   UPDATE "public"."oc_ns_session_execution_lease"
   SET heartbeat_at = now_ms(), lease_expires_at = now_ms() + $ttl_ms, updated_at = now_ms()
   WHERE app_id=$1 AND user_id=$2 AND session_id=$3
     AND owner_id=$owner AND lease_epoch=$epoch
     AND status IN ('running','cancelling');
   ```
   返回 0 行即租约丢失。默认 `ttl_ms=15000`、`heartbeat_interval=5000`，可通过配置调整，但必须 `heartbeat_interval < ttl_ms / 2`。
5. **默认值集中定义**（PG 模式）：
   - lease TTL：15s；heartbeat：5s；owner 在收到 PG 连接错误时重试，连续失败或看到返回 0 行时终止本地执行并丢弃后续提交；
   - abort 检查：安全边界必查，另每 1s 轮询一次当前租约的 `cancel_requested_epoch`；
   - sweeper：每 5s 跑一次，按租户分批；
   - Permission/Question 轮询：500ms 起步、指数退避到 2s，等待期间同时续租和检查取消。

#### 4.1.2 fencing 的传播与覆盖范围

定义 `ActiveLease = { app_id, user_id, session_id, session_time_created, owner_id, lease_epoch }`，由抢锁成功返回，作为运行上下文（Effect service/runner context）传给整个 drain 调用链；**不得从 Pod 内存 Map 或全局变量反查 lease**。PG 模式下的写入封装为 `guardedWrite(lease, tx)`：

1. 事务开始时对租赁行执行：
   ```sql
   SELECT 1 FROM "public"."oc_ns_session_execution_lease"
   WHERE app_id=$1 AND user_id=$2 AND session_id=$3
     AND owner_id=$owner AND lease_epoch=$epoch
     AND status IN ('running','cancelling')
     AND lease_expires_at > now_ms()
   FOR UPDATE;
   ```
   同时顺带把 `heartbeat_at`/`lease_expires_at` 延长（等价于一次续约），避免长事务前刚过期。
2. 查不到行直接回滚并抛 `SessionLeaseLostError`，不执行任何写。事务内所有写完成后提交；若提交失败同样视为失败。
3. 必须经过 `guardedWrite` 的写操作（PG 模式）：
   - promote `session_input` → `session_message`/`message`/`part`；
   - 追加 message、part、`session_message`、todo、`session_context_epoch`；
   - 执行相关的 `event` 追加及 `event_sequence` 递增；
   - 工具调用开始/进度/结算、`ns_session_tool_run` 更新；
   - `active_turn_id`/`active_tool_call_id`/`status_payload` 更新；
   - session snapshot/compaction 等任何 session 派生持久化。
4. **不受 lease 限制的写**（任意 Pod 可执行，但各自需要自己的幂等/条件更新）：
   - 新 `session_input` 的 admit；
   - 用户 abort 写 `cancel_requested_*`；
   - Permission/Question 的 reply/reject 对 pending 行的 CAS 更新及对应事件；
   - scope version 等非执行状态更新。
5. 收到 `SessionLeaseLostError` 时：立即取消本地 fiber/停止继续读 provider 流（关闭 HTTP body）、不重试 provider、不再写 session 表；本地清理资源。新 owner 负责后续状态。旧 owner 不得尝试“补写”失败的工具结果。
6. SQLite/本地模式没有 lease，`guardedWrite` 退化为直接事务；调用点统一，避免 PG/本地两套逻辑分叉。

### 4.2 按需抢锁 + 低频兜底，不做高频全量轮询

正常路径**用的时候取一把**，不需要后台不断扫描所有 session：

1. **请求到来时按需抢锁**
   - `session.prompt` / `prompt_async` 先把输入 durable admit 到 PG `session_input`（独立提交，使用现有幂等规则）；
   - 然后当前请求 Pod 立即执行 4.1.1 抢占该 session 的租约；
   - 抢到：当前 Pod 直接进入 drain（同步 API 走当前请求，异步 API 在本 Pod 启动 detached fiber）；
   - 没抢到说明已有其他 Pod/执行者持有有效 lease：输入已经在 inbox，通知当前 owner 的唯一机制是 owner 自己在安全边界重读 inbox（以及释放事务中的重查），当前请求不等待其他 Pod 内存会话。
2. **同步与异步 API 语义**（PG 模式明确区分）：
   - `prompt_async`：admit 提交后，若本 Pod 抢到 lease 则本 Pod 异步执行；未抢到则返回 accepted（现有响应语义不变，不报错），输入由当前 owner 重读或 sweeper 保底执行；
   - 同步 `/session/:id/message`（需要返回 assistant 结果）：admit 后若本 Pod 抢到 lease 直接执行并返回；若未抢到，当前 Pod **轮询 PG**：等待对应输入被 promote、其 assistant message 完成或产生终态错误事件（按 `session_input.promoted_seq` / message/time / event 游标判断），最长等待由请求超时/取消控制，期间不持有 lease、不写 session 表。客户端断开只停止等待，不自动 abort 执行。无法等待的独占类请求（如要求立即运行的 shell/命令）尝试抢 lease 失败时返回 `409 SessionBusy`，响应体带 `sessionID`，不伪装成功；
   - 上述等待属于“等本次请求结果”，与高频全量扫描无关。
3. **低频兜底 sweeper**
   - 后台每 5 秒（可配置）按租户扫描候选，只处理请求路径覆盖不到的情况：
     a. 有过期 lease 且存在未完成状态/待处理 input 的 session；
     b. 有 pending `session_input` 但无有效 lease 的 session；
     c. lease 有效但 `active_turn_id IS NOT NULL` 且 owner 持续未续约（已进入 a 的过期判定）；
     d. `ns_session_tool_run` 处于 running 但所属 lease 已过期（崩溃遗留工具）。
   - 候选 SQL（每个租户独立连接/PgTenant 上下文执行，`LIMIT 100`）：
     ```sql
     -- 过期或无主租约的 session
     SELECT l.session_id
     FROM "public"."oc_ns_session_execution_lease" l
     WHERE l.app_id=$1 AND l.user_id=$2
       AND l.owner_id IS NOT NULL AND l.lease_expires_at <= now_ms()
     UNION ALL
     SELECT si.session_id
     FROM "public"."oc_session_input" si
     LEFT JOIN "public"."oc_ns_session_execution_lease" l
       ON l.app_id=si.app_id AND l.user_id=si.user_id AND l.session_id=si.session_id
     WHERE si.app_id=$1 AND si.user_id=$2
       AND si.promoted_seq IS NULL
       AND (l.session_id IS NULL OR l.owner_id IS NULL OR l.lease_expires_at <= now_ms())
     LIMIT 100;
     ```
     `session_input` 需补索引 `(app_id, user_id, promoted_seq, session_id)`（WHERE promoted_seq IS NULL 可做部分索引）；过期租约走 `session_execution_lease_expire_idx`。
   - 对每个候选执行 4.1.1 抢占；只有抢到者处理。抢到后：
     - 若 `active_turn_id`/running `ns_session_tool_run` 遗留：按 4.4 标记中断工具失败、清理 pending Permission/Question（将属于旧 epoch 的 pending 置为 cancelled 并写事件），不自动重试 provider；
     - 重新加载 pending `session_input`，正常执行后续 drain（新输入可以执行，旧 provider turn 不续跑）。
   - 跨租户批量调度器只负责枚举租户并排队，不得绕过租户上下文查询数据；每个租户的候选查询和写入都带 `app_id/user_id`。
4. **等待外部响应时的读取**
   - Permission/Question 等待中：owner 轮询对应 PG 行（无响应时退避），不依赖连接路由到发起 Pod；
   - SSE/WebSocket 事件流：连接所在 Pod 按 `(aggregate_id, seq)` 游标轮询 PG `event` 表，默认 250ms 间隔、空闲退避到 1s，读到增量即推送；不能使用进程内 PubSub 作为跨 Pod 事件来源。
5. **其他要求**
   - 任意 Pod 的 drain 都从 PG 重新加载 projected history、epoch/snapshot 和 inbox，不依赖之前处理请求的 Pod 内存。
   - 同 Pod 本地快速抢锁/coordinator 可以保留作延迟优化，但**不能作为正确性前提**；正确性来自 PG 条件更新 + fencing + sweeper。

### 4.3 中断、状态、事件、Pending 请求（编码级）

#### 4.3.1 abort/interrupt

- 任意 Pod 执行 abort：读取该 session 当前租约（若有有效 owner），条件写：
  ```sql
  UPDATE "public"."oc_ns_session_execution_lease"
  SET cancel_requested_at = now_ms(),
      cancel_requested_epoch = lease_epoch,
      status = CASE WHEN status='running' THEN 'cancelling' ELSE status END,
      updated_at = now_ms()
  WHERE app_id=$1 AND user_id=$2 AND session_id=$3
    AND owner_id IS NOT NULL AND lease_expires_at > now_ms();
  ```
  同时追加 durable control event（取消事件）以便无 lease/未来接管者知道曾请求取消。HTTP 响应在 PG 提交后返回，不承诺已中断 provider 流。
- owner 在以下点检查：每个 provider turn 边界、工具开始/结束、promote 输入前、写入事务前，以及每 1s 定时轮询：
  ```sql
  SELECT cancel_requested_epoch FROM ns_session_execution_lease
  WHERE app_id=$1 AND user_id=$2 AND session_id=$3
    AND owner_id=$owner AND lease_epoch=$epoch;
  ```
  当 `cancel_requested_epoch = lease_epoch` 时取消本地 fiber、关闭流；在受保护事务中把当前执行状态结算为已取消（不提交未完成输出），然后释放/进入正常收尾。取消只针对该 epoch，不误取消接管后的新执行。
- 若 abort 到达时无有效 owner（或 owner 死在半路）：abort 事件持久化；下次抢占者看到属于旧 epoch 的取消状态直接结算中断工具/待处理输入（按现有可见语义标记 cancelled），不启动新 provider turn。

#### 4.3.2 SessionStatus / SessionRunState

- **SessionStatus**：
  - `set(sessionID, status)` 在 PG 模式不得只写本地 Map。执行中状态通过 `guardedWrite` 更新 `ns_session_execution_lease.status_payload`（`running`/`cancelling` 对应 `busy` 类 Info，保留现有 `SessionStatus.Info` 结构），并追加现有状态事件；
  - `get(sessionID)`：查询 lease 行；有效 lease（`owner_id IS NOT NULL AND lease_expires_at > now_ms()`）返回 `status_payload`（缺失则 `{type:"busy"}`）；否则返回 `{type:"idle"}`；
  - `list()`：查询当前租户所有有效 lease（`owner_id IS NOT NULL AND lease_expires_at > now_ms()`）返回 Map；索引使用 expire 索引并过滤 owner 非空；
  - `idle` 只能在释放事务（4.1.1）中清空 `status_payload` 并写 idle 事件，不能在租约丢失后由旧 owner 补写。
- **SessionRunState**：
  - `assertNotBusy(sessionID)`：PG 模式检查有效 lease 是否存在（`SELECT 1 ... WHERE owner_id IS NOT NULL AND lease_expires_at > now_ms()`，加 `FOR SHARE` 或普通读后由真正抢占做最终裁决）；存在则抛 busy。不能读本地 runners Map；
  - `ensureRunning`/`runner`：改为“尝试 4.1.1 抢 lease → 抢到后在本 Pod 启动/复用 drain”；返回的 runner 句柄只代表本 Pod 执行资源；没抢到不创建假 runner；
  - `cancel(sessionID)`：写 4.3.1 取消标记；若本 Pod 正好是 owner，同时触发本地取消；若 owner 在其他 Pod，不尝试远程调用，由 owner 轮询感知。`BackgroundJob` 取消仍由本 Pod 对该 session 发起的任务执行，跨 Pod 后台任务状态记录在 `ns_session_tool_run`，由接管者按 4.4 标记中断；
  - `startShell` 等需要本地子进程的方法：先抢 lease 或确认本 Pod 已是 owner；不是 owner 且抢不到返回冲突，不能在其他 Pod 占 lease 时偷偷执行。
- **SessionRequestMeta**：PG 模式移除进程内 sticky map 依赖；请求头中的租户/业务 metadata 在 admit/session 创建时校验后写入 PG `session.metadata`（或现有对应持久字段），执行前从 PG session 记录读取并构造上下文。若两者冲突，以 PG 持久值中允许更新的字段规则为准（显式 PATCH 才更新），不能依赖上一个请求所在 Pod 的环境变量/内存。

#### 4.3.3 Permission / Question

新增两张租户级表；状态机通过条件更新实现，不存 Deferred 跨 Pod：

```sql
CREATE TABLE "public"."oc_ns_permission_request" (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  permission text NOT NULL,
  patterns jsonb NOT NULL,
  metadata jsonb,
  always jsonb NOT NULL DEFAULT '[]'::jsonb,
  tool jsonb,
  tool_call_id text,
  owner_id text,
  owner_lease_epoch bigint,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','approved','rejected','corrected','cancelled','expired')),
  reply text,
  reply_message text,
  created_at bigint NOT NULL,
  responded_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT permission_request_pk PRIMARY KEY (app_id, user_id, id),
  CONSTRAINT permission_request_session_fk
    FOREIGN KEY (app_id, user_id, session_id, session_time_created)
    REFERENCES "public"."oc_session" (app_id, user_id, id, time_created) ON DELETE CASCADE
);
CREATE INDEX permission_request_pending_idx
  ON "public"."oc_ns_permission_request" (app_id, user_id, session_id, state);

CREATE TABLE "public"."oc_ns_session_question" (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  questions jsonb NOT NULL,
  tool jsonb,
  tool_call_id text,
  owner_id text,
  owner_lease_epoch bigint,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','answered','rejected','cancelled','expired')),
  answers jsonb,
  created_at bigint NOT NULL,
  responded_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT session_question_pk PRIMARY KEY (app_id, user_id, id)
);
CREATE INDEX session_question_pending_idx
  ON "public"."oc_ns_session_question" (app_id, user_id, session_id, state);

-- “always allow” 授权必须跨 Pod 持久化，不能只存在发起 Pod 的 approved 数组
CREATE TABLE "public"."oc_ns_session_permission_grant" (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  permission text NOT NULL,
  pattern text NOT NULL,
  action text NOT NULL CHECK (action IN ('allow','deny')),
  source_request_id text,
  created_at bigint NOT NULL,
  CONSTRAINT session_permission_grant_pk
    PRIMARY KEY (app_id, user_id, session_id, permission, pattern)
);
```

行为：

- `ask`（执行 Pod）：
  1. 在同一受保护事务中读取本 session grants（`ns_session_permission_grant`），按现有 `evaluate` 规则判断 deny/allow/ask；需要询问时插入 `ns_permission_request`（`state='pending'`，带 `owner_id`/`owner_lease_epoch`）并追加 `Event.Asked`，一起提交；
  2. 阻塞等待：不得持锁等待用户；每 500ms～2s 轮询该行状态，同时检查 lease/abort。看到 `approved/rejected/corrected/cancelled` 后按对应结果继续/失败；若本 Pod lease 丢失，立即放弃本地等待（工具流会被中断），不消费其他 Pod 的结果；
  3. 行状态已不是 pending 时不能再改写。
- `reply`（任意 Pod）：
  - 单事务 `UPDATE ns_permission_request SET state=..., reply=..., reply_message=..., responded_at=now_ms(), updated_at=now_ms() WHERE app_id=$1 AND user_id=$2 AND id=$3 AND state='pending' RETURNING ...`；返回 0 行则按现有语义返回 not found（已处理），不重复生效；
  - `reject`：同一事务把该 session 其他 pending 的 permission/question 也按现有语义 reject/cancel，并写事件；
  - `always`：把 `info.always` 对应规则插入 `ns_session_permission_grant`，并在同一事务里用新 grants 重新评估该 session 其他 pending 请求，满足 allow 的 CAS 置为 approved 并写事件；
  - 所有事件与状态更新同一事务提交；当前 owner 轮询到行变化后执行。
- Question 同理：`ask` 插入 pending + Event.Asked；`reply` CAS `pending → answered` 写 answers 和事件；`reject` CAS `pending → rejected`。多 Pod 同时 reply 只有一个 CAS 成功。
- 接管清理：新 owner 拿到过期租约后，把 `owner_lease_epoch < 新 epoch` 且仍 pending 的 permission/question 置为 `cancelled`（写事件），因为这些请求对应的工具调用已中断；不自动重新 ask 或重试工具。
- SQLite/本地模式继续使用现有内存实现；PG 模式接口签名不变，调用方不区分。

#### 4.3.4 事件、SSE 与 projector

- 权威事件仍是 `event` 表 + `event_sequence`；执行写入通过 4.1.2 的 `guardedWrite` 在业务事务内一并分配 `seq`（`UPDATE event_sequence SET seq=seq+1 ... RETURNING seq`）并插入 `event`，保证“状态变更与事件”原子提交，不会出现有事件无状态/有状态无事件。
- 需要补查询索引：`event (app_id, user_id, aggregate_id, seq)`（注意 `event` 是分区表，在父表建索引会落到各分区；时间分区裁剪仍需读路径带租户+aggregate）。
- SSE/WebSocket 连接所在 Pod 维护游标 `(aggregate_id, lastSeq)`，从 0 或客户端提供 cursor 开始轮询：
  ```sql
  SELECT id, seq, type, data, time FROM "public"."oc_event"
  WHERE app_id=$1 AND user_id=$2 AND aggregate_id=$3 AND seq > $lastSeq
  ORDER BY seq ASC LIMIT 500;
  ```
  使用 `(aggregate_id, seq)` 唯一性保证无重复/无跳号；每 250ms 轮询，空闲退避到 1s；连接断开后客户端凭 cursor 任意 Pod 重放。
- Projector（`EventV2` 投影）不允许每个 Pod 都独立全量投影造成重复副作用：
  - 当前实现把 projector 放在 durable event 的同一 PG 事务内执行（含 `PgExecutionLease.fence` 校验 owner/epoch），投影结果、`event_sequence` 递增和 `event` 插入原子提交；事务失败/崩溃整体回滚，其他 Pod 不会重放未提交投影；
  - 预留 `ns_event_projection` 表记录 `(projector_name, aggregate_id, last_seq, owner_id, lease_expires_at)`，若未来引入外部副作用/异步投影，必须以 `SELECT ... FOR UPDATE SKIP LOCKED` 或短租约领取某个 aggregate 的投影权，按 `last_seq` 递增处理并与 `last_seq` 同事务提交，投影本身仍须幂等；
  - 当前所有需要跨 Pod 的 SSE 事件（session durable 事件以及 permission/question 的状态事件）均写入 `event` 表并通过 PG 轮询重放；非 durable 的本地事件仅用于本 Pod 即时通知。
- `EventV2` 本地 PubSub 仅用于**本 Pod 内**即时通知（降低同 Pod 延迟），不能作为跨 Pod 事件来源；任何订阅跨 Pod 状态都必须从 PG 轮询/重放。

### 4.4 崩溃恢复与工具状态边界

- **接管触发**：租约过期（DB 时间）后，请求按需抢锁或 sweeper 抢锁成功即接管。接管者首先在受保护事务内：
  1. 把旧 lease epoch 对应的 pending permission/question 置为 cancelled（4.3.3）；
  2. 查询该 session 仍为 running 的 `ns_session_tool_run`（见下表），按现有 `failInterruptedTools` 语义把对应工具 part 结算为失败/中断（写入错误结果并发布事件），设置 `state='interrupted'`，不重新启动子进程；
  3. 清理 `active_turn_id`/`active_tool_call_id`；
  4. 重新加载 PG 中的 pending `session_input`，正常执行新的输入。
- **默认不自动重试未完成的 provider 调用**：正在进行的 `llm.stream` 可能已产生成本/外部副作用，租约接管不能自动重放；接管时按现有 `failInterruptedTools` 语义结算/标记中断工具。
- provider turn 的自动续跑需要单独的 durable turn 状态、幂等策略和显式设计后再开启；不能仅靠租约过期就重试。`active_turn_id` 只用于识别“崩溃时是否有未完成 turn/工具需要标记中断”，不表示可自动续跑。
- **工具运行状态表**（PG 模式新增，替代依赖进程内 BackgroundJob 内存）：
  ```sql
  CREATE TABLE "public"."oc_ns_session_tool_run" (
    app_id text NOT NULL,
    user_id text NOT NULL,
    id text NOT NULL,                    -- tool call id
    session_id text NOT NULL,
    session_time_created bigint NOT NULL,
    message_id text,
    part_id text,
    tool_name text NOT NULL,
    state text NOT NULL CHECK (state IN ('running','completed','failed','interrupted')),
    owner_id text NOT NULL,
    lease_epoch bigint NOT NULL,
    started_at bigint NOT NULL,
    completed_at bigint,
    result jsonb,
    updated_at bigint NOT NULL,
    CONSTRAINT session_tool_run_pk PRIMARY KEY (app_id, user_id, id)
  );
  ```
  工具开始/结束写该表必须走 `guardedWrite`（属于 session 执行写）；工具子进程/内存对象仍是 Pod 本地资源，Pod 崩溃后由接管者将 running 标记为 interrupted。`BackgroundJob` 若需跨 Pod 查询状态，以该表/事件为准，不查询其他 Pod 内存。
- **pending 输入不被旧 Pod 重复 promote**：promote 输入是 `guardedWrite` 内操作，通常用 `UPDATE session_input SET promoted_seq=... WHERE ... promoted_seq IS NULL RETURNING ...` 的单行条件更新保证每个 input 只被一个有效 epoch promote；租约丢失事务回滚，新 owner 可继续处理剩余 pending。`session_input` admit 与 promote 的事务边界保持现有设计。
- 现有 `session_input` 的 promote 必须由 fencing/事务保证不被旧 Pod 重复 promote。

---

## 5. 对原 plan 的增量影响

### 5.1 表清单和 DDL

新增租户级表（全部带 `app_id`、`user_id`；时间字段沿用现有 DDL 的 epoch ms `bigint` 约定）：

- `ns_shared_cache`
- `ns_session_execution_lease`
- `ns_permission_request`
- `ns_session_question`
- `ns_session_permission_grant`
- `ns_session_tool_run`
- `ns_event_projection`

DDL 文件需加入这些表的 `CREATE TABLE`、主键/唯一约束、外键和索引；schema 版本保持 `postgres_b2_v1`，不引入 v1→v2 版本迁移，应用仍不执行运行时 DDL，启动只读校验表和版本存在。索引至少包含：

- `shared_cache_scope_idx`、`shared_cache_expire_idx`；
- `session_execution_lease_expire_idx`；
- `session_input (app_id, user_id, promoted_seq, session_id)` 部分索引（`WHERE promoted_seq IS NULL`）；
- `permission_request_pending_idx`、`session_question_pending_idx`；
- `event (app_id, user_id, aggregate_id, seq)` 索引（分区表在各分区生效）；
- `ns_session_tool_run (app_id, user_id, session_id, state)`；
- `ns_event_projection` 主键 `(app_id, user_id, projector_name, aggregate_id)`。

### 5.2 代码改造范围补充

PG 模式下不能保留为 Pod 本地权威状态：

- Legacy `Skill`：`parseCache`、`scanCache`、`Skill.discovery`/`Skill.state` → PG `ns_shared_cache`（3.2/3.4 规范）；
- `SkillV2`：layer 内 `cache` Map → PG `ns_shared_cache`（source key + 指纹）；
- `Warmup`：进程全局 `enabled/root/data/inflight` → 按 `(tenant,directory)` 的 PG `ns_shared_cache`，支持多 root、多 Pod 共享；
- `InstanceStore` 中 skill/config/agent/tool 等派生状态：按 3.7 分类，可序列化派生走 `ns_shared_cache`，本地运行时对象按请求懒初始化和重建，不依赖某 Pod 初始化过；
- `SessionExecution` / `SessionRunCoordinator` → PG `ns_session_execution_lease` + 4.1.1 SQL + fencing + 4.2 sweeper（不依赖跨 Pod 唤醒/NOTIFY）；
- `SessionStatus` / `SessionRunState` / `SessionRequestMeta`：按 4.3.2 从 PG lease/event/session.metadata/请求上下文读取；
- `EventV2` PubSub / projector：durable event 表为权威，SSE 按 4.3.4 游标轮询，projector 用 `ns_event_projection` 单飞/幂等；
- `Permission` / `Question` pending 状态：按 4.3.3 持久化 PG，任意 Pod 可收响应，执行者轮询状态；
- 工具运行进度/中断状态：`ns_session_tool_run` + lease/event，按 4.4 接管结算。

### 5.3 实施阶段增补

在原有 Phase 5 之后或并行增加：

1. 交付并校验 `ns_shared_cache`、`ns_session_execution_lease`、`ns_permission_request`、`ns_session_question`、`ns_session_permission_grant`、`ns_session_tool_run`、`ns_event_projection` 表/索引，并保持 schema 版本 `postgres_b2_v1`；
2. 实现 PG 共享缓存读穿/写回/指纹/single-flight/失效，接入 Legacy `Skill`、`SkillV2`、`Warmup` 及 3.7 派生状态；
3. 实现 PG 版 `SessionExecution` 协调：4.1 租约/续约/fencing、4.2 按需抢锁与 sweeper、4.3 abort/状态/Permission/Question；
4. 实现 durable event 基于 `(aggregate_id, seq)` 游标的轮询读取/重放和 projector 单飞/幂等（不引入 LISTEN/NOTIFY）；
5. 实现 `ns_session_tool_run` 与 4.4 接管清理，验证不重复执行旧 provider 调用；
6. 移除 PG 模式对 sticky routing 的依赖，做跨 Pod warmup/session/message 组合测试、Pod 崩溃接管、租约丢失 fencing、并发 same-session input 测试；
7. 压测连接池、慢查询、长事务、租约续期、锁等待、`ns_shared_cache` 热点 key 和多 Pod 并发不同 session 执行。

---

## 6. 验收清单增补

- PG 模式下同一次会话的 warmup、session 创建、message 请求可分别落到不同 Pod，skill 从 PG 共享缓存命中，无需各 Pod 重复读盘解析；指纹变化或显式 reload 后能失效旧结果。
- 不依赖 sticky routing；Pod 本地缓存不是正确性来源；Pod 重启后任意 Pod 可继续处理请求。
- 单 Pod dispose 不会清空其他 Pod 依赖的共享缓存；配置/skill 变更能按指纹/`scope.version` 生效；`/global/warmup` 在缺租户时拒绝且结果写入正确租户。
- 同一 session 任意时刻最多一个有效执行租约；租约过期后其他 Pod 可接管，fencing 防止旧 owner 继续写入，旧 owner 丢失租约后不重试 provider、不补写。
- 跨 Pod abort 写入 PG 后由 owner 轮询/安全边界生效；SessionStatus/RunState 任意 Pod 查询一致，`assertNotBusy`/`startShell` 不只检查本 Pod。
- Permission/Question pending 状态和“always allow” grants 跨 Pod 一致；两个 Pod 同时 reply 仅一个成功；SSE/WebSocket 按 PG 事件游标轮询继续接收/重放事件。
- 租约接管默认不自动重试未完成的 provider 调用；中断工具按现有语义结算，pending 权限/问题被清理，旧工具子进程不跨 Pod 续跑。
