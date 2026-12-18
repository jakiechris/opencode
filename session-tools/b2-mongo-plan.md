# B2 方案：Mongo 共享主存储多租户接入

> 说明：本文中的 **B2 方案** 指：**Mongo 作为 opencode 的主持久化数据库，所有租户数据共享 Mongo 库，通过 `app_id` + `user_id` 做逻辑隔离**，逻辑上等价于“每个应用、每个用户一个独立 sqlite.db”。
>
> 不是把 SQLite 文件整体作为 blob 存进 Mongo 的变体（SQLite 依赖文件锁、mmap、journal/WAL 语义，Mongo blob 无法可靠承载）。

---

## 0. 外部接入速查（先看这里）

### 0.1 启动前配置 Mongo 连接串

Mongo 连接配置拆成三个环境变量分别提供，代码不硬编码，也不把用户名密码拼进 URL 字符串。启动 opencode 的进程/容器/服务必须先 export：

```bash
export OPENCODE_STORAGE=mongo
export OPENCODE_MONGO_URL='mongodb://T0MLLMA-dds.dbstg.paic.com.cn:14577/dds_laipllma?retryWrites=true&writeConcern=majority'
export OPENCODE_MONGO_USERNAME='dds_laipllmaopr'
export OPENCODE_MONGO_PASSWORD='__u^UCQv6'
```

- `OPENCODE_STORAGE=mongo` 开启 B2 多租户 Mongo 模式；不设置时默认 `sqlite`。
- `OPENCODE_MONGO_URL` 在 `mongo` 模式下必填，只包含协议、host/port、数据库名和 query 参数，不含用户名密码。
- `OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD` 在 `mongo` 模式下必填；代码用 driver 的 `auth.username`/`auth.password` 传原始值，不要求手工 URI 编码。
- 任一变量缺失、格式错误或启动 ping 失败时 opencode 直接启动失败，不回退 SQLite。
- 部署示例（systemd、Docker、K8s）见 [2.1 连接配置与环境变量](#21-连接配置与环境变量)。

### 0.2 所有业务请求必须携带 app_id + user_id

除公开白名单（`GET /global/health`、`GET /doc`、静态资源）和仅管理员接口外，**所有业务请求都必须在 `x-message-meta` 请求头中放好 `app_id` 和 `user_id`**。

`x-message-meta` 是 JSON object 字符串，租户字段固定为 `app_id`、`user_id`：

```http
x-message-meta: {"app_id":"my-app","user_id":"user-123"}
```

消息/会话请求同时还需要传其他 metadata 时，合并放在同一个 JSON 里：

```http
x-message-meta: {"app_id":"my-app","user_id":"user-123","trace-source":"gateway","reqId":"req-001"}
```

适用范围包括但不限于：

- session 创建、查询、更新、删除、abort、dispose、fork、revert
- message、prompt、prompt_async 及 v2 `session_input`
- `/event`、`/global/event`、SSE / WebSocket
- sync、permission、question、project、workspace、file、pty、mcp、provider、config、instance、tui、experimental 等所有租户接口

规则：

- `app_id`、`user_id` 必须为非空字符串，格式满足 `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`。
- header 缺失、不是合法 JSON object、缺少任一字段或格式非法：`400 Bad Request`。
- 可信网关必须先剥离客户端传入的 `x-message-meta` 中租户字段，再统一注入可信的 `app_id`/`user_id`；opencode 校验通过后把这两个字段从业务 metadata 中移除，不写入 `session.metadata`。
- 服务认证仍走现有 `authorization` / `OPENCODE_SERVER_PASSWORD`（或后续 Bearer/JWT）；认证失败 `401`，认证身份与租户字段不一致 `403`。
- 操作不属于当前 `(app_id, user_id)` 的 sessionID 统一返回 `404`，不泄露其他租户 session 是否存在。
- 浏览器直接连接网关时，由网关在握手/代理请求上注入该 header；客户端不能自行伪造租户身份。opencode serve 内置前端弹窗填写租户属于受信内部部署模式，见 0.3。

示例：

```bash
curl -X POST 'http://127.0.0.1:4096/session' \
  -H 'content-type: application/json' \
  -H 'x-message-meta: {"app_id":"my-app","user_id":"user-123"}' \
  -d '{"title":"demo"}'
```

### 0.3 opencode serve 前端租户交互

B2 模式下 opencode serve 自带 Web 前端需要支持填写和展示租户身份：

1. **创建 session 前必须弹窗填写 `app_id`、`user_id`**
   - 两个字段必填，不允许空值或默认值，格式校验规则同 0.2。
   - 用户取消弹窗时不得创建 session，也不得静默使用上一次/全局租户。
   - 创建请求的 `x-message-meta` 必须携带弹窗中填写的 `app_id`、`user_id`；这两个字段不放 request body，也不写入 `session.metadata`。
   - 创建成功后前端必须保存 `session_id -> (app_id, user_id)` 绑定关系。
2. **同一 session 的后续所有请求必须使用绑定的租户 header**
   - 消息、prompt/prompt_async、abort、revert、fork、删除、permission/question 响应、file/sync，以及 SSE/WebSocket/PTY 连接等，都必须携带该 session 对应的 `x-message-meta`。
   - 不允许用“当前最后填写的 app/user”或“页面全局 app/user”替代 session 自己的绑定，避免切换会话时串租户。
   - 刷新页面或重新打开已有 session 后，必须能恢复该 session 的 `app_id`/`user_id`：由 session 详情/列表响应返回顶层只读字段 `app_id`、`user_id`，前端可同时保存在本地存储；禁止从 `session.metadata` 推断。
   - 如果找不到某 session 的租户绑定，前端不得猜测或发不带 header 的请求，应要求用户重新填写或提示重新选择 session。
3. **会话列表展示每个会话的 `app_id`、`user_id`**
   - 列表项/标题区域必须展示该会话所属 `app_id` 和 `user_id`，并能随 session 切换更新当前上下文。
   - 后端 session 响应必须返回顶层只读字段 `app_id`、`user_id`，不能只藏在 `metadata`。
   - `GET /session` 仍然只返回请求头所指定租户的会话，单次请求不能跨租户；如果前端需要在一个列表中汇总多个 app/user 的会话，只能由前端按各租户分别查询并合并，或由受信的管理/聚合接口提供，禁止放宽普通 `/session` 接口为跨租户查询。
4. **实现方式与限制**
   - 前端 SDK/client 层统一注入 `x-message-meta`，不要在每条业务代码零散拼接。
   - 浏览器原生 `EventSource` 不能自定义 header；直连 `opencode serve` 时 SSE/流式接口必须走支持自定义 header 的 fetch 流式客户端，或经网关注入 header。
   - serve 前端弹窗填写属于受信内部部署/开发模式的租户来源；若对外暴露，必须由认证/JWT/可信网关校验并覆盖 `x-message-meta`，不能让任意浏览器伪造其他租户身份。

---

## 1. 目标与约束

### 1.1 目标

- 一个或多个 opencode 实例连接同一个 Mongo 集群。
- 支持多应用、多用户，所有业务数据带 `app_id`、`user_id`。
- 租户隔离逻辑上对应“每个 app + user 一个 sqlite.db”。
- 请求缺失租户身份时**默认拒绝（fail-closed）**，不落到默认租户。
- opencode 的数据访问层从 SQLite/Drizzle 迁移到 Mongo，同时保留现有 session/message/part/event 语义。

### 1.2 非目标 / 明确不做

- 不把 SQLite 文件作为二进制 blob 存 Mongo 后多实例共享打开。
- 不按每个 app/user 动态创建独立 database 或 collection。
- 不依赖 Mongo admin 权限做集群管理、健康检查。
- 不信任客户端单独传入的 `app_id`/`user_id`，必须和认证身份或签名上下文绑定。

---

## 2. 目标 Mongo 具体情况

### 2.1 连接配置与环境变量

**强制约束：Mongo 连接串只能通过环境变量提供，代码中不硬编码目标 Mongo 地址、用户名、密码或完整 URI。**

#### 环境变量定义

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `OPENCODE_STORAGE` | 否 | 存储模式：`sqlite`（默认，保持现有单机模式）或 `mongo`（B2 多租户模式） |
| `OPENCODE_MONGO_URL` | `mongo` 模式必填 | Mongo 连接串，只含协议、host/port、数据库名和 query 参数，不含用户名密码 |
| `OPENCODE_MONGO_USERNAME` | `mongo` 模式必填 | Mongo 用户名，原始字符串，不手工 URI 编码 |
| `OPENCODE_MONGO_PASSWORD` | `mongo` 模式必填 | Mongo 密码，原始字符串，不手工 URI 编码 |
| `OPENCODE_MONGO_DB` | 否 | 数据库名兜底；仅当 `OPENCODE_MONGO_URL` 的 path 中未包含数据库名时使用 |
| `OPENCODE_MONGO_SERVER_SELECTION_TIMEOUT_MS` | 否 | 选主超时，单位 ms，默认 `10000` |
| `OPENCODE_MONGO_SOCKET_TIMEOUT_MS` | 否 | socket 超时，单位 ms，默认 `30000` |
| `OPENCODE_MONGO_MAX_POOL_SIZE` | 否 | 单进程连接池上限，默认 `50` |
| `OPENCODE_MONGO_EVENT_RETENTION_DAYS` | 否 | `oc_mgo_events_YYYYMMDD` 保留策略按天计算，默认 `30`（清理时按整天 collection drop）；`0` 表示不自动清理 |

`OPENCODE_MONGO_URL` 包含：

- 协议：`mongodb://`
- host:port
- 数据库名，例如 `/dds_laipllma`
- `retryWrites=true`
- `writeConcern=majority`
- 如需显式指定认证库，可加 `authSource=...`；不指定时默认使用 URI path 中的数据库

用户名、密码只通过 `OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD` 环境变量提供，不拼进 `OPENCODE_MONGO_URL`。

目标 Mongo 的凭据信息仅作为当前环境配置示例，不应硬编码进源码：

| 项目 | 当前目标环境值 |
|---|---|
| 入口地址 | `T0MLLMA-dds.dbstg.paic.com.cn:14577` |
| 数据库 | `dds_laipllma` |
| 用户名 | `dds_laipllmaopr` |
| 密码 | `__u^UCQv6`（原始值，不需要 URI 编码） |
| 认证库 | `dds_laipllma` |
| 现有连接参数 | `retryWrites=true&writeConcern=majority` |

当前目标环境对应的环境变量示例：

```bash
export OPENCODE_MONGO_URL='mongodb://T0MLLMA-dds.dbstg.paic.com.cn:14577/dds_laipllma?retryWrites=true&writeConcern=majority'
export OPENCODE_MONGO_USERNAME='dds_laipllmaopr'
export OPENCODE_MONGO_PASSWORD='__u^UCQv6'
```

#### 配置方法

**1）Shell / 进程启动**

```bash
export OPENCODE_STORAGE=mongo
export OPENCODE_MONGO_URL='mongodb://host:port/dds_laipllma?retryWrites=true&writeConcern=majority'
export OPENCODE_MONGO_USERNAME='dds_laipllmaopr'
export OPENCODE_MONGO_PASSWORD='__u^UCQv6'
python3 /data/mongo_audit.py   # 审计脚本示例；opencode 本身通过进程环境读取
```

opencode 启动时直接读取 `process.env.OPENCODE_MONGO_URL`、`process.env.OPENCODE_MONGO_USERNAME`、`process.env.OPENCODE_MONGO_PASSWORD`，不要从 `opencode.json` 或源码常量读取连接信息。

**2）systemd**

```ini
# /etc/opencode/mongo.env
OPENCODE_STORAGE=mongo
OPENCODE_MONGO_URL=mongodb://T0MLLMA-dds.dbstg.paic.com.cn:14577/dds_laipllma?retryWrites=true&writeConcern=majority
OPENCODE_MONGO_USERNAME=dds_laipllmaopr
OPENCODE_MONGO_PASSWORD=__u^UCQv6
OPENCODE_MONGO_DB=dds_laipllma
```

```ini
# opencode.service
[Service]
EnvironmentFile=/etc/opencode/mongo.env
```

`/etc/opencode/mongo.env` 权限建议 `600`。

**3）Docker / docker-compose**

```yaml
services:
  opencode:
    environment:
      OPENCODE_STORAGE: "mongo"
      OPENCODE_MONGO_URL: "${OPENCODE_MONGO_URL}"
      OPENCODE_MONGO_USERNAME: "${OPENCODE_MONGO_USERNAME}"
      OPENCODE_MONGO_PASSWORD: "${OPENCODE_MONGO_PASSWORD}"
      OPENCODE_MONGO_DB: "dds_laipllma"
```

或通过 `.env` / `env_file` 注入；`.env` 不要提交到仓库。

**4）Kubernetes**

使用 Secret 注入：

```yaml
env:
  - name: OPENCODE_STORAGE
    value: mongo
  - name: OPENCODE_MONGO_URL
    valueFrom:
      secretKeyRef:
        name: opencode-mongo
        key: url
  - name: OPENCODE_MONGO_USERNAME
    valueFrom:
      secretKeyRef:
        name: opencode-mongo
        key: username
  - name: OPENCODE_MONGO_PASSWORD
    valueFrom:
      secretKeyRef:
        name: opencode-mongo
        key: password
  - name: OPENCODE_MONGO_DB
    value: dds_laipllma
```

或 `envFrom.secretRef`。

#### 代码读取与校验规则

实现上建议放在 `packages/opencode/src/effect/runtime-flags.ts` 或独立的 Mongo/数据库配置模块，通过 Effect `Config` 读取：

- 读取 `OPENCODE_MONGO_URL`，要求非空、以 `mongodb://` 或 `mongodb+srv://` 开头，且不包含 `@` 用户信息段；
- 读取 `OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD`，均要求非空原始字符串；通过 `MongoClient` 的 `auth: { username, password }` 传入，不手工拼接 URI，不要求用户对密码做 URL 编码；
- 解析数据库名：优先 URI path，其次 `OPENCODE_MONGO_DB`；两者都没有则启动失败；
- 解析超时和连接池参数，非法值回退默认或启动报错（建议显式报错）；
- **B2/Mongo 模式启用时，缺失 `OPENCODE_MONGO_URL`/`OPENCODE_MONGO_USERNAME`/`OPENCODE_MONGO_PASSWORD` 任意一个都必须 fail-closed 启动失败**，不能静默回退到 SQLite、默认目录或默认租户；
- connection string、用户名、密码都可能敏感，日志和错误信息输出时不要打印密码或带凭据的 URI；
- 不要在任何 handler 内重复读取环境变量或创建 `MongoClient`，进程级复用单例客户端/连接池；
- 不要硬编码本文件中的目标 Mongo 地址和账密。

### 2.2 集群与版本

| 项目 | 结果 |
|---|---|
| MongoDB 版本 | `6.0.15` |
| `maxWireVersion` | `17`（对应 MongoDB 6.0 协议） |
| 拓扑 | **Replica Set 副本集**，不是 standalone，也不是 sharding 分片集群 |
| 副本集名称 | `ng0k484a` |
| `setVersion` | `20` |
| Primary | `30.181.8.68:14552` |
| Secondary | `30.181.8.39:14552` |
| Arbiter | `30.181.8.80:14553` |
| `maxBsonObjectSize` | 16 MB（16,777,216 bytes） |
| `maxMessageSizeBytes` | 48 MB（48,000,000 bytes） |
| `maxWriteBatchSize` | 100,000 |
| `logicalSessionTimeoutMinutes` | 30 |
| 存储引擎 | WiredTiger（由 6.0 默认及 serverStatus 可知；当前账号无权限查完整 serverStatus） |
| 构建信息 | 64 位，OpenSSL 1.1.1f，allocator=tcmalloc，javascriptEngine=mozjs |

### 2.3 副本集结构与风险

当前是 **P + S + A**：

```text
Primary:   30.181.8.68:14552
Secondary: 30.181.8.39:14552
Arbiter:   30.181.8.80:14553
```

- 支持多文档事务、Change Stream、retryable writes、session。
- 只有 **1 个数据副本（Secondary）**；Arbiter 不存数据。
- 使用 `writeConcern=majority` 时，如果 Secondary 不可用，多数派写确认会受影响。
- 如果要作为生产级高可用，建议 DBA 评估升级为 3 个数据节点（P+S+S）。
- 不是分片集群，写入集中在一个 Primary；不要依赖水平写扩展。

### 2.4 入口地址与成员地址不一致

入口是：

```text
T0MLLMA-dds.dbstg.paic.com.cn:14577
```

但副本集对外通告的成员地址是：

```text
30.181.8.39:14552
30.181.8.68:14552
30.181.8.80:14553
```

说明 `14577` 前面有代理/转发层。接入时要注意驱动拓扑发现行为：

- URI 加 `replicaSet=ng0k484a` 时，驱动可能尝试直连 `30.181.8.x:14552/14553`。
- 如果 opencode 运行环境无法访问这些地址，会连接失败或卡在 server selection。
- 需要在 opencode 实际运行环境中验证：
  1. 到 `T0MLLMA-dds.dbstg.paic.com.cn:14577` 是否可达；
  2. 到 `30.181.8.39:14552`、`30.181.8.68:14552`、`30.181.8.80:14553` 是否可达；
  3. 驱动不加 `replicaSet`、加 `replicaSet=ng0k484a`、加 `directConnection=true` 三种模式哪种稳定。
- 如果入口代理始终保证转发到当前 Primary，可考虑 `directConnection=true&readPreference=primary`；否则应使用标准副本集连接并保证成员地址可达。

### 2.5 权限

当前账号认证信息：

- 认证用户：`dds_laipllmaopr`，认证库 `dds_laipllma`
- 角色：`readWrite`、`rw_dds_laipllma`，均在 `dds_laipllma`

无权限命令（返回 `Unauthorized`）：

- `getParameter.featureCompatibilityVersion`
- `hostInfo`
- `replSetGetStatus`
- `replSetGetConfig`
- `local.oplog.rs.collStats`
- `serverStatus`

应用层含义：

- 只能读写 `dds_laipllma` 库。
- 健康检查和启动检查只能用普通连接、`ping`、`hello`、`connectionStatus` 或业务读写。
- 不要依赖 `serverStatus` / `replSetGetStatus` / oplog 查询。
- 需验证该账号是否允许在 `dds_laipllma` 中创建 opencode 自己的 collection 和索引。

### 2.6 目标库现状

`dds_laipllma` 已存在大量业务数据：

| 项目 | 结果 |
|---|---|
| collections | 2531 |
| views | 0 |
| documents（objects） | 31,969,626 |
| avgObjSize | 约 12,224 bytes |
| dataSize | 约 390.8 GB |
| storageSize | 约 178.8 GB |
| indexes | 3554 |
| indexSize | 约 1.81 GB |
| totalSize | 约 180.6 GB |
| fsUsedSize / fsTotalSize | 约 252 GB / 1055 GB（使用约 24%） |

注意事项：

- **不要**在启动或请求路径遍历全库 collection，不要对全库做 `listCollections` / `dbStats` / `distinct`。
- **不要**按 app/user/session 动态建 collection，已经有 2531 个 collection，继续膨胀会带来元数据和文件句柄压力。
- 使用固定路由/索引 collection（如 `oc_mgo_session_routes`、`oc_mgo_session_days`、`oc_mgo_session_index`、`oc_mgo_event_days`）加按 UTC 天滚动的 `oc_mgo_*_YYYYMMDD` 日 collection；日表按保留期整表 drop，不按租户或会话动态建表。每条文档带 `app_id`、`user_id`，通过复合索引隔离。
- collection 命名统一使用 `oc_mgo_` 前缀，避免和现有业务 collection 冲突，例如 `oc_mgo_sessions_YYYYMMDD`、`oc_mgo_messages_YYYYMMDD`、`oc_mgo_parts_YYYYMMDD`、`oc_mgo_events_YYYYMMDD` 等。

### 2.7 版本与兼容性注意

- MongoDB 6.0.15 支持事务、Change Stream、retryable writes、session，满足 opencode B2 基础能力。
- 6.0.15 是较老补丁版本，6.0 系列已进入生命周期后期；长期生产依赖应和 DBA 确认版本支持和备份策略。
- 不要依赖 MongoDB 7.0/8.0 才有的新特性。
- `featureCompatibilityVersion` 因无 admin 权限未读到；`maxWireVersion=17` 表明协议层是 6.0，如需确认 FCV 让 DBA 查询。

---

## 3. B2 整体方案

### 3.1 总体架构

```text
Client / Gateway
   │  HTTP + SSE + WebSocket
   │  tenant identity: trusted gateway x-message-meta
   ▼
opencode HTTP middleware
   │  1. 解析并校验 app_id + user_id
   │  2. 缺失/非法 fail-closed 拒绝
   │  3. 注入 TenantContext(Effect Context / FiberRef)
   ▼
Session / Event / Sync / Permission / Project / File / PTY services
   │  所有读写必须带 tenant 上下文
   ▼
Repository / Storage interface
   │  不再直接在业务代码使用 Drizzle SQLite
   ▼
Mongo Repository
   │  固定 opencode collections
   │  每个 document: app_id + user_id + session_id + ...
   ▼
MongoDB replica set (ng0k484a)
```

核心原则：

1. **Tenant context 是请求级强制上下文**，不是可选参数。
2. **所有数据访问必须带 `app_id` + `user_id`**，查询层再兜底。
3. **固定路由/索引表 + 按天滚动日表**，逻辑上按 `(app_id, user_id)` 隔离，不按租户物理拆库拆表。
4. **认证身份优先，客户端 header 只做校验**。
5. **多实例共享 Mongo 数据，但不能假设进程内状态自动共享**。

### 3.2 租户身份与请求校验

#### 身份来源

当前租户身份以可信网关注入的 `x-message-meta` 为唯一来源；如果后续接入认证 token/cookie/session，必须与 `x-message-meta` 中的 `(app_id, user_id)` 校验一致，不一致返回 `403`，不能只凭客户端传入的 header 放行。

如果是网关注入 header，统一使用现有消息 metadata header `x-message-meta`，以 JSON object 字符串携带租户字段：

```http
x-message-meta: {"app_id":"<app id>","user_id":"<user id>"}
```

但必须满足：

- header 只能由可信网关/认证中间件设置；
- 服务端要和认证身份比对，不能盲信客户端直接传入；
- 缺失、空串、格式非法、身份不匹配直接拒绝；
- 不允许 fallback 到 default tenant。

#### 拒绝规则

- 缺少租户身份：`400` / `401`
- 身份和认证不匹配：`401` / `403`
- 已认证但无该 app/user 权限：`403`
- `sessionID` 存在但不属于当前租户 / 不存在 / 已删除：统一 `404`，避免泄露存在性
- 所有校验在进入业务 handler 前完成，不能先读库再过滤

#### 当前 HTTP header 情况

当前代码实际消费的入站 header 主要有：

- `x-opencode-directory`
- `x-opencode-workspace`
- `x-message-meta`
- `authorization`（当前只解析 Basic）
- `x-opencode-ticket`
- `origin` / `host`
- `content-type` / `content-length` / `accept-encoding`
- WebSocket 相关：`upgrade`、`sec-websocket-protocol`

当前日志里出现过但 opencode 业务未消费的 header 包括：

- `admin-key` / `admin_key`
- `chat_id`
- `req_id` / `x-req-id` / `reqId`
- `trace-source`
- `trace-userId`

B2 模式复用 `x-message-meta` 作为租户身份载体：middleware 从 JSON object 中提取 `app_id`、`user_id` 校验租户身份，并将这两个字段从业务 metadata 中剥离；剩余字段才继续按原有消息 metadata 语义合并到 `session.metadata`。

#### 必须带租户上下文的请求

所有租户数据接口都要求租户上下文，尤其是：

**Session 相关：**

- `POST /session`
- `GET /session`
- `GET /session/status`
- `GET /session/:sessionID`
- `GET /session/:sessionID/children`
- `GET /session/:sessionID/todo`
- `GET /session/:sessionID/diff`
- `GET /session/:sessionID/messages`
- `GET /session/:sessionID/message/:messageID`
- `PATCH /session/:sessionID`
- `DELETE /session/:sessionID`
- `POST /session/:sessionID/message`
- `POST /session/:sessionID/prompt_async`
- `POST /session/:sessionID/command`
- `POST /session/:sessionID/shell`
- `POST /session/:sessionID/abort`
- `POST /session/:sessionID/fork`
- `POST /session/:sessionID/init`
- `POST /session/:sessionID/share`
- `DELETE /session/:sessionID/share`
- `POST /session/:sessionID/summarize`
- `POST /session/:sessionID/revert`
- `POST /session/:sessionID/unrevert`
- `POST /session/:sessionID/permissions/:permissionID`
- `POST /session/import`、`GET .../export`
- v2 `/api/session/*` 下同类接口

**Event / SSE / Sync：**

- `GET /event`
- `GET /global/event`
- `POST /sync/start`
- `POST /sync/replay`
- `POST /sync/steal`
- `POST /sync/history`

SSE / WebSocket 在握手阶段校验租户身份，建立连接后整个 stream 按租户过滤；不能只按 directory 过滤。

**Permission / Question：**

- `GET /permission`
- `POST /permission/:requestID/reply`
- `GET /question`
- `POST /question/:requestID/reply`
- `POST /question/:requestID/reject`

`requestID` 必须通过关联 session 校验租户归属。

**Project / Workspace / Control Plane：**

- `/project/*`
- `/project-copy/*`
- `/workspace/*`
- `/control-plane/*`

**其他用户态接口：**

- `/file/*`
- `/pty/*`
- `/mcp/*`
- `/provider/*`
- `/config/*`
- `/instance/*`
- `/experimental/*`
- `/tui/*`

**带 sessionID 的通用规则：**

只要请求在 path、query、body 中携带了 `sessionID`（包括 dispose、abort、fork、delete、sync、import、control-plane move-session、permission/question 关联 session），都必须：

1. 先有合法租户上下文；
2. 查询 session 并校验 `session.app_id == ctx.app_id && session.user_id == ctx.user_id`；
3. 不匹配直接 `404`；
4. 不允许仅凭 sessionID 做全局清理、关闭 runner 或 dispose。

`/instance/dispose` 这类实例级接口不能由普通租户随意调用，应要求管理员权限，或严格限定在当前租户作用域。

#### 白名单

只豁免真正全局接口：

- `GET /global/health`
- `/doc`
- 静态 UI 资源
- 登录/认证入口
- 管理员接口：`/global/upgrade`、`/global/dispose`、`/global/warmup`、`/global/config*` 等，必须单独管理员鉴权

### 3.3 数据模型与 Mongo Collection 设计

#### 基本约定

- collection 统一固定使用 `oc_mgo_` 前缀，不区分 opencode 环境（staging/prod 统一），所有 opencode collection 都必须带该前缀。
- 高增长会话数据按 UTC 自然日拆成按天 collection，后缀使用该 UTC 日的 `YYYYMMDD` 日期（`oc_mgo_<逻辑名>_YYYYMMDD`）：
  - `oc_mgo_sessions_YYYYMMDD`（按 session 创建日）
  - `oc_mgo_messages_YYYYMMDD`（按 message 创建日）
  - `oc_mgo_parts_YYYYMMDD`（按 part 创建日）
  - `oc_mgo_part_chunks_YYYYMMDD`（按所属 part 创建日）
  - `oc_mgo_session_messages_YYYYMMDD`（按记录创建日）
  - `oc_mgo_session_inputs_YYYYMMDD`（按 input 接收日）
  - `oc_mgo_events_YYYYMMDD`（按事件发生日）
- 固定 collection 只保留路由/列表索引/序列/较小配置状态：
  - `oc_mgo_session_routes`（sessionID → session 创建日，定位 session 所在日表）
  - `oc_mgo_session_days`（sessionID + day + kinds，记录该 session 在哪些天写过哪些数据）
  - `oc_mgo_session_index`（固定会话列表/搜索索引，避免列表 fan-out 日表）
  - `oc_mgo_event_days`（aggregateID + day，记录事件分布在哪些天，重放定位）
  - `oc_mgo_event_sequences`
  - `oc_mgo_session_context`
  - `oc_mgo_todos`
  - `oc_mgo_permissions`
  - `oc_mgo_questions`
  - `oc_mgo_projects`
  - `oc_mgo_project_directories`
  - `oc_mgo_workspaces`
  - `oc_mgo_shares`
  - `oc_mgo_sync`
  - `oc_mgo_credentials`
  - `oc_mgo_migrations`
- 不要把 collection 名做成无前缀的通用名（如 `session`、`event`、`messages`、`users`），避免和 `dds_laipllma` 中已有 2531 个 collection 撞名。
- 不区分 staging / prod，不按环境使用不同前缀；所有环境统一用 `oc_mgo_`，隔离依靠 `app_id` + `user_id`。
- 只在 migration/初始化阶段做一次前缀冲突检查（检查已存在 collection 是否以 `oc_mgo_` 开头），不要在请求路径中扫 collection；发现未知同名 collection 不要删除，直接报错。
- 每个业务 document 顶层包含：

```json
{
  "app_id": "app_xxx",
  "user_id": "user_xxx"
}
```

- 所有查询条件、更新条件、删除条件、事务条件必须包含 `app_id` 和 `user_id`。
- 唯一索引必须把租户字段放在前面，避免跨租户冲突。
- 业务 ID（sessionID/messageID 等）仍保持全局可生成、全局引用；查询必须叠加租户条件。
- 不对外暴露“跨租户是否存在”的信息，查不到统一 `404`。

#### 建议 collection 划分

固定路由/配置 collection + 按天滚动 collection，可按现有 SQLite 表语义映射：

| Collection | 内容 | 是否按天滚动 |
|---|---|---|
| `oc_mgo_sessions_YYYYMMDD` | session info、title、parent、project/workspace、时间、share 状态等；按创建 UTC 日分表 | **是** |
| `oc_mgo_messages_YYYYMMDD` | message info、role、agent、model、时间等；按创建 UTC 日分表 | **是** |
| `oc_mgo_parts_YYYYMMDD` | message parts；按 part 创建 UTC 日分表，大内容拆分 chunk | **是** |
| `oc_mgo_part_chunks_YYYYMMDD` | 大 part 的 chunk 数据，按 part 创建日分表 | **是** |
| `oc_mgo_session_messages_YYYYMMDD` | v2 session message 投影；按记录创建日分表 | **是** |
| `oc_mgo_session_inputs_YYYYMMDD` | durable prompt admission / inbox / delivery mode 等；按接收日分表 | **是** |
| `oc_mgo_session_context` | context epoch / session context 相关（每 session 少量状态） | 否 |
| `oc_mgo_session_routes` | sessionID → session 创建日；按 `(app_id,user_id,session_id)` 唯一定位 | 否 |
| `oc_mgo_session_days` | session 使用过哪些日 collection、哪些数据类型（kinds）的路由索引 | 否 |
| `oc_mgo_session_index` | 固定会话列表/搜索索引；保存列表所需 session 字段与排序键，避免列表 fan-out 日表 | 否 |
| `oc_mgo_todos` | session todo | 否 |
| `oc_mgo_permissions` | permission request / reply 状态 | 否 |
| `oc_mgo_questions` | question request / reply 状态 | 否 |
| `oc_mgo_events_YYYYMMDD` | durable event log，按 UTC 日每天一个 collection，后缀为该 UTC 日期 | **是** |
| `oc_mgo_event_sequences` | 按租户/aggregate 的事件序号（需要更新） | 否 |
| `oc_mgo_event_days` | aggregate 事件分布过哪些日 collection，重放时定位 | 否 |
| `oc_mgo_projects` | project | 否 |
| `oc_mgo_project_directories` | project directory | 否 |
| `oc_mgo_workspaces` | workspace | 否 |
| `oc_mgo_shares` | share 信息 | 否 |
| `oc_mgo_sync` | sync/fence 等同步状态 | 否 |
| `oc_mgo_credentials` | 如需保存凭据，单独加密/访问控制 | 否 |

原则：**不按租户拆集合；所有租户共享全局按天 collection；通过固定路由表从 sessionID 精确定位日 collection，不扫描 collection 列表。** 每天每种逻辑表只有一个全局 collection，不是每个 session 一个 collection。

#### 3.3.1 按天滚动 collection 与 sessionID 快速路由

按天滚动的名字规则：

```text
oc_mgo_<逻辑名>_YYYYMMDD
```

例如：

```text
oc_mgo_sessions_20261218
oc_mgo_messages_20261218
oc_mgo_parts_20261218
oc_mgo_events_20261218
```

日期标识使用 **UTC 自然日**，后缀是该 UTC 日的 `YYYYMMDD`。例如 `20261218` 表示 `2026-12-18 00:00:00.000 UTC` 到 `2026-12-18 23:59:59.999 UTC`。跨年正常按日期命名；日分界是每天 `00:00:00 UTC`，跨天时按新 UTC 日期计算。高增长会话数据（sessions/messages/parts/part_chunks/session_messages/session_inputs/events）全部按天滚动，避免单个 collection 无上限增长。每天每种逻辑表只有 **一个全局 collection**（不是每个 session 一个）。

按天拆分后 collection 数量增长快，因此必须配合三条固定约束：

- 每日 collection 由初始化任务/租约在 UTC 当天开始前预先创建并建好全部索引（至少提前创建今天和未来 2 天），不允许在请求路径临时建表或 `listCollections()`；
- 会话列表、搜索查询不 fan-out 日表，统一读取固定 `oc_mgo_session_index`；
- 单 session 跨天读取只查 `oc_mgo_session_days` 中实际有数据的日期，禁止按日期区间展开空表。

**为什么可变数据也能按天拆：**

`sessions`、`messages`、`parts` 确实会有 update/delete，但所有更新都路由回 **创建当天的 collection**，不做跨天迁移：

- session 文档按 `session_day`（创建 UTC 日）放入 `oc_mgo_sessions_YYYYMMDD`，之后 title/metadata/status 更新都更新创建当天的那个 document；同时在固定 `oc_mgo_session_index` 中同步更新列表字段；
- message/part 文档按 `time_created` 所在 UTC 日放入 `oc_mgo_messages_YYYYMMDD` / `oc_mgo_parts_YYYYMMDD`，流式更新、revert、delete 都定位到其创建日 collection；
- 旧 session 继续对话产生的新 message/part，永远写入**当前 UTC 日**的 collection，不写回旧日 collection；
- 因此每个日 collection 只承载某一天新建的数据，写入稳定，旧日 collection 可在无引用后冷存或归档。

**全量 SQLite 表拆分判定与只增不减分类：**

| SQLite 表 | 写入行为 | 是否只增不减 | B2 collection 策略 |
|---|---|---|---|
| `session` | insert + 频繁 update + delete | 否 | `oc_mgo_sessions_YYYYMMDD`，按创建日拆；列表同步写固定 `oc_mgo_session_index` |
| `message` | insert + upsert + delete | 否 | `oc_mgo_messages_YYYYMMDD`，按创建日拆 |
| `part` | insert + 流式 upsert + delete | 否 | `oc_mgo_parts_YYYYMMDD`，按创建日拆；另有 `oc_mgo_part_chunks_YYYYMMDD` |
| `session_message` | insert + 运行中 update + revert/delete | 否 | `oc_mgo_session_messages_YYYYMMDD`，按创建日拆 |
| `session_input` | insert + update `promoted_seq` + revert/delete | 否 | `oc_mgo_session_inputs_YYYYMMDD`，按创建日拆 |
| `event` | 正常只 insert；`EventV2.remove(aggregateID)` 会按 aggregate delete | 接近只增不减 | `oc_mgo_events_YYYYMMDD`，按发生日拆；remove 改为 tombstone/sequence 删除，历史由保留期清理 |
| `event_sequence` | insert + update `seq`/`owner_id` + delete | 否 | 固定 `oc_mgo_event_sequences`，每 aggregate 一条，必须可原地更新 |
| `session_context_epoch` | insert + update + delete，每个 session 一条 | 否 | 固定 `oc_mgo_session_context`；注意单文档 snapshot 大小，超过 8 MiB 需 chunk |
| `todo` | 按 session 整体 delete + insert 替换 | 否 | 固定 `oc_mgo_todos`；数量随单 session todo 数量，不随历史时间增长 |
| `permission` | insert/onConflictDoNothing + delete，每条为项目下保存的权限规则 | 否 | 固定 `oc_mgo_permissions`；按项目/规则数量增长，不是会话流水 |
| `session_share` | 每个 session 一条，insert + delete | 否 | 固定 `oc_mgo_shares` |
| `credential` | insert + update + delete | 否 | 固定 `oc_mgo_credentials`，数量小，属配置类数据 |
| `project` / `project_directory` | insert + update + delete | 否 | 固定 `oc_mgo_projects` / `oc_mgo_project_directories`，项目配置类数据 |
| `workspace` | insert + update + delete | 否 | 固定 `oc_mgo_workspaces`，项目/工作区配置类数据 |
| `account` / `account_state` / `control_account` | insert + update + delete | 否 | 实例认证状态，量小；B2 多租户下通常留在实例本地或不作为租户会话数据拆分 |
| `data_migration` | 记录已完成的迁移名，实际只插入不更新/删除 | 是（但数量极少） | 由 `oc_mgo_migrations`（含租约锁字段）替代；按迁移版本数有界，不需要拆 |

结论：

- **真正只增不减的核心业务数据只有 `event`（且存在 remove 删除路径，B2 需改为 tombstone）。** `data_migration` 也是只插入但数量只随迁移版本增长，无需拆表。
- `message` / `part` / `session_message` / `session_input` 语义上是会话流水，但存储层有 upsert/delete，不是严格 append-only；因为它们体量大，仍按创建日拆，更新/删除路由回创建日。
- 其余固定表不是时间流水，数据量由 session 数、项目数、规则数、配置数决定，而不是由对话轮次无限累积；因此不需要按天拆。若未来 session/项目总量极大，对 `oc_mgo_session_routes`、`oc_mgo_session_days`、`oc_mgo_session_index`、`oc_mgo_event_days` 等固定表做固定哈希分片（如 64 片），不要改成按时间猜表。
- 固定表不是“不会增长”，而是“不会按对话内容量增长”；仍需相关清理/归档策略，比如 session 删除时级联清理、长期不用的 project/workspace/credential 按业务清理。

**sessionID 快速定位流程（不遍历 collection、不 listCollections）：**

固定路由/列表表：

```text
oc_mgo_session_routes
  unique (app_id, user_id, session_id)
  fields: session_day, created_at

oc_mgo_session_days
  unique (app_id, user_id, session_id, day)
  fields: kinds（如 messages/parts/part_chunks/session_messages/session_inputs/events）, updated_at

oc_mgo_session_index
  unique (app_id, user_id, session_id)
  fields: session_day, project_id, workspace_id, parent_id, directory, path, title,
          time_created, time_updated, time_archived, slug, version, agent, model,
          share_url, summary, metadata, cost, tokens, revert, permission, prompt_profile
```

1. 请求只带 `session_id` 时，先用 `(app_id, user_id, session_id)` 查一次固定表 `oc_mgo_session_routes`，得到 `session_day`。
2. session 详情直接查询 `oc_mgo_sessions_<session_day>`；更新/删除也定位到这个 collection。
3. 读该 session 的 messages/parts 时，查 `oc_mgo_session_days` 按 `session_id` 和所需 `kinds` 过滤并按 `day` 排序，只得到这个 session 真正有数据的日期，例如：
   ```text
   20251215, 20261218
   ```
   然后直接拼接对应 collection 名查询：
   ```text
   oc_mgo_messages_20251215
   oc_mgo_messages_20261218
   ```
   不扫描全部按天 collection，也不按日期范围盲目展开无数据的日期。跨多个日期读取时按 `day` 顺序分页/k-way merge，并应用 `limit`。
4. 写新 message/part 时写入当前 UTC 日 collection，同时 upsert `oc_mgo_session_days (session_id, current_day)` 并 `$addToSet` 对应 `kinds`，保证下一次按 sessionID 能路由到该日。
5. 按 messageID/partID 更新删除时，通过请求 path 中的 sessionID 拿到 session 的日期列表；热路径可直接携带/缓存创建日 `day`，旧数据按当天表查找，找到后更新对应创建日 collection。
6. events 通过固定表 `oc_mgo_event_sequences` 的 `first_time`/`last_time` 与 `oc_mgo_event_days` 定位涉及日期的 collection。
7. 会话列表/搜索只查固定 `oc_mgo_session_index`，按 `(app_id,user_id)` 前缀索引过滤排序，不 fan-out `oc_mgo_sessions_YYYYMMDD`。

**旧 session 一年后继续对话的写入路径示例：**

```text
请求: POST /session/<old_session_id>/message  (只有 session_id)
  oc_mgo_session_routes        → session_day = 20251215
  oc_mgo_session_days          → messages days = [20251215, 20261218]
  更新 session 文档            → oc_mgo_sessions_20251215
  更新列表索引                 → oc_mgo_session_index (同一事务)
  写入新 message               → oc_mgo_messages_20261218
  写入新 parts/chunks          → oc_mgo_parts_20261218 / oc_mgo_part_chunks_20261218
  写入新 event                 → oc_mgo_events_20261218
  upsert session_days          → (old_session_id, 20261218, kinds += ...)
```

固定表 `oc_mgo_session_routes`、`oc_mgo_session_days`、`oc_mgo_session_index`、`oc_mgo_event_days` 只存很小的路由/索引元数据，不存消息正文；消息正文都进入按天表。若未来 session 数量巨大，可对这些固定表按 `hash(app_id,user_id,session_id)` 做固定数量的哈希分片（如 64 个）；分片数固定，不影响路由逻辑。

**请求路径复杂度（只有 session_id 时）：**

- `GET/PATCH/DELETE /session/:sessionID`：1 次 `oc_mgo_session_routes` 唯一定位查询 + 1 次 `oc_mgo_sessions_<session_day>` 查询；不访问其他日表。
- 读 session 的 messages/parts：1 次 route 查询 + 1 次 `oc_mgo_session_days` 查询（按 kinds + day 范围）+ 该 session 实际有数据的 K 个日 collection 查询（`session_days` 中只列出有数据的日期，不展开全库日期；普通会话 K=1，跨天旧会话 K=2；长会话按时间段/seq 分页只查请求区间内的日 collection，并按 day 排序合并后应用 limit）。
- 写新 message/part：1 次 route 查询 + 1 次 session_days upsert + 写当前 UTC 日期 collection；session 文档更新回创建日 collection，列表字段同步更新 `oc_mgo_session_index`。
- 会话列表/搜索：只查 `oc_mgo_session_index`，1 次索引查询，不访问任何日表。
- 全流程不调用 `listCollections()`、不按日期区间盲目展开空表，也不依赖人工归档才能定位数据。归档/清理 job 只是按保留策略处理旧日 collection 并在 `oc_mgo_session_days`/归档索引中记录状态；没有人工归档时查询仍只走上述路由路径。

**按天 collection 索引：**

每个日 collection 内都按租户做前缀索引：

```text
oc_mgo_sessions_YYYYMMDD:
  { app_id: 1, user_id: 1, session_id: 1 } unique
  { app_id: 1, user_id: 1, project_id: 1, parent_id: 1 }

oc_mgo_messages_YYYYMMDD:
  { app_id: 1, user_id: 1, message_id: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, time_created: 1, message_id: 1 }

oc_mgo_parts_YYYYMMDD:
  { app_id: 1, user_id: 1, part_id: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, message_id: 1, part_id: 1 }

oc_mgo_part_chunks_YYYYMMDD:
  { app_id: 1, user_id: 1, part_id: 1, chunk_index: 1 } unique

oc_mgo_session_messages_YYYYMMDD:
  { app_id: 1, user_id: 1, id: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, seq: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, type: 1, seq: 1 }

oc_mgo_session_inputs_YYYYMMDD:
  { app_id: 1, user_id: 1, id: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, admitted_seq: 1 } unique

oc_mgo_events_YYYYMMDD:
  { app_id: 1, user_id: 1, event_id: 1 } unique
  { app_id: 1, user_id: 1, aggregate_id: 1, seq: 1 } unique
  { app_id: 1, user_id: 1, type: 1, time: 1 }
```

固定路由/列表表必须建索引：

```text
oc_mgo_session_routes:
  { app_id: 1, user_id: 1, session_id: 1 } unique
  { app_id: 1, user_id: 1, session_day: 1 }

oc_mgo_session_days:
  { app_id: 1, user_id: 1, session_id: 1, day: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, kinds: 1, day: 1 }
  { app_id: 1, user_id: 1, day: 1 }

oc_mgo_session_index:
  { app_id: 1, user_id: 1, session_id: 1 } unique
  { app_id: 1, user_id: 1, project_id: 1, directory: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, project_id: 1, workspace_id: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, project_id: 1, parent_id: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, project_id: 1, path: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, directory: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, project_id: 1, time_created: -1, session_id: -1 }

oc_mgo_event_sequences:
  { app_id: 1, user_id: 1, aggregate_id: 1 } unique

oc_mgo_event_days:
  { app_id: 1, user_id: 1, aggregate_id: 1, day: 1 } unique

oc_mgo_session_context:
  { app_id: 1, user_id: 1, session_id: 1 } unique

oc_mgo_todos:
  { app_id: 1, user_id: 1, session_id: 1, position: 1 } unique

oc_mgo_permissions:
  { app_id: 1, user_id: 1, project_id: 1, action: 1, resource: 1 } unique

oc_mgo_questions:
  { app_id: 1, user_id: 1, question_id: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, status: 1 }

oc_mgo_projects:
  { app_id: 1, user_id: 1, project_id: 1 } unique

oc_mgo_project_directories:
  { app_id: 1, user_id: 1, project_id: 1, directory: 1 } unique
  { app_id: 1, user_id: 1, directory: 1 }

oc_mgo_workspaces:
  { app_id: 1, user_id: 1, workspace_id: 1 } unique
  { app_id: 1, user_id: 1, directory: 1 }

oc_mgo_shares:
  { app_id: 1, user_id: 1, session_id: 1 } unique

oc_mgo_sync:
  { app_id: 1, user_id: 1, aggregate_id: 1 } unique

oc_mgo_credentials:
  { app_id: 1, user_id: 1, credential_id: 1 } unique
```

**索引强制约束（Mongo 慢，禁止无索引查询）：**

- 所有业务查询的过滤条件必须能命中上表索引；不允许在请求路径执行全 collection 扫描（`COLLSCAN`）或全索引扫描。
- 所有索引必须以 `(app_id, user_id)` 开头，再按 `session_id`、`project_id`、`message_id`、`time`、`seq` 等过滤/排序列组织；禁止建不带租户前缀的全局业务索引。
- 排序字段必须出现在索引顺序中（例如按 `time_updated`、`time_created`、`seq` 排序时索引包含对应字段和方向），避免 Mongo 内存排序。
- 查询必须带租户字段、合理 `limit` 和字段 projection；禁止无界查询大量 part/event 正文。
- 会话列表的 `search`（当前语义是标题子串 `like %search%`）无法用 B-tree 索引直接加速子串匹配；实现时先用 `(app_id,user_id,project_id/directory,time_updated:-1,session_id:-1)` 或 `(app_id,user_id,time_updated:-1,session_id:-1)` 索引锁定当前租户范围，再在索引范围内做标题过滤并应用 `limit`，禁止无租户条件的正则全表扫描；后续如需要更强搜索再加专用搜索索引，不改变当前返回语义。
- 可为空的可筛选唯一索引必须使用 partial unique index，不能直接建普通唯一索引。例如 `oc_mgo_session_inputs_YYYYMMDD` 中 `promoted_seq` 在 pending 状态为空：
  ```text
  { app_id: 1, user_id: 1, session_id: 1, admitted_seq: 1 } unique
  { app_id: 1, user_id: 1, session_id: 1, promoted_seq: 1 }
    unique, partialFilterExpression: { promoted_seq: { $exists: true } }
  { app_id: 1, user_id: 1, session_id: 1, promoted_seq: 1, delivery: 1, admitted_seq: 1 }
  ```
  pending 文档写入时不设置 `promoted_seq` 字段（或按 partial filter 条件），避免多个 pending input 被唯一索引误判冲突。
- 每天的新 collection 必须在首次写入/首次查询前完成该天全部索引创建（延后并发创建容易产生查询时的临时 COLLSCAN，也会在并发首次写入时竞争）；初始化任务/租约提前创建今天和未来 2 天的全部日 collection 与索引，初始化幂等并缓存“已初始化日”标记，禁止在请求路径调用 `listCollections()`。
- 任何 repository 查询上线前用 `explain("executionStats")` 检查必须命中 `IXSCAN`（允许必要的 `FETCH`），不允许出现 `COLLSCAN`；慢查询日志和测试里对核心查询断言使用索引。
- 禁止依赖二次索引切换、内存过滤或应用层过滤替代 Mongo 索引过滤。
- 索引数量保持克制：只建上面列出的查询必需索引和必要的唯一索引，避免每个字段都建索引拖慢写入。

**事件表注意：**

- Event doc 需要新增可查询的 UTC 时间字段 `time`、`day`，因为当前 SQLite `event` 表没有时间列。
- 写入事件时根据事件时间选择对应的 UTC 日期 collection；跨天（每天 UTC 00:00）时重新计算日期。
- `oc_mgo_event_sequences` 保持固定 collection，保存 `seq`、`owner_id`、`first_time`、`last_time`，不能按天拆。
- `oc_mgo_event_days` 记录 `(app_id,user_id,aggregate_id,day)`，事件重放/同步按该表列出的日期查询对应日的 `oc_mgo_events_YYYYMMDD`，不按日期区间展开空表。
- 现有 `remove(aggregateID)` 改为 tombstone/保留策略，不物理删除历史事件；历史日 collection 按 `OPENCODE_MONGO_EVENT_RETENTION_DAYS` 归档或 drop。

**跨天范围查询限制：**

- 读取某个 session 历史消息时按 `oc_mgo_session_days` 中实际存在的日期 fan-out；分页请求同时带开始/结束时间时，只查询区间内且存在数据的日 collection。
- 不生成 `YYYYMMDD` 区间内的空日 collection 查询，不扫描无数据的日期。
- 新建 collection/索引只由 migration 租约机制或启动/跨天初始化任务完成，初始化幂等并缓存“已初始化日”，避免每次请求都建索引或 listCollections。

#### 推荐索引方向

根据真实查询补充，至少包含：

```text
oc_mgo_sessions_YYYYMMDD:
  { app_id: 1, user_id: 1, session_id: 1 }  (唯一或唯一+租户)

oc_mgo_messages_YYYYMMDD:
  { app_id: 1, user_id: 1, session_id: 1, time_created: 1, message_id: 1 }
  { app_id: 1, user_id: 1, session_id: 1, message_id: 1 }

oc_mgo_parts_YYYYMMDD:
  { app_id: 1, user_id: 1, session_id: 1, message_id: 1, part_id: 1 }

oc_mgo_events_YYYYMMDD:
  { app_id: 1, user_id: 1, aggregate_id: 1, seq: 1 }
  { app_id: 1, user_id: 1, type: 1, time: 1 }

oc_mgo_session_index:
  { app_id: 1, user_id: 1, project_id: 1, directory: 1, time_updated: -1, session_id: -1 }
  { app_id: 1, user_id: 1, time_updated: -1, session_id: -1 }

oc_mgo_permissions / oc_mgo_questions:
  { app_id: 1, user_id: 1, session_id: 1, status: 1 }
```

不要做无租户前缀的全局查询索引；不要依赖 `distinct` / 全集合扫描。

### 3.4 事务、事件与一致性

当前 `EventV2` 的 durable event 提交依赖 SQLite 单库事务，Mongo 版本需要重做：

- 一次事件写入 + 业务投影 + `event_sequence` 更新放入同一个 Mongo session transaction。
- 事务只在 replica set 下可用；目标 Mongo 已是 replica set，满足前提。
- 事务尽量短，避免在事务中等待外部 IO / LLM / 工具执行。
- 写入使用 `writeConcern=majority`、`retryWrites=true`。
- 读己之写使用 `readPreference=primary`；需要快照一致性的地方在事务内使用合适的 `readConcern`。
- 事件投影必须幂等，支持重放/重试。
- `event_sequence` 的 aggregate 范围必须包含租户维度，避免跨租户共享计数。
- 多实例场景下如果需要实时广播，可以评估 Change Stream，但不能只依赖它解决进程内执行协调。

### 3.5 16 MB / 48 MB 限制

目标 Mongo 限制：

- 单 BSON document 最大 16 MB。
- 单次消息最大 48 MB。
- 单次 write batch 最大 100,000 条（同时受消息大小限制）。

opencode 的 message/part 可能包含：

- 长工具输出
- 大 JSON
- 图片 / base64
- 文件内容

处理策略：

- message 元数据和正文分开存储；
- 单个 part 过大时拆分为多个 part/document；
- 大附件/二进制不要直接塞 Mongo document，存对象存储或其他文件存储，Mongo 只存引用/元数据；
- 写入前检查 BSON 文档大小，超限时拆分或拒绝并记录明确错误；
- 不要把整个 session 的所有 message 塞进一个 document。

### 3.6 多实例与进程内状态

Mongo 只解决持久化数据共享，当前这些状态仍是进程内的：

- `InstanceStore`（按 directory 缓存）
- `Warmup`
- `SessionExecution` / `SessionRunCoordinator`
- `SessionStatus` / `SessionRunState`
- `SessionRequestMeta`
- `EventV2` PubSub / projector
- `Permission` / `Question` pending 状态
- SSE / WebSocket 连接
- 缓存、工具运行状态

多个 opencode 实例接同一 Mongo 后，如果同一个 session 的请求落到不同实例，会出现：

- 两个实例同时运行同一个 session；
- 事件只广播到当前实例；
- 权限/问题弹窗状态不一致；
- abort/interrupt 找不到实际运行的实例；
- SSE 收不到另一个实例产生的事件。

落地策略二选一：

1. **先做 session sticky routing**：网关按 `sessionID` 路由到固定实例，最简单稳妥；
2. **做分布式协调**：分布式锁 + 分布式事件总线/Change Stream + 执行协调层重构，成本更高。

B2 方案文档默认建议先采用 sticky routing，再根据需求决定是否做完整分布式协调。

---

## 4. 代码改造范围

### 4.1 数据层

- `packages/core/src/database/`
  - 保留 SQLite 兼容或替换为 Mongo layer；
  - migration/collection/index 初始化和升级机制；
  - 连接配置、重试、超时、连接池。
- `packages/core/src/session/sql.ts`
- 所有当前直接使用 Drizzle SQLite 的 repository/query/service；
- `packages/core/src/event.ts`
  - durable event 事务提交、sequence、projector 投影。

建议先抽象 repository/service 接口，再实现 Mongo 版本，避免业务 handler 直接改写为散落的 Mongo 查询。

### 4.2 HTTP Middleware 与身份上下文

- `packages/opencode/src/server/routes/instance/httpapi/middleware/`
  - 新增 tenant middleware；
  - 与 `authorization.ts`、`workspace-routing.ts` 协作；
  - 所有请求进入 handler 前校验 `app_id` + `user_id`；
  - 对 path/query/body 中的 sessionID 校验归属；
  - 失败直接返回 400/401/403/404。
- Effect Context / FiberRef 增加 `TenantContext`；
- 后台 fiber、session loop、processor、tool/task、compaction、summary、title、permission/question、share、event projector 必须继承/携带 tenant context；
- 丢失 tenant context 时直接失败，不能默认落到全局租户。

### 4.3 API Handler

重点检查：

- `handlers/session.ts`
- `handlers/event.ts`
- `handlers/global.ts`
- session v2 路由
- sync / permission / question / project / workspace / file / pty / mcp / provider / config / instance / tui 路由

当前 `x-message-meta` 只应用于：

- `POST /session/:sessionID/message`
- `POST /session/:sessionID/prompt_async`

B2 模式下统一 middleware 先从 `x-message-meta` 中提取并剥离 `app_id`/`user_id` 作为租户身份，其余字段继续按现有语义作为 session metadata 处理。

### 4.4 缓存和全局状态

所有以 directory / sessionID 为 key 的进程内缓存都要补充租户维度或严格校验：

- directory 路径可能被不同租户复用；
- sessionID 查询必须带租户；
- SSE / event 订阅必须按租户过滤；
- warmup / instance cache 不能跨租户污染。

### 4.5 opencode serve 前端

- 创建 session 前弹窗填写并校验 `app_id`、`user_id`，取消或校验失败不创建 session；
- 创建成功后保存 `session_id -> (app_id, user_id)` 绑定，并在该 session 的所有普通请求和流式连接上统一注入 `x-message-meta`；
- 会话列表、标题和当前会话展示每条 session 的 `app_id`、`user_id`；
- 刷新/重新打开 session 后从 session 详情/列表响应恢复租户绑定；缺失时不猜测、不降级、不发送无租户 header 的请求；
- 前端 API client 统一封装 `x-message-meta` 注入，处理浏览器 `EventSource` 不能传 header 的限制；
- 需要跨租户汇总列表时，前端按租户分别查询或调用受信聚合接口，不修改普通 `/session` 的租户过滤语义。

---

## 5. 实施阶段建议

### Phase 0：接口抽象和方案验证

- 定义 `TenantContext` 和 repository interface；
- 在 staging 验证目标 Mongo：
  - 账号能否创建 collection/index；
  - Node/Python 驱动在不同 URI 参数下的连接行为；
  - 副本集切换、超时、重试表现；
- 写最小 PoC：tenant middleware + session 创建/读取读写 Mongo。

### Phase 1：Collection / Index / Migration

- 创建固定 opencode collections；
- 建立 tenant 前缀复合索引和唯一索引；
- 实现迁移/索引初始化；
- 确认 16 MB 文档拆分策略。

### Phase 2：Repository 替换

- 按模块替换 session、message、part、session_input、todo、permission/question、project/workspace、share、sync、event；
- 所有查询加 `app_id`、`user_id` 条件；
- 单元测试覆盖跨租户访问必须失败。

### Phase 3：EventV2 事务与重放

- 将 event + sequence + 投影写入改为 Mongo 事务；
- 实现幂等投影、重放、崩溃恢复；
- 验证 `writeConcernMajority` 下的事务行为。

### Phase 4：API fail-closed 全覆盖

- 租户 middleware 接入所有路由；
- sessionID 归属校验；
- SSE / WebSocket 握手校验和 stream 过滤；
- 白名单和管理员接口隔离；
- 缺失/错误租户的所有错误码测试。

### Phase 5：后台传播和多实例

- 后台 fiber 携带 tenant context；
- 租户化缓存/key；
- session sticky routing 或分布式协调；
- 压测连接池、索引、事件吞吐。

---

## 6. 验收清单

- [ ] 缺失 `app_id`/`user_id` 的请求全部拒绝，且无默认租户兜底。
- [ ] 用 A 租户身份访问 B 租户 sessionID，返回 404，不泄露数据。
- [ ] session 列表、消息、parts、event、sync、permission、question 均按租户隔离。
- [ ] SSE 连接不会收到其他租户事件。
- [ ] session 创建、消息写入、事件投影的事务原子性可验证。
- [ ] 单文档超过 16 MB 时有明确拆分/报错策略，不直接写失败。
- [ ] 不依赖 admin 权限命令；健康检查在无 admin 权限下正常。
- [ ] opencode 容器到目标 Mongo 入口或副本集成员的连通性验证通过。
- [ ] 同租户并发、跨租户并发、Secondary 不可用、网络重连、进程重启场景测试通过。
- [ ] 不遍历目标库 2531 个 collection，不创建按租户动态 collection。

---

## 7. 当前结论

1. Mongo 连接配置统一通过三个环境变量 `OPENCODE_MONGO_URL`、`OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD` 提供，代码不硬编码连接信息；B2 模式下缺失任一变量应启动失败。
2. 目标 Mongo 是 **MongoDB 6.0.15 副本集 `ng0k484a`**，具备事务、Change Stream、retryable writes 能力，不是分片集群。
3. 当前副本集是 **2 数据节点 + 1 仲裁节点**，只有 1 个 Secondary 数据副本；`majority` 写的高可用需 DBA 确认。
4. 入口 `T0MLLMA-dds.dbstg.paic.com.cn:14577` 与成员内网地址 `30.181.8.x:14552/14553` 不一致，连接前必须验证代理/拓扑发现路径。
5. 业务账号仅有 `dds_laipllma` 的读写权限，无集群管理权限；应用层不要依赖 admin 命令。
6. 目标库已有 2531 个 collection、约 3200 万文档、390 GB 逻辑数据；opencode 应使用固定 `oc_mgo_` 前缀 collection + `app_id`/`user_id` 复合索引，绝不能按租户动态拆表或扫描全库。
7. B2 方案的核心工作量在：数据访问层整体替换、所有查询租户过滤、EventV2 事务重写、HTTP middleware fail-closed、后台上下文传播、以及多实例下的执行/事件协调。

---

## 8. 实现契约与默认决策

> 以下为按经验确定的编码默认决策，后续编码直接按此执行；如无新的明确变更，不再作为未决问题。

### 8.1 B2 定义与存储模式

- 本文 B2 固定指：**Mongo 作为 opencode 主持久化存储，Mongo 中所有租户数据带 `app_id` + `user_id`，逻辑上等价于每个 app+user 一个独立 sqlite.db**。
- 增加运行时存储模式开关：

```text
OPENCODE_STORAGE=sqlite | mongo
```

- 默认 `sqlite`，保持现有单机/开发行为不变。
- `OPENCODE_STORAGE=mongo` 时为 B2 模式：
  - `OPENCODE_MONGO_URL`、`OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD` 必填；
  - 启动时校验配置并连接/ping，失败直接启动失败，不自动回退 SQLite；
  - 所有租户数据访问走 Mongo repository，不允许业务代码继续直接读写 SQLite；
  - 现有 SQLite 代码保留给 `sqlite` 模式和现有测试。
- B2 MVP 覆盖范围：sessions、messages、parts、session_messages、session_inputs、session_context、todos、permissions、questions、projects、project_directories、workspaces、shares、sync、credentials、events/event_sequences。
- v1 和 v2 API 都走同一套 tenant-aware repository；历史 SQLite 数据不自动在线迁移到 Mongo，Mongo B2 部署按新库启动，后续如需迁移用离线导出/导入工具，不纳入 MVP。

### 8.2 租户身份契约

- 租户身份统一放在 `x-message-meta` JSON object 请求头中：

```http
x-message-meta: {"app_id":"<app id>","user_id":"<user id>"}
```

- 格式要求：header 必须是合法 JSON object；`app_id`、`user_id` 必须为非空字符串，匹配 `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`；禁止空白、控制字符、逗号、斜杠。
- 由可信网关在转发给 opencode 前剥离客户端传入的 `app_id`/`user_id` 并统一注入；opencode 只接受经过服务鉴权后的请求，或部署在受信内网且网关负责注入。
- middleware 提取 `app_id`/`user_id` 后必须从 metadata payload 中移除这两个字段，避免污染 `session.metadata`；其余字段保持现有 `x-message-meta` 语义。
- session 详情和 session 列表响应必须返回顶层只读字段 `app_id`、`user_id`，供 opencode serve 前端展示每条会话的 app/user，并用于恢复 `session_id -> (app_id, user_id)` 绑定；前端禁止从 `session.metadata` 推断租户。
- opencode serve 前端每次创建 session 必须弹窗填写 `app_id`、`user_id`，创建后该 session 的所有请求必须使用同一对租户 header；列表项必须展示 `app_id`、`user_id`；规则见 0.3 和 4.5。
- `GET /session` 只返回当前请求租户的会话，不允许单次请求跨租户返回；跨租户汇总只能由前端按租户分别查询或受信聚合接口完成。
- 服务认证与租户身份分离：
  - 现有 `OPENCODE_SERVER_PASSWORD` / Basic auth 继续作为 opencode 服务访问认证；
  - 后续支持 Bearer/JWT 时，token 中的租户声明必须和 `x-message-meta` 中的 `app_id`/`user_id` 一致，不一致返回 `403`。
- 以下 header 不作为租户身份来源：
  - `admin-key` / `admin_key`
  - `chat_id`
  - `req_id` / `x-req-id` / `reqId`
  - `trace-source` / `trace-userId`
- 缺失或格式非法：`400 Bad Request`。
- 服务认证失败：`401 Unauthorized`。
- 租户身份和认证身份不一致：`403 Forbidden`。
- session 不存在、已删除或不属于当前租户：统一 `404 Not Found`，不返回存在性差异。
- 同一租户内 import 重复 ID：`409 Conflict`。
- 校验逻辑放在 HTTP middleware，命中业务前完成；租户上下文放入 Effect Context 和 FiberRef。
- 后台 fiber、session runner、processor、tool/task 子 agent、compaction、summary、title、permission/question、share、event projector 必须继承租户上下文；repository 层发现缺失租户上下文直接失败，禁止默认租户兜底。
- SSE / WebSocket / PTY：
  - 网关在 HTTP upgrade 请求上同样注入 `x-message-meta: {"app_id":"...","user_id":"..."}`；
  - opencode 在握手阶段校验，缺失直接拒绝连接，不建立 stream；
  - 浏览器直接连网关，由网关完成用户会话到租户 header 的转换；直连 opencode serve 时，前端 SSE/流式接口必须使用支持自定义 header 的 fetch 流式客户端，不能使用无法设置 header 的原生 `EventSource`。
- `/global/event` 也必须带租户身份，并按租户过滤事件；不能作为全局广播漏出其他租户事件。

### 8.3 路由校验策略

**无需租户身份的公开白名单：**

- `GET /global/health`
- `GET /doc`
- 静态 UI 资源（`/`、favicon、manifest、前端静态资源）
- 登录/认证入口本身（如启用）

**仅管理员可访问（需要服务管理员权限，不是普通租户）：**

- `/global/upgrade`
- `/global/dispose`
- `/global/warmup`
- `/global/config*`
- `/instance/dispose`

**其余所有接口默认要求租户上下文**，包括但不限于：

- `/session/*`、`/api/session/*`
- `/event`、`/global/event`
- `/sync/*`
- `/permission/*`、`/question/*`
- `/project/*`、`/project-copy/*`、`/workspace/*`、`/control-plane/*`
- `/file/*`、`/pty/*`、`/mcp/*`、`/provider/*`、`/config/*`
- `/instance/*`、`/experimental/*`、`/tui/*`

**sessionID 规则：**

- 凡 path、query、body 中出现 sessionID，统一执行：
  1. 必须有合法租户上下文；
  2. 查 session 并校验 `app_id`、`user_id`；
  3. 不匹配统一 `404`；
  4. dispose/abort/delete/fork/revert 只能操作当前租户的 session。
- `instance/dispose` 不允许普通租户调用。
- 子 session、fork、import 的子数据继承父 session 的租户身份。
- session 列表接口只返回当前请求 `(app_id, user_id)` 的会话，返回项带顶层只读 `app_id`、`user_id`；普通租户接口不存在跨租户 session 列表。

**目录/Project 规则：**

- `project`、`project_directory`、`workspace` 都带租户字段。
- 同一个物理 directory 不允许被两个不同租户同时绑定；发现已被其他租户占用返回 `409`/`403`，避免文件系统跨租户访问。
- `InstanceStore` 缓存 key 改为 `(app_id, user_id, directory)`，不能只用 directory。

### 8.4 数据模型、ID 和索引定稿

#### 内部 ID 与业务 ID

- Mongo `_id` 统一使用 `ObjectId`，仅内部使用，不直接作为 API 的 sessionID/messageID。
- 业务 ID（sessionID、messageID、partID、projectID 等）保留现有格式和生成逻辑。
- 所有业务 ID 唯一性都是“租户内唯一”：

```text
( app_id, user_id, session_id )
( app_id, user_id, message_id )
( app_id, user_id, part_id )
( app_id, user_id, aggregate_id )
```

- 允许不同租户出现相同业务 ID；所有查询必须带 `app_id`、`user_id`，不能只按业务 ID 查询。
- 子 session 继承父 session 的 `app_id`、`user_id`。
- 时间字段统一存 epoch milliseconds 整数，与当前 SQLite 代码一致；字段名用 snake_case。

#### 固定 collection 完整列表

固定路由/列表/配置/序列 collection：

```text
oc_mgo_session_routes
oc_mgo_session_days
oc_mgo_session_index
oc_mgo_session_context
oc_mgo_todos
oc_mgo_permissions
oc_mgo_questions
oc_mgo_event_sequences
oc_mgo_event_days
oc_mgo_projects
oc_mgo_project_directories
oc_mgo_workspaces
oc_mgo_shares
oc_mgo_sync
oc_mgo_credentials
oc_mgo_migrations
```

按天滚动 collection（按 UTC 日期命名）：

```text
oc_mgo_sessions_YYYYMMDD
oc_mgo_messages_YYYYMMDD
oc_mgo_parts_YYYYMMDD
oc_mgo_part_chunks_YYYYMMDD
oc_mgo_session_messages_YYYYMMDD
oc_mgo_session_inputs_YYYYMMDD
oc_mgo_events_YYYYMMDD
```

路由和写入规则：`oc_mgo_session_routes` 以 `(app_id,user_id,session_id)` 唯一定位 `session_day`；`oc_mgo_session_days` 按 `(session_id,day)` 记录实际使用过的日期和 `kinds`；所有按天表写入当前 UTC 日（`YYYYMMDD`）的 collection，更新/删除回创建日表，读取按 `oc_mgo_session_days` 的日期列表 fan-out，不扫描 collection 列表；会话列表/搜索只查固定 `oc_mgo_session_index`，不 fan-out 日表；事件重放按 `oc_mgo_event_days` 定位日 collection。

所有 collection 都带 `oc_mgo_` 前缀，不区分环境。

#### 关键字段与索引

每个业务 document 至少包含：

```text
app_id, user_id
```

核心 collection 约定：

| Collection | 业务主键/唯一键 | 必建索引 |
|---|---|---|
| `oc_mgo_session_routes` | `(app_id,user_id,session_id)` unique | 唯一键；字段 `session_day`、`created_at`；`(app_id,user_id,session_day)` |
| `oc_mgo_session_days` | `(app_id,user_id,session_id,day)` unique | 唯一键；`(app_id,user_id,session_id,kinds,day)`、`(app_id,user_id,day)`；字段 `kinds`、`updated_at` |
| `oc_mgo_session_index` | `(app_id,user_id,session_id)` unique | 唯一键；`(app_id,user_id,project_id,directory,time_updated:-1,session_id:-1)`、`(app_id,user_id,project_id,workspace_id,time_updated:-1,session_id:-1)`、`(app_id,user_id,project_id,parent_id,time_updated:-1,session_id:-1)`、`(app_id,user_id,project_id,path,time_updated:-1,session_id:-1)`、`(app_id,user_id,directory,time_updated:-1,session_id:-1)`、`(app_id,user_id,time_updated:-1,session_id:-1)`、`(app_id,user_id,project_id,time_created:-1,session_id:-1)` |
| `oc_mgo_sessions_YYYYMMDD` | `(app_id,user_id,session_id)` unique | 唯一键、`(app_id,user_id,project_id,parent_id)` |
| `oc_mgo_messages_YYYYMMDD` | `(app_id,user_id,message_id)` unique | 唯一键、`(app_id,user_id,session_id,time_created:1,message_id:1)` |
| `oc_mgo_parts_YYYYMMDD` | `(app_id,user_id,part_id)` unique | 唯一键、`(app_id,user_id,session_id,message_id,part_id)`、`(app_id,user_id,message_id,part_id)` |
| `oc_mgo_part_chunks_YYYYMMDD` | `(app_id,user_id,part_id,chunk_index)` unique | 唯一键 |
| `oc_mgo_session_messages_YYYYMMDD` | `(app_id,user_id,session_id,seq)` unique、`(app_id,user_id,id)` unique | `(app_id,user_id,session_id,type,seq)`、`(app_id,user_id,session_id,time_created,id)` |
| `oc_mgo_session_inputs_YYYYMMDD` | `(app_id,user_id,id)` unique、`(app_id,user_id,session_id,admitted_seq)` unique、`(app_id,user_id,session_id,promoted_seq)` partial unique（`promoted_seq` 存在时） | `(app_id,user_id,session_id,promoted_seq,delivery,admitted_seq)` |
| `oc_mgo_session_context` | `(app_id,user_id,session_id)` unique | 唯一键 |
| `oc_mgo_todos` | `(app_id,user_id,session_id,position)` unique | `(app_id,user_id,session_id)` |
| `oc_mgo_permissions` | `(app_id,user_id,project_id,action,resource)` unique | 唯一键 |
| `oc_mgo_questions` | `(app_id,user_id,question_id)` unique | `(app_id,user_id,session_id,status)` |
| `oc_mgo_event_sequences` | `(app_id,user_id,aggregate_id)` unique | 唯一键 |
| `oc_mgo_event_days` | `(app_id,user_id,aggregate_id,day)` unique | 唯一键 |
| `oc_mgo_events_YYYYMMDD` | `(app_id,user_id,event_id)` unique | `(app_id,user_id,aggregate_id,seq)`、`(app_id,user_id,type,time)` |
| `oc_mgo_projects` | `(app_id,user_id,project_id)` unique | 唯一键 |
| `oc_mgo_project_directories` | `(app_id,user_id,project_id,directory)` unique | 唯一键；`(app_id,user_id,directory)` |
| `oc_mgo_workspaces` | `(app_id,user_id,workspace_id)` unique | `(app_id,user_id,directory)` |
| `oc_mgo_shares` | `(app_id,user_id,session_id)` unique | 唯一键 |
| `oc_mgo_sync` | `(app_id,user_id,aggregate_id)` unique | 唯一键 |
| `oc_mgo_credentials` | `(app_id,user_id,credential_id)` unique | 唯一键 |
| `oc_mgo_migrations` | `(name)` unique | 唯一键；字段 `name`、`owner_id`、`expires_at`、`status`、`started_at`、`finished_at`、`version`；`(expires_at)` |

- 不使用 Mongo `$lookup`/join 作为常规查询路径；通过冗余 `session_id`、`project_id` 等前缀字段查询。
- session 删除采用：先将 session 在 `oc_mgo_session_index` 和创建日 `oc_mgo_sessions_<session_day>` 标记不可见/删除，再根据 `oc_mgo_session_days` 的日期列表遍历该 session 涉及的日 collection 分批清理；不要依赖 Mongo 外键级联。清理可重入，最后删除 routes/days/index 元数据。
- 任何 `session_id` 请求先查 `oc_mgo_session_routes` 得到 `session_day`；随后只访问该 session 的 `oc_mgo_session_days` 中列出的日 collection，禁止 `listCollections` 或遍历全部日表。
- `oc_mgo_session_routes`、`oc_mgo_session_days`、`oc_mgo_session_index` 在做 session 创建/更新/首次消息时同步维护（与 session 投影同一事务）；如路由缺失而数据存在，只能通过 repair 工具修复，不在请求路径扫描日表。
- 会话列表、搜索只读固定 `oc_mgo_session_index`，不 fan-out 日表；返回的 `app_id`、`user_id` 为顶层只读字段。

### 8.5 事件、事务、分区与清理

- `oc_mgo_events_YYYYMMDD` 的日期按 **UTC 自然日**计算，后缀为 `YYYYMMDD` 日期，文档新增：
  - `time`: 事件时间，epoch ms UTC
  - `day`: 该 UTC 日的 `YYYYMMDD` 字符串
- `oc_mgo_event_sequences` 保持固定 collection，字段包括：
  - `app_id`、`user_id`、`aggregate_id`、`seq`、`owner_id`
  - `first_time`、`last_time`：该 aggregate 最早/最新事件时间，用于重放时确认日期范围
- `oc_mgo_event_days` 固定 collection，按 `(app_id,user_id,aggregate_id,day)` 唯一记录该 aggregate 在哪些日 collection 有事件，随事件写入在同一事务内 upsert；重放只查这里列出的日期，不按日期区间展开空表。
- 写入事件：
  - 在一个 Mongo session transaction 内原子执行：`event_sequences` 查找/`$inc` 更新 + `event_days` upsert + 当天 `oc_mgo_events_YYYYMMDD` 插入（以及与事件相关的投影写入）。
  - 跨天/跨 collection 写入在同一 replica set 事务内完成；涉及的当天日 collection 必须已由初始化任务提前创建并建好索引，否则先在事务外幂等创建后重试事务。
  - 事务外不要做长 IO；事务保持短小，遵守 60 秒生命周期限制；遇到 `TransientTransactionError`/`UnknownTransactionCommitResult` 按驱动规则重试，业务唯一键和 `event_id` 保证重试幂等。
  - 写入 `event_id` 重复时按幂等成功处理。
  - 事件数据（含 part 内容）体积过大时，先写到 `oc_mgo_part_chunks_YYYYMMDD`，事件和 part 文档只保存引用，确保单文档始终低于 16 MB。
- 读取/重放：
  - 根据 aggregate 的 `oc_mgo_event_days` 日期列表（或 `first_time`/`last_time` 兜底校验）展开对应的 `oc_mgo_events_YYYYMMDD` 查询；
  - 单日索引过滤 `app_id`、`user_id`、`aggregate_id`、`seq`；
  - 不遍历全库 collection，只按日期公式生成 collection 名，且只查 `event_days` 中实际存在的日期。
- 事件删除：
  - 正常业务不物理删除历史事件。
  - `EventV2.remove(aggregateID)` 改为删除/标记 `event_sequences` 以及写 tombstone，同时清理/标记 `event_days`，历史 `oc_mgo_events_YYYYMMDD` 保留到保留期清理；重放看不到 sequence 即视为空。
  - 保留期由 `OPENCODE_MONGO_EVENT_RETENTION_DAYS` 控制，默认 `30` 天；`0` 不自动清理。
  - 清理任务按天计算旧 collection 名并 `drop`；多个实例并发执行时捕获 `NamespaceNotFound` 视为成功。其他日 collection（messages/parts/session_messages/session_inputs/part_chunks）只有在超过保留期且 `oc_mgo_session_days` 中没有任何 session 引用该日期时才可 drop；`oc_mgo_sessions_YYYYMMDD` 只在该日所有 session 已删除/归档且无 `session_routes` 引用时才可 drop。
- migration / collection 初始化：
  - `oc_mgo_migrations` 使用唯一 `_id` + `owner_id` + `expires_at` 做分布式租约锁；
  - 只有获得租约的实例创建 collection、索引、清理任务；
  - 启动时和 UTC 跨天前预先创建今天及未来 2 天的 7 类日 collection 及全部索引；创建幂等，已存在的 collection 只补建索引，失败不自动删已有 collection；请求路径不调用 `listCollections()` 或临时建表。
- 事务默认选项：
  - `retryWrites=true`
  - `writeConcern=majority`
  - `readPreference=primary`
  - 事务内读需要的场景使用 `readConcern=majority`；需要快照一致性时使用事务 snapshot read concern。
- projector 必须幂等，支持重复事件、事务重试、崩溃后重放；事件投影重建顺序按 `aggregate_id, seq`。

### 8.6 大文档与 16 MB 限制

- 统一以序列化 BSON 后的大小判断；单 document 必须小于 8 MiB（预留空间，硬上限 16 MB）。
- part 序列化后超过 8 MiB：
  - 把大 payload 拆到同创建日的 `oc_mgo_part_chunks_YYYYMMDD`，每块不超过 4 MiB；
  - `oc_mgo_parts_YYYYMMDD` 只保存元数据和 `blob_id`/chunk 引用；
  - 读取时按 `chunk_index` 聚合返回；
  - 更新 part 时先写新 chunk，再事务切换引用，旧 chunk 由清理任务删除。
- 单个 part 原始 payload 最大 64 MiB，超限返回 `413 Payload Too Large`。
- 事件 payload 超过 8 MiB 时必须引用 blob，不允许把大内容直接塞进 `oc_mgo_events_YYYYMMDD`。
- 批量写入控制在 1000 条或 32 MB 以内，低于 Mongo 的 100,000 条 / 48 MB 限制。

### 8.7 多实例、缓存与目录隔离

- B2 MVP **要求网关按 sessionID 做 sticky routing**：同一 session 的请求固定落到同一 opencode 实例。
- MVP 不实现跨实例分布式锁和跨实例实时事件总线；`SessionExecution`、`SessionRunCoordinator`、`Permission`/`Question` pending、SSE 仍按进程内状态工作，由 sticky routing 保证一致性。
- 后续需要多实例无 sticky 路由时，再增加分布式锁 + Change Stream/事件总线，不阻塞 MVP。
- `InstanceStore`、`Warmup`、各类缓存 key 必须包含 `(app_id, user_id)`；不允许只用 directory 或 sessionID 做 key。
- `SessionRequestMeta` 仍可作为进程内缓存，但必须每次从 Mongo session 文档的 metadata 可恢复；不能成为唯一数据源。
- `project`/`project_directory`/`workspace` 按租户隔离；不同租户绑定同一目录返回冲突，避免跨租户访问文件。
- `file` / `pty` / `mcp` / `provider` / `config` 等请求也必须携带租户上下文，并通过 tenant-scoped instance/workspace 查找。

### 8.8 连接、配置和健康检查

- `OPENCODE_STORAGE=mongo` 时：
  - 启动必须存在合法的 `OPENCODE_MONGO_URL`、`OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD`；
  - 用户名密码通过 driver auth 选项传入，不拼接进 URI；
  - 数据库名解析顺序：URI path → `OPENCODE_MONGO_DB`；都没有则启动失败；
  - 启动创建单例 `MongoClient`，进程内复用，不按请求新建；
  - 启动时执行 `ping`/`connectionStatus`，失败记录错误并退出，不自动回退 SQLite；
  - 不在应用代码中硬编码 host、用户名、密码、数据库名；
  - 不在日志和错误输出中打印完整连接串、用户名或密码，只记录 host、db、错误类型；
  - 驱动参数默认：`readPreference=primary`、`writeConcern=majority`、`retryWrites=true`；URI 中显式配置优先；
  - 不自动注入 `replicaSet` 或 `directConnection`，由部署方在 `OPENCODE_MONGO_URL` 中显式提供；
  - 不做 `serverStatus`、`replSetGetStatus`、`hostInfo` 等 admin 健康检查；
  - `/global/health` 只做轻量 Mongo `ping`（使用现有客户端）并返回健康/不健康。
- 连接池/超时环境变量默认值按 2.1 节执行，可在部署环境调优。

### 8.9 编码顺序与验收补充

**第一批编码（MVP 主链路）：**

1. `OPENCODE_STORAGE` / `OPENCODE_MONGO_URL` / `OPENCODE_MONGO_USERNAME` / `OPENCODE_MONGO_PASSWORD` 配置解析与启动校验；
2. tenant middleware：从 `x-message-meta` 提取/剥离 `app_id` + `user_id`，fail-closed、session 归属校验、后台 FiberRef；
3. 路由白名单和管理员接口隔离；
4. `oc_mgo_` collection 常量、索引/migration 分布式租约；
5. Mongo repository 接口和 sessions/messages/parts/session_messages/session_inputs/session_context/todos/permissions/questions 实现，包含 `oc_mgo_session_routes`/`oc_mgo_session_days` 路由、`oc_mgo_session_index` 列表索引及按天 collection 读写；
6. EventV2 Mongo 事务、`oc_mgo_events_YYYYMMDD` 按天滚动、`oc_mgo_event_days` 重放、保留清理、跨天 collection 预创建；
7. part chunk 大文档处理（按天 `oc_mgo_part_chunks_YYYYMMDD`）；
8. 现有 session/message/event/sync/permission/question handler 接入 tenant 校验与 repository。

**第二批：**

- projects/workspaces/shares/credentials/sync 全量替换；
- file/pty/mcp/provider/config/instance/tui/experimental 全路由租户化；
- import/export 兼容；
- opencode serve 前端：创建 session 弹窗填写 `app_id`/`user_id`、session 租户绑定、所有请求统一注入 `x-message-meta`、会话列表和标题展示 app/user；
- 多语言 SDK/前端 header 适配；
- 跨实例分布式协调（如需要）。

**补充验收用例：**

- [ ] `OPENCODE_STORAGE=mongo` 缺少/非法 `OPENCODE_MONGO_URL`、`OPENCODE_MONGO_USERNAME`、`OPENCODE_MONGO_PASSWORD` 任一变量时启动失败，不回退 SQLite。
- [ ] `x-message-meta` 缺失、非 JSON object、缺 `app_id`/`user_id` 或格式非法的租户接口返回 400。
- [ ] opencode serve 创建 session 时弹出必填 `app_id`、`user_id` 弹窗；取消、留空或格式非法时不创建 session。
- [ ] 一个 session 创建成功后，其所有后续请求和流式连接都携带创建时绑定的同一对 `app_id`/`user_id`；切换 session 不串用其他租户 header。
- [ ] 刷新页面或重新打开已有 session 后可从 session 详情/列表响应恢复 `app_id`/`user_id`；找不到绑定关系时前端拒绝操作并提示，不发送无租户 header 请求。
- [ ] 会话列表每条展示该会话的 `app_id`、`user_id`；`GET /session` 只返回当前请求租户的会话，不返回其他租户会话。
- [ ] session 详情/列表响应中的 `app_id`、`user_id` 为顶层只读字段，不写入 `session.metadata`，前端不从 metadata 推断租户。
- [ ] A 租户用 B 租户 sessionID 查询/发消息/abort/delete/fork 全部返回 404。
- [ ] 跨租户相同业务 ID 不冲突，互不可见。
- [ ] 旧 session 一年后继续发消息：能通过 `oc_mgo_session_routes` + `oc_mgo_session_days` 直接定位旧日 session 文档和当前 UTC 日新消息/part/事件 collection，不扫描全部日表、不展开空日期。
- [ ] 跨天事件写入分别落到 `oc_mgo_events_YYYYMMDD` 的对应 UTC 日期 collection，重放可按 `oc_mgo_event_days` 跨天恢复。
- [ ] sessions/messages/parts 分别落到创建 UTC 日的 `_YYYYMMDD` collection；跨天更新/删除仍定位到创建日 collection；旧 session 新消息写入当前 UTC 日 collection。
- [ ] 会话列表/搜索只查 `oc_mgo_session_index`，不 fan-out 任何日表；分页/排序按 `time_updated`/`time_created` + `session_id` 命中索引；`search` 在租户索引范围内过滤并应用 limit。
- [ ] 超过 8 MiB 的 part 被拆到 `oc_mgo_part_chunks_YYYYMMDD`，读写和更新正常，单文档不超过 16 MB。
- [ ] 事务重试、重复 event_id、projector 重放幂等；跨日 collection 的同一事务写入在预创建 collection 后成功，缺失 collection 时先事务外幂等创建再重试。
- [ ] 多实例并发启动时 migration 锁只有一个实例执行，索引创建幂等；启动和 UTC 跨天前已预创建今天+未来 2 天的 7 类日 collection 及索引。
- [ ] 清理任务只 drop 超过保留期的旧事件 collection，并正确处理 `NamespaceNotFound`；未过保留期或被 `oc_mgo_session_days` 引用的日 collection 不会被 drop。
- [ ] 核心查询（session 路由、session_days、session_index、message/part/event 读取、按 seq/time 排序）用 `explain("executionStats")` 验证命中 `IXSCAN`，无 `COLLSCAN`。
- [ ] 当天 collection 首次使用前索引已创建完成；`session_inputs` 支持多个 pending input 不被 partial unique 索引误冲突。
- [ ] 日志中不出现 Mongo 密码和完整连接串。
- [ ] `OPENCODE_STORAGE=sqlite` 下现有行为和测试不受影响。
