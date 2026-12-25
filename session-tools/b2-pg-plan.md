# B2 方案：PostgreSQL 共享主存储多租户接入

> 本文中的 **B2 方案** 指：**PostgreSQL 作为 opencode 的主持久化数据库，所有租户数据共享同一个 PostgreSQL 库，通过 `app_id` + `user_id` 做逻辑隔离**，逻辑上等价于“每个应用、每个用户一个独立 sqlite.db”。
>
> 当前阶段：已完成目标 PG 基础状态调研，方案方向确定为 PostgreSQL；搭建同构开发库前还需补全目标库的 schema / 表 / 扩展 / 权限等元数据。

---

## 0. 外部接入速查（先看这里）

### 0.1 启动前配置 PostgreSQL 连接

连接配置通过环境变量提供，代码不硬编码，也不把用户名密码拼进 URL 字符串。启动 opencode 的进程/容器/服务必须先 export：

```bash
export OPENCODE_STORAGE=postgres
export OPENCODE_PG_URL='postgresql://T0PLAIPLLMA-postgresql.dbstg.paic.com.cn:3019/laipllma?connect_timeout=10&statement_timeout=30000'
export OPENCODE_PG_USERNAME='laipllmaopr'
export OPENCODE_PG_PASSWORD='0I40T_!Yd'
```

- `OPENCODE_STORAGE=postgres` 开启 B2 多租户 PostgreSQL 模式；不设置时默认 `sqlite`。
- `OPENCODE_PG_URL` 在 `postgres` 模式下必填，只包含协议、host/port、数据库名和 query 参数，不含用户名密码。
- `OPENCODE_PG_USERNAME`、`OPENCODE_PG_PASSWORD` 在 `postgres` 模式下必填；原始字符串传给 driver，不要求手工 URL 编码。
- 任一必填变量缺失、格式错误或启动连接/健康检查失败时 opencode 直接启动失败，不回退 SQLite。
- **schema 定稿**：目标平台不支持自定义 schema，所有对象固定使用 `public` schema；为避免与 `public` 中其他对象冲突，所有表统一使用 `oc_` 表前缀（DDL 文件、repository 表名和只读校验使用同一套命名）。目标环境已新建 opencode 专用库。应用不得执行 `CREATE SCHEMA` 或任何 DDL，表和权限必须由 DBA 按交付 DDL 创建并授权。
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
- **信任边界**：生产环境 opencode 端口不得直接暴露给客户端，必须由可信网关完成认证并覆盖 `x-message-meta`；当前阶段 opencode 不与 Basic 密码/`OPENCODE_SERVER_PASSWORD` 做租户映射，只校验 header 格式并信任可信网关注入。若后续接入 token/cookie 并建立认证身份与租户的映射，再由 opencode 校验二者一致，不一致返回 `403`。
- **错误码统一**：`x-message-meta` 缺失、不是合法 JSON、缺少 `app_id`/`user_id` 或格式非法统一 `400`；服务认证失败 `401`；已认证但租户与认证身份不匹配（存在映射时）`403`；不属于当前租户或不存在/已删除的 sessionID、messageID、requestID 统一 `404`，不泄露存在性。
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

- 一个或多个 opencode 实例连接同一个 PostgreSQL 数据库。
- 支持多应用、多用户，所有业务数据带 `app_id`、`user_id`。
- 租户隔离逻辑上对应“每个 app + user 一个 sqlite.db”。
- 请求缺失租户身份时**默认拒绝（fail-closed）**，不落到默认租户。
- opencode 的数据访问层从 SQLite/Drizzle 迁移到 PostgreSQL，同时保留现有 session/message/part/event 语义。

### 1.2 非目标 / 明确不做

- 不把 SQLite 文件作为二进制 blob 存进 PostgreSQL 后多实例共享打开。
- 不按每个 app/user 动态创建独立 database 或 schema。
- 不依赖 PostgreSQL 超级用户权限做集群管理、健康检查。
- 不信任客户端单独传入的 `app_id`/`user_id`，必须和认证身份或签名上下文绑定。
- 不读取或依赖目标库中已有业务表数据；opencode 只使用 `public` schema 下 `oc_` 前缀表。

---

## 2. 目标 PostgreSQL 具体情况

### 2.1 连接配置与环境变量

**强制约束：PostgreSQL 连接配置只能通过环境变量提供，代码中不硬编码目标地址、用户名、密码或完整 URI。**

#### 环境变量定义

| 环境变量 | 必填 | 说明 |
|---|---|---|
| `OPENCODE_STORAGE` | 否 | 存储模式：`sqlite`（默认，保持现有单机模式）或 `postgres`（B2 多租户模式） |
| `OPENCODE_PG_URL` | `postgres` 模式必填 | PostgreSQL 连接 URL，只含协议、host/port、数据库名和 query 参数，不含用户名密码 |
| `OPENCODE_PG_USERNAME` | `postgres` 模式必填 | PostgreSQL 用户名，原始字符串 |
| `OPENCODE_PG_PASSWORD` | `postgres` 模式必填 | PostgreSQL 密码，原始字符串 |
| `OPENCODE_PG_MAX_POOL_SIZE` | 否 | 单进程连接池上限，默认 `20` |
| `OPENCODE_PG_CONNECT_TIMEOUT_MS` | 否 | 连接超时，默认 `10000` |
| `OPENCODE_PG_STATEMENT_TIMEOUT_MS` | 否 | 单条语句超时，默认 `30000` |
| `OPENCODE_PG_EVENT_RETENTION_DAYS` | 否 | durable event 保留天数，默认 `30`；`0` 表示不自动清理 |
| `OPENCODE_PG_RECENT_MONTHS` | 否 | 分区表查询默认时间窗口的月数，必须为 `1..36` 的整数，默认 `6`；非法值启动 fail-closed |

除 `OPENCODE_PG_RECENT_MONTHS` 外，其余环境变量只用于连接 PostgreSQL 及连接池/超时/保留期配置，不承载租户身份或查询时间范围；分区表查询的时间范围由应用根据 `OPENCODE_PG_RECENT_MONTHS` 统一计算后传入 SQL，不新增其他查询范围环境变量。

`OPENCODE_PG_URL` 包含：

- 协议：`postgresql://` 或 `postgres://`
- host:port
- 数据库名，例如 `/laipllma`
- `connect_timeout=10`
- 可附加 `sslmode=...`、`statement_timeout=...`、`lock_timeout=...` 等 libpq 兼容参数

用户名、密码只通过 `OPENCODE_PG_USERNAME`、`OPENCODE_PG_PASSWORD` 环境变量提供，不拼进 `OPENCODE_PG_URL`。

目标 PG 的凭据信息仅作为当前环境配置示例，不应硬编码进源码：

| 项目 | 当前目标环境值 |
|---|---|
| JDBC 入口 | `jdbc:postgresql://T0PLAIPLLMA-postgresql.dbstg.paic.com.cn:3019/laipllma` |
| host:port（代码连接） | `T0PLAIPLLMA-postgresql.dbstg.paic.com.cn:3019` |
| 数据库 | `laipllma` |
| 用户名 | `laipllmaopr` |
| 密码 | `0I40T_!Yd` |
| JDBC 参数 | `connectTimeout=10000&socketTimeout=30000` |
| 服务端实际监听 | `30.181.76.210:6235`（通过入口地址/代理访问） |

当前目标环境对应的环境变量示例：

```bash
export OPENCODE_STORAGE=postgres
export OPENCODE_PG_URL='postgresql://T0PLAIPLLMA-postgresql.dbstg.paic.com.cn:3019/laipllma?connect_timeout=10&statement_timeout=30000'
export OPENCODE_PG_USERNAME='laipllmaopr'
export OPENCODE_PG_PASSWORD='0I40T_!Yd'
export OPENCODE_PG_RECENT_MONTHS='6'
```

#### 配置方法

**1）Shell / 进程启动**

```bash
export OPENCODE_STORAGE=postgres
export OPENCODE_PG_URL='postgresql://host:port/laipllma?connect_timeout=10&statement_timeout=30000'
export OPENCODE_PG_USERNAME='laipllmaopr'
export OPENCODE_PG_PASSWORD='0I40T_!Yd'
export OPENCODE_PG_RECENT_MONTHS='6'
```

opencode 启动时直接读取 `process.env.OPENCODE_PG_URL`、`process.env.OPENCODE_PG_USERNAME`、`process.env.OPENCODE_PG_PASSWORD` 连接数据库，并读取 `process.env.OPENCODE_PG_RECENT_MONTHS` 计算分区查询默认时间窗口；不要从 `opencode.json` 或源码常量读取连接信息。

**2）systemd**

```ini
# /etc/opencode/postgres.env
OPENCODE_STORAGE=postgres
OPENCODE_PG_URL=postgresql://T0PLAIPLLMA-postgresql.dbstg.paic.com.cn:3019/laipllma?connect_timeout=10&statement_timeout=30000
OPENCODE_PG_USERNAME=laipllmaopr
OPENCODE_PG_PASSWORD=0I40T_!Yd
OPENCODE_PG_RECENT_MONTHS=6
```

```ini
# opencode.service
[Service]
EnvironmentFile=/etc/opencode/postgres.env
```

`/etc/opencode/postgres.env` 权限建议 `600`。

**3）Docker / docker-compose**

```yaml
services:
  opencode:
    environment:
      OPENCODE_STORAGE: "postgres"
      OPENCODE_PG_URL: "${OPENCODE_PG_URL}"
      OPENCODE_PG_USERNAME: "${OPENCODE_PG_USERNAME}"
      OPENCODE_PG_PASSWORD: "${OPENCODE_PG_PASSWORD}"
      OPENCODE_PG_RECENT_MONTHS: "6"
```

或通过 `.env` / `env_file` 注入；`.env` 不要提交到仓库。

**4）Kubernetes**

使用 Secret 注入：

```yaml
env:
  - name: OPENCODE_STORAGE
    value: postgres
  - name: OPENCODE_PG_URL
    valueFrom:
      secretKeyRef:
        name: opencode-postgres
        key: url
  - name: OPENCODE_PG_USERNAME
    valueFrom:
      secretKeyRef:
        name: opencode-postgres
        key: username
  - name: OPENCODE_PG_PASSWORD
    valueFrom:
      secretKeyRef:
        name: opencode-postgres
        key: password
  - name: OPENCODE_PG_RECENT_MONTHS
    value: "6"
```

或 `envFrom.secretRef`。

#### 代码读取与校验规则

实现上放在独立的 PostgreSQL 配置模块，通过 Effect `Config` 读取：

- 读取 `OPENCODE_PG_URL`，要求非空、以 `postgres://` 或 `postgresql://` 开头，且不包含 `@` 用户信息段；
- 读取 `OPENCODE_PG_USERNAME`、`OPENCODE_PG_PASSWORD`，均要求非空原始字符串；通过 PostgreSQL driver 的 `user`/`password` 参数传入，不手工拼接 URI，不要求用户对密码做 URL 编码；
- 解析数据库名：必须来自 URL path，缺失则启动失败；
- 解析超时和连接池参数，非法值显式报错；
- 读取 `OPENCODE_PG_RECENT_MONTHS`，要求为 `1..36` 的整数，默认 `6`；非法值启动失败，不得回退为无时间条件查询；该值在启动时解析一次并供所有分区表查询复用；
- **postgres 模式启用时，缺失 `OPENCODE_PG_URL`/`OPENCODE_PG_USERNAME`/`OPENCODE_PG_PASSWORD` 任意一个都必须 fail-closed 启动失败**，不能静默回退到 SQLite、默认目录或默认租户；
- connection string、用户名、密码都可能敏感，日志和错误信息输出时不要打印密码或带凭据的 URI；
- 不要在任何 handler 内重复读取环境变量或创建连接池，进程级复用单例连接池；
- 启动后执行 `SELECT 1` 健康检查，并只读校验当前用户对 `public` schema 的 `USAGE`、已有 opencode 表的读写权限、`oc_data_migration` 中约定的 schema 版本记录、关键表及当前月分区是否存在；不要求、也不校验 `CREATE` 权限；
- 设置 `application_name=opencode`、`statement_timeout`、`lock_timeout`，避免慢查询长期占锁；
- 显式设置连接 `search_path` 为 `public, pg_catalog`，并始终使用 `public."oc_*"` 表名映射，不能依赖目标库默认的 `"$user", public, pgext, dbmgr`；
- postgres 模式下不得初始化或打开本地 SQLite 文件，也不得执行现有 Drizzle SQLite migration；启动只读校验 PostgreSQL schema 版本/对象/权限，不通过即 fail-closed。

### 2.2 目标库基础状态（已确认）

来自 2026-12-18 只读巡检结果：

| 项目 | 结果 |
|---|---|
| 数据库平台 | **rasesql**（PostgreSQL 兼容数据库；`SELECT version()` 回报为 PostgreSQL 16.11，不能直接等同于原生 PostgreSQL 16.11，需按 2.3 补齐兼容性验证） |
| 数据库版本 | `PostgreSQL 16.11 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 7.3.0, 64-bit` |
| `server_version_num` | `160011` |
| 当前数据库 | `laipllma` |
| 当前账号 | `laipllmaopr` |
| 当前默认 schema | `public` |
| `search_path` | `"$user", public, pgext, dbmgr` |
| 服务端监听地址 | `30.181.76.210:6235` |
| 实例角色 | primary（`in_recovery=false`） |
| 启动时间 | `2026-08-17T17:18:54+08:00` |
| uptime | 约 123 天 |
| 时区 | `Asia/Shanghai` |
| 数据库大小 | 约 `12 GB` |
| `max_connections` | `1000` |
| 当前连接数 | `93`（total），活跃 `1`，idle `92`，idle in transaction `0`，锁等待 `0` |
| 备库 / 复制槽 | `0` / `0` |
| 复制配置 | `wal_level=logical`，`max_wal_senders=10`，`max_replication_slots=20`，`archive_mode=off`，`archive_command=(disabled)`，publication/subscription 均为 `0` |
| 编码 / 排序 | `UTF8`，`datcollate=en_US.UTF-8`，`datctype=en_US.UTF-8` |
| 当前 WAL LSN | `473/303B8E50` |
| 当前角色属性 | `laipllmaopr` 可登录；非 superuser、无 createdb/createrole/replication/bypassrls；memberships=2 |
| 当前账号建对象权限 | `db_create=false`，`public_create=false`，`current_schema_create=false`，`public_usage=true` |
| 部分已确认 GUC | `effective_cache_size=524288 (8kB)=4GB`，`checkpoint_timeout=300s`，`autovacuum=on`，`default_transaction_isolation=read committed`，`hot_standby=on`，`idle_in_transaction_session_timeout=7200000ms`，`listen_addresses=0.0.0.0`，`log_min_duration_statement=1000ms` |

观察到的关键点：

- 目标库平台是 **rasesql**（PostgreSQL 兼容），版本输出为 **PostgreSQL 16.11** 主库；当前没有可见备库、复制槽、publication、subscription，`archive_mode=off`；从数据库层面看是**单主实例**，没有正在运行的流复制/逻辑复制/归档。`wal_level=logical` 只说明允许逻辑复制，不代表已有集群。
- `search_path` 中存在 `pgext`、`dbmgr` 两个非默认 schema，像是扩展/管理 schema；opencode 不应写入这两个 schema。
- 现有库约 12 GB，账号为 `laipllmaopr`，不是 `postgres` 超级用户。
- **严格环境约束**：`laipllmaopr` 目前对数据库、`public`、`current_schema` 都没有 `CREATE` 权限，也没有 `createdb/createrole` 权限；目标环境明确禁止 opencode 应用发起任何 DDL，schema、表、索引、约束、分区和权限必须由 DBA 手工执行，应用账号只保留 DML 权限。
- `max_connections=1000`，当前有 93 个连接且 92 个 idle，说明已有连接池常驻；opencode 连接池必须控制上限，不能把单进程池开得过大。
- 服务端时区为 `Asia/Shanghai`；opencode 内部时间继续使用 UTC/epoch ms 逻辑，数据库存储约定见 3.3。
- 目标环境已新建 opencode 专用库；由于平台不支持自定义 schema，opencode 表固定放在 `public` 下并统一加 `oc_` 前缀，避免对象名冲突。
- `lock_timeout=3000ms` 来自巡检脚本自身连接参数（`source=client`），不是服务器默认配置。

### 2.3 待补全的元数据（搭建同构库前必须确认）

当前已确认版本、角色、编码、拓扑、连接规模和部分 GUC；要搭建“一样的 PG”并开始开发，还需要在内网运行 `/data/pg_server_info.py` 或 `/data/pg_inspect.py` 补齐（只读、不翻业务表）：

1. 所有 schema 及 owner、`laipllmaopr` 所属的 2 个角色成员关系、可用可写 schema；确认是否能通过成员角色获得建表权限。
2. 已安装扩展（`pg_extension`）与可用扩展，尤其确认是否已有 `pgcrypto`、`uuid-ossp`、`pg_trgm`、`postgis` 等。
3. 现有表/视图/序列/函数/触发器/类型/枚举/分区结构数量；确认目标 opencode 专用库 `public` 中 `oc_` 前缀对象是否存在名称冲突。
4. 角色、成员关系、`laipllmaopr` 的 schema/表/函数权限、默认权限。
5. 剩余关键 GUC：`shared_buffers`、`work_mem`、`maintenance_work_mem`、`max_wal_size`、`min_wal_size`、`password_encryption`、`ssl`、`statement_timeout`、`checkpoint_completion_target` 等。
6. 认证/网络配置：`pg_hba_file_rules`（是否强制 SSL/认证方式）、rasesql 代理入口（`3019` 到 `6235`）及代理层对连接参数、DDL/DML 和分区语法的支持情况。
7. 是否启用 FDW、事件触发器、RLS、tablespace 及自定义对象。
8. 基础设施侧信息：CPU、内存、磁盘、是否平台托管/高可用、备份策略；这些无法只靠 SQL 完全确认。

### 2.4 目标库使用边界与风险

- **目标库是 rasesql，不是我们自建的原生 PostgreSQL**：`PARTITION BY RANGE` / `PARTITION OF`、外键引用分区表、分区裁剪、`pg_advisory_xact_lock(hashtextextended(...))`、`jsonb`、`ON CONFLICT`、`RETURNING`、CTE 等 DDL/DML 特性必须列入 rasesql 兼容性验收，在目标实例上实际执行确认，不能只凭 `SELECT version()` 判定。此前仅按版本输出当作原生 PostgreSQL 16.11 评估，结论不充分。
- opencode 只使用 `public` schema 下的 `oc_` 前缀表，禁止读写 `pgext`、`dbmgr` 及目标系统已有表。
- 所有 DDL（`CREATE/ALTER/DROP/TRUNCATE/GRANT`、扩展安装、分区创建等）由 DBA 手工执行，opencode 应用只执行 DML（`SELECT/INSERT/UPDATE/DELETE` 及 `SELECT ... FOR UPDATE`）；DBA 变更脚本只修改 opencode 自己的对象，不得影响现有系统对象。
- 不使用超级用户；应用账号只授予 opencode 对象所需最小权限。
- 当前库是 primary 且未见备库/复制槽：备份、恢复和 schema 变更需要运维侧确认，不假定存在自动高可用。
- 连接池总连接数受 `max_connections=1000` 约束，先按单进程 `20` 以内设计，多实例部署需整体核算并预留管理员/监控连接。
- 目标库库名 `laipllma`，平台为 rasesql，服务端实际端口 `6235` 与 rasesql 入口端口 `3019` 不一致，说明入口经过 rasesql 代理/转发；连接配置以入口地址为准，不能把内网真实地址写进代码。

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
PostgreSQL Repository
   │  public schema 下 oc_ 前缀表
   │  每行必带 app_id + user_id
   ▼
PostgreSQL 16.11 (laipllma)
```

核心原则：

1. **Tenant context 是请求级强制上下文**，不是可选参数。
2. **所有数据访问必须带 `app_id` + `user_id`**，查询层再兜底。
3. **所有租户共享同一套 PostgreSQL 表**，按 `(app_id, user_id)` 逻辑隔离，不按租户拆库拆 schema。
4. **认证身份优先，客户端 header 只做校验**。
5. **多实例共享 PostgreSQL 数据，但不能假设进程内状态自动共享**。
6. 充分利用 PostgreSQL 原生能力：事务、行锁、唯一约束、外键、`jsonb`、部分唯一索引、advisory lock。

### 3.2 租户身份与请求校验

#### 身份来源

当前租户身份以可信网关注入的 `x-message-meta` 为唯一来源（`opencode serve` 内置前端弹窗模式只用于受信内部部署/开发环境）。生产环境必须由网关注入并覆盖客户端传入的租户字段，opencode 端口不得直接暴露。当前阶段不做 Basic 密码与租户的映射；如果后续接入认证 token/cookie/session，必须将认证身份与 `x-message-meta` 中的 `(app_id, user_id)` 校验一致，不一致返回 `403`，不能只凭客户端直接传入的 header 放行。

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

- 租户 header 缺失、非法 JSON、缺少 `app_id`/`user_id`、格式非法：统一 `400`
- 服务自身认证失败（如启用 `OPENCODE_SERVER_PASSWORD`/Bearer）：`401`
- 已认证但租户身份与认证身份不匹配（存在租户映射时）：`403`
- 已认证但无该 app/user 权限：`403`
- `sessionID` 存在但不属于当前租户 / 不存在 / 已删除 / 超出查询时间窗口：统一 `404`，避免泄露存在性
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

**当前代码现状（改造前）：**

- `x-message-meta` 目前不是通用 middleware，只在 `packages/opencode/src/server/routes/instance/httpapi/handlers/session.ts` 的 `messageMeta`/`applyMessageMeta` 中被 `POST /session/:sessionID/message`（prompt）和 `POST /session/:sessionID/prompt_async` 读取；解析为 JSON object 后与现有 `session.metadata` 合并（upsert），并通过 `SessionRequestMeta` 设置进程内 sticky 值。
- 该实现目前不要求 `app_id`/`user_id`，也不剥离租户字段；B2 模式下需要把租户解析提升为进入业务 handler 之前的统一 middleware，并在原 `applyMessageMeta` 路径上只保留剥离租户字段后的业务 metadata。
- 当前认证 middleware（`middleware/authorization.ts`）只处理 Basic/`auth_token` query/`OPENCODE_SERVER_PASSWORD`，与租户无映射关系；B2 阶段保持该行为，但租户校验仍必须在每个租户接口上独立生效。
- 实际中间件顺序为：Authorization → WorkspaceRouting → InstanceContext（以及 v2 `/api/*` 的 Location/SessionLocation middleware）。其中 `WorkspaceRoutingMiddleware` 和 `packages/server/src/middleware/session-location.ts` 会按 `sessionID` 查询 `SessionTable`；新增租户 middleware 必须排在这两个按 sessionID 查库的 middleware 之前，且这两处查询也要补充租户条件。

B2 模式复用 `x-message-meta` 作为租户身份载体：middleware 从 JSON object 中提取 `app_id`、`user_id` 校验租户身份，并将这两个字段从业务 metadata 中剥离；剩余字段才继续按原有消息 metadata 语义合并到 `session.metadata`。

#### 必须带租户上下文的请求

所有租户数据接口都要求租户上下文，尤其是（按当前代码实际路由常量核对）：

**Session 相关（v1 `/session`，`groups/session.ts`）：**

- `GET /session`、`POST /session`、`GET /session/status`
- `GET /session/:sessionID`、`PATCH /session/:sessionID`、`DELETE /session/:sessionID`
- `GET /session/:sessionID/children`、`GET /session/:sessionID/todo`、`GET /session/:sessionID/diff`
- `GET /session/:sessionID/message`（消息列表，路径是单数 `message`）、`GET /session/:sessionID/message/:messageID`
- `DELETE /session/:sessionID/message/:messageID`
- `DELETE /session/:sessionID/message/:messageID/part/:partID`、`PATCH /session/:sessionID/message/:messageID/part/:partID`
- `POST /session/:sessionID/message`（prompt）、`POST /session/:sessionID/prompt_async`
- `POST /session/:sessionID/command`、`POST /session/:sessionID/shell`
- `POST /session/:sessionID/abort`、`POST /session/:sessionID/fork`、`POST /session/:sessionID/init`
- `POST /session/:sessionID/share`、`DELETE /session/:sessionID/share`
- `POST /session/:sessionID/summarize`
- `POST /session/:sessionID/revert`、`POST /session/:sessionID/unrevert`
- `POST /session/:sessionID/permissions/:permissionID`
- `GET /session/:sessionID/export`、`POST /session/import`

**Session v2（`packages/protocol/src/groups/session.ts`，由 `packages/server` 的 `ServerApi` 挂载在 `/api/*`）：**

- `/api/session`、`/api/session/:sessionID`、`/api/session/:sessionID/message`、`/api/session/:sessionID/prompt`、`/api/session/:sessionID/model`、`/api/session/:sessionID/agent`、`/api/session/:sessionID/compact`、`/api/session/:sessionID/revert/*`、`/api/session/:sessionID/permission/*`、`/api/session/:sessionID/question/*` 以及同组其余接口
- `/api/health`、`/api/location` 等全局或定位接口是否需要租户按白名单规则单独确认，不能默认放宽

**Event / SSE / Sync：**

- `GET /event`
- `GET /global/event`（仍需租户上下文并按租户过滤，不属于公开白名单）
- `POST /sync/start`、`POST /sync/replay`、`POST /sync/steal`、`POST /sync/history`

SSE / WebSocket 在握手阶段校验租户身份，建立连接后整个 stream 按租户过滤；不能只按 directory 过滤。

**Permission / Question：**

- `GET /permission`、`POST /permission/:requestID/reply`
- `GET /question`、`POST /question/:requestID/reply`、`POST /question/:requestID/reject`

`requestID` 必须通过关联 session 校验租户归属。

**Project / Workspace / Control Plane（实际路径）：**

- `GET /project`、`GET /project/current`、`POST /project/git/init`、`PATCH /project/:projectID`、`GET /project/:projectID/directories`
- `POST /experimental/project/:projectID/copy/generate-name`
- `GET /experimental/workspace/adapter`、`GET/POST /experimental/workspace`、`POST /experimental/workspace/sync-list`、`GET /experimental/workspace/status`、`DELETE /experimental/workspace/:id`、`POST /experimental/workspace/warp`
- `POST /experimental/control-plane/move-session`
- 该组各路由同样需要租户上下文和 session/project 归属校验

**其他用户态接口（实际路径组）：**

- `/file/*`（`/file/find-text`、`/file/find-file`、`/file/list`、`/file/content`、`/file/status`）
- `/pty/*`（`/pty`、`/pty/shells`、`/pty/:ptyID`、`/pty/:ptyID/connect-token`、`/pty/:ptyID/connect`）
- `/mcp/*`、`/provider/*`、`/config`（GET/PATCH）、`/config/providers`
- `/instance/*`（dispose/path/command/agent/skill）
- `/experimental/*`（capabilities/console/console-orgs/console-switch/tool/tool-ids/session/session-background/resource，以及上面的 control-plane/workspace）
- `/tui/*`
- v2 `/api/*` 下除明确白名单外的全部接口

**带 sessionID 的通用规则：**

只要请求在 path、query、body 中携带了 `sessionID`（包括 dispose、abort、fork、delete、sync、import、control-plane move-session、permission/question 关联 session），都必须：

1. 先有合法租户上下文；
2. 查询 session 并校验 `session.app_id == ctx.app_id && session.user_id == ctx.user_id`；
3. 不匹配直接 `404`；
4. 不允许仅凭 sessionID 做全局清理、关闭 runner 或 dispose。

`/instance/dispose` 这类实例级接口由上游可信系统统一控制访问，opencode 不再额外做管理员鉴权；多租户模式下直接放行，但不能由普通租户通过 `sessionID` 越权操作其他租户资源。

#### 白名单

只豁免真正全局接口：

- `GET /global/health`
- `GET /doc`
- 静态 UI 资源（当前代码仅 `GET /site.webmanifest`、`/web-app-manifest-192x192.png`、`/web-app-manifest-512x512.png`，见 `server/shared/public-ui.ts`；其余 UI 静态页面仍需按内置/代理 UI 的实际鉴权策略确认）
- 登录/认证入口
- 管理员接口：`/global/config`（GET/PATCH）、`/global/dispose`、`/global/warmup`、`/global/upgrade`、`/control/*`（`PUT/DELETE /control/auth`、`POST /control/log`）等，由上游可信系统保证调用方身份，opencode 不额外做管理员鉴权；注意 `GET /global/event` 是租户事件流，不属于白名单

### 3.3 数据模型与 PostgreSQL 表设计

#### 基本约定

- opencode 固定使用 `public` schema 下统一 `oc_` 前缀的表名；应用代码不执行建 schema/建表 DDL；所有 opencode 对象不得和现有业务表重名。
- 不区分 staging / prod，不按环境使用不同表前缀；所有环境统一结构，隔离依靠 `app_id` + `user_id`。
- 由 DBA 在变更脚本评审阶段检查对象名冲突；应用运行时只读校验所需表和版本是否存在，发现缺失或冲突直接 fail-closed，不创建、不删除已有对象。
- 所有租户业务表（除全局 `data_migration`）顶层包含：

```sql
app_id text NOT NULL,
user_id text NOT NULL
```

- 所有查询、更新、删除、事务条件必须包含 `app_id` 和 `user_id`。
- 主键/唯一约束和索引把租户字段放在最前面，例如 `(app_id, user_id, id)`，避免跨租户冲突并保证租户过滤命中索引。
- 业务 ID（sessionID/messageID 等）仍保持全局可生成、全局引用；查询必须叠加租户条件。
- 不对外暴露“跨租户是否存在”的信息，查不到统一 `404`。
- 外键必须包含租户字段，避免跨租户关联；涉及分区表时还必须携带被引用行的分区键列，例如引用 `session` 使用 `(app_id, user_id, session_id, session_time_created)` 引用 `session(app_id, user_id, id, time_created)` 并 `ON DELETE CASCADE`；引用 `message` 使用 `(app_id, user_id, message_id, message_time_created)` 引用 `message(app_id, user_id, id, time_created)`。
- JSON 数据使用 `jsonb`（替代 SQLite 的 text JSON），时间字段使用 `bigint` UTC epoch 毫秒以保持现有语义和 API 兼容；对需要按时间范围查询/清理的字段同时建索引。
- 大文本/大 JSON 使用 `text`/`jsonb`，PG 的 TOAST 可承载；单个值仍应有应用层上限，超大附件/二进制走对象存储或文件存储，只在数据库存引用/元数据。

#### 表清单与租户改造

保留现有 SQLite 表的逻辑语义，迁移为 PostgreSQL 表并增加租户列：

**表分类定稿**：现有 SQLite 的 19 张表全部映射到 PostgreSQL；除 `data_migration` 是全局 schema 版本表外，其余 18 张表全部带 `app_id`、`user_id`，按租户隔离，不存在“实例全局共享业务数据”的表。

| 逻辑表 | 用途 | 是否按月分区/分区键 | 主键/唯一约束与租户说明 | 迁移注意 |
|---|---|---|---|---|
| `session` | session info、标题、project/workspace、`share_url`、时间、tokens、metadata 等（share 详情在独立 `session_share` 表） | 是，`time_created` | 主键 `(app_id, user_id, id, time_created)` | project 外键带租户；引用 session 的表需带 `session_time_created` 以建分区外键；`parent_id` 自引用需带 `parent_time_created` 或取消该外键改为应用校验 |
| `message` | message info、role、agent、model、时间 | 是，`time_created` | 主键 `(app_id, user_id, id, time_created)`；含 `session_id`, `session_time_created` | `data` 改 `jsonb`；复合外键引用 `session(app_id, user_id, id, time_created)` |
| `part` | message parts 正文 | 是，`time_created` | 主键 `(app_id, user_id, id, time_created)`；含 `message_id`, `message_time_created`, `session_id` | 当前 SQLite 仅 `message_id` 有外键、`session_id` 无外键；PG 保持该语义，`session_id` 仅建索引；`data` 改 `jsonb`；超大 part 拆分/外部存储 |
| `session_message` | v2 session message 投影 | 是，`time_created` | 主键 `(app_id, user_id, id, time_created)`；唯一索引 `(app_id, user_id, session_id, seq, time_created)`（当前 SQLite 为 `(session_id, seq)`） | `data` 改 `jsonb`；增加 `session_time_created`；跨月 `seq` 唯一由序号分配事务保证 |
| `session_input` | durable prompt admission / inbox / delivery mode | 否 | 唯一 `(app_id, user_id, session_id, admitted_seq)`；`promoted_seq` 用部分唯一索引（当前 SQLite 为完整唯一索引，PG 改造为 `WHERE promoted_seq IS NOT NULL`） | 只有 `time_created`，没有 `time_updated`；pending 时 `promoted_seq IS NULL`；引用 session 需带 `session_time_created` |
| `event_sequence` | 按 aggregate 的事件序号/owner | 否 | 主键/唯一 `(app_id, user_id, aggregate_id)` | 当前字段 `aggregate_id`、`seq`、`owner_id`；事务内 `SELECT ... FOR UPDATE` 更新，保证序号分配 |
| `event` | durable event log | 是，`time` | 主键 `(app_id, user_id, id, time)`；唯一 `(app_id, user_id, aggregate_id, seq, time)`；索引 `(app_id, user_id, aggregate_id, type, seq)`、`(app_id, user_id, aggregate_id, seq DESC, time)` | 当前 SQLite 字段为 `id`、`aggregate_id`、`seq`、`type`、`data`，**没有 `time` 也没有 `event_id` 列**；PG 新增 `time bigint NOT NULL` 作为分区键，`id` 即事件 ID；追加写入，跨月 `seq` 唯一由 `event_sequence` 保证 |
| `session_context_epoch` | 每 session 的 context epoch/snapshot | 否 | 主键 `(app_id, user_id, session_id)` | 字段 `baseline`、`snapshot`(jsonb)、`baseline_seq`；引用 session 需带 `session_time_created` |
| `todo` | session todo | 否 | 主键 `(app_id, user_id, session_id, position)` | 字段 `content`、`status`、`priority`、`position`、时间戳；按 session 整体替换；引用 session 需带 `session_time_created` |
| `permission` | permission 规则/请求状态 | 否 | 租户 + 业务 ID 唯一；当前唯一 `(project_id, action, resource)` 改为 `(app_id, user_id, project_id, action, resource)` | 规则唯一约束带租户 |
| `session_share` | session share 详情 | 否 | 主键 `(app_id, user_id, session_id)`；字段 `id`、`secret`、`url`、时间戳 | 引用 session 需带 `session_time_created` |
| `project` / `project_directory` | 项目与目录 | 否 | `project` 主键 `(app_id, user_id, id)`；`project_directory` 主键 `(app_id, user_id, project_id, directory)` | 字段沿用 `worktree`/`sandboxes`/`commands`/`icon_*` 等；路径可能跨租户复用，必须带租户 |
| `workspace` | workspace | 否 | 主键 `(app_id, user_id, id)` | 字段 `type`、`name`、`branch`、`directory`、`extra`、`project_id`、`time_used`；外键带租户 |
| `credential` | 凭据/配置 | 否 | 主键 `(app_id, user_id, id)` | 字段 `integration_id`、`label`、`value`(jsonb)、`connector_id`、`method_id`、`active`；单独访问控制/加密 |
| `account` / `account_state` / `control_account` | 实例认证/账号状态 | 否 | 均加 `app_id`/`user_id`；`account` 主键 `(app_id, user_id, id)`；`account_state` 主键 `(app_id, user_id, id)`；`control_account` 主键 `(app_id, user_id, email, url)` | 字段沿用 `access_token`/`refresh_token`/`token_expiry`/`active` 等；视为租户认证数据，不跨租户共享凭据 |
| `data_migration` | PostgreSQL schema 版本记录 | 否 | 全局表，不按租户拆分；主键 `name` | 记录 DBA DDL 版本，应用只读校验 |

核心原则：

- **不按租户拆表**：所有租户共享同一套表，通过 `app_id` + `user_id` 过滤。
- **分区结论：大表采用按月 RANGE 分区，不做按天分区**：按天 3 年会产生约 1095 个子表，DDL 和对象管理过重；按月 3 年 36 个分区，可接受。
- **PostgreSQL 16 本身不支持自动周期创建分区**：声明式分区需要预先建好子分区；如果没有匹配分区，插入会直接报 `no partition of relation ... found for row`。PG 自身不会定时创建一个新分区。
- 分区父表和子分区必须由 DBA 提前创建；目标环境禁止 opencode 应用执行任何建分区 DDL。DBA 预建按月 RANGE 分区，可加 DEFAULT 分区兜底，但拆分 DEFAULT 仍需 DBA DDL；opencode 应用只访问父表，不直接访问子分区。
- 分区表有额外数据库约束：PostgreSQL 要求每个主键/唯一约束都包含分区键。按月 RANGE 分区时，分区键（如 `time_created`/`time`）必须加入主键/唯一约束，引用方的外键也要携带该列；查询必须带分区键范围条件才能裁剪分区。
- **分区表唯一性边界**：分区表上的唯一索引只能在包含分区键的前提下生效，不能仅靠单个唯一索引约束跨月 `(app_id, user_id, session_id, seq)` 或 `(app_id, user_id, aggregate_id, seq)`；跨月序号唯一由 `event_sequence` 行锁/会话串行执行保证，业务 ID 全局唯一依赖 ID 生成器，数据库唯一约束为 `(app_id, user_id, id, time_key)`。
- **所有热点查询必须命中以 `(app_id, user_id)` 开头的索引**；禁止无租户条件的全表扫描。
- **外键和级联删除必须带租户**，防止跨租户误删。
- 会话列表/搜索：先用 `(app_id, user_id, project_id/directory, time_updated DESC, id DESC)` 或 `(app_id, user_id, time_updated DESC, id DESC)` 索引锁定租户范围，再做标题 `ILIKE`/搜索过滤；后续如需更快搜索再加 `pg_trgm` GIN 索引，但保持当前返回语义。

#### 按月 RANGE 分区定稿

- 分区粒度：**按月 RANGE**，不做按天/按周分区。
- **分区表清单定稿**：
  - `session`：按 `time_created` 分区；
  - `message`：按 `time_created` 分区；
  - `part`：按 `time_created` 分区；
  - `session_message`：按 `time_created` 分区；
  - `event`：按 `time` 分区；
  - 其余表（`session_input`、`session_context_epoch`、`todo`、`event_sequence`、`permission`、`project`、`project_directory`、`workspace`、`session_share`、`credential`、`account`、`account_state`、`control_account`、`data_migration`）不分区。
- 分区键：`session`/`message`/`part`/`session_message` 使用 `time_created`，`event` 使用 `time`；统一为 `bigint` UTC epoch 毫秒，不使用 `timestamptz` 做分区键，避免查询时区转换问题。
- 分区键与业务排序的区别：`session` 列表仍可按 `time_updated DESC` 排序，但分区裁剪依赖 `time_created` 范围；创建时间早于默认窗口、但最近被更新的旧 session 不会出现在默认近 N 个月查询中，必须显式传入覆盖其 `time_created` 的时间范围。
- 月份边界：统一按 `Asia/Shanghai` 每月 1 日 00:00 换算成 UTC 毫秒时间戳；范围采用左闭右开 `[本月起点, 下月起点)`。
- 逻辑父表：应用只读写父表（如 `message`），子分区物理表名由 DBA 管理（如 `message_2026_01`），opencode 代码不引用子分区表名。
- 父表示例：

```sql
CREATE TABLE message (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  time_created bigint NOT NULL,
  -- 其他列略
  PRIMARY KEY (app_id, user_id, id, time_created)
) PARTITION BY RANGE (time_created);

CREATE TABLE message_2026_01 PARTITION OF message
FOR VALUES FROM (1767196800000) TO (1769875200000);
```

- 分区键列名只在父表 `PARTITION BY RANGE (...)` 中声明；子分区只写范围，自动继承父表列、约束和索引，不需要重复定义列/索引。
- 预建数量：DBA 一次预建 36 个月（约 3 年），建议多留缓冲（如 40～42 个月），到期前由 DBA 追加下个月分区；追加一句 `CREATE TABLE ... PARTITION OF ... FOR VALUES ...` 即可，已有分区不动。
- 缺分区风险：某月分区未提前建好时，该月数据 INSERT 直接失败；使用 DEFAULT 分区可兜底，但后续拆 DEFAULT 需要搬数据并由 DBA 执行 DDL，因此优先提前预建并监控剩余覆盖月份。
- 查询裁剪要求：所有按月分区表的查询必须带时间范围，例如 `WHERE app_id = ? AND user_id = ? AND session_id = ? AND time_created >= ? AND time_created < ?`；直接比较原始 `bigint` 列，不要对列套 `to_timestamp(...)` 等函数，否则无法裁剪分区而扫描全部分区。
- 时间窗口环境变量：`OPENCODE_PG_RECENT_MONTHS` 控制“近期多少个月”，默认 `6`，必须为 `1..36` 的整数（与 36 个月预建分区窗口匹配），非法值启动 fail-closed；应用启动时读取一次，供所有分区表查询统一计算时间范围。
- 窗口计算规则：以 `Asia/Shanghai` 当前月为基准，取“本月及前 `N-1` 个自然月”，范围为 `[起始月 1 日 00:00, 下月 1 日 00:00)`，再换算成 UTC 毫秒时间戳传给 SQL。例如 `N=6`、当前为 2026-12 时，范围为 2026-07-01 00:00 到 2027-01-01 00:00（北京时间）。
- **显式时间范围接口契约**：需要查询更早数据时，相关 GET 路由支持可选 query 参数 `time_from`、`time_to`，值为 UTC epoch 毫秒整数；两者可同时提供，也可只提供一端（缺失端按默认窗口补齐），必须满足 `time_from < time_to`，非法值返回 `400`。未提供时两端均使用 `OPENCODE_PG_RECENT_MONTHS` 计算出的默认窗口；无论显式还是默认，最终 SQL 都必须带 `partition_key_column >= time_from AND partition_key_column < time_to`。
- 查询要求：所有访问按月分区表的查询（按 session 加载消息、按 id 查 message/part/event、session 列表/详情、event 查询、搜索等）都必须由 repository 统一附加上述时间戳范围条件，禁止无时间范围查询分区表；按 `id` 或 `sessionID` 查询同样要带时间范围才能裁剪分区并查到记录，超出窗口统一按不存在处理（`404` 或空结果）。
- 查询语义提醒：应用按环境变量默认时间窗口查询时，超出近期 N 个月的历史数据默认不会被普通查询返回；需要查看更早历史时由调用方传入 `time_from`/`time_to` 覆盖目标记录的分区时间（或走归档方案），不能悄悄执行无界查询。
- 写入时间要求：session/message/part/event 的 `time_created`/`time` 使用服务端生成的 UTC epoch 毫秒；写入时间必须落在 DBA 已预建分区覆盖范围内，超范围写入由数据库报错并由应用返回明确错误，不允许应用自动建分区。
- 主键/外键影响：分区表主键必须包含时间列（如 `(app_id, user_id, id, time_created)`）；**首版保留物理外键**，引用分区表的外键必须冗余引用方的分区键列并建复合外键：例如 `message`/`session_message`/`session_input`/`todo`/`session_share`/`session_context_epoch` 引用 `session` 时带 `session_time_created`，`part` 引用 `message` 时带 `message_time_created`，`session.parent_id` 自引用时带 `parent_time_created`（或由 DDL 评审明确取消该自引用外键并改为应用事务校验）。
- 清理归档：按月分区后，过期月份可由 DBA 整月 `DROP TABLE` 或 `DETACH PARTITION` 归档；未分区表仍按时间字段小批量删除。
- DDL 维护量：36 个月分区由 DBA 用脚本生成 36 条子分区语句，子表不重复写列/索引；按月分区 DDL 规模可控，按天分区不采用。

#### 建议索引

每个租户表都必须至少有以下模式：

```sql
-- 注意：分区表的每个唯一索引都必须包含分区键 time_created / time

-- session（按 time_created 月分区）
PRIMARY KEY (app_id, user_id, id, time_created);
CREATE INDEX ... ON session (app_id, user_id, project_id, time_updated DESC, id DESC);
CREATE INDEX ... ON session (app_id, user_id, workspace_id, time_updated DESC, id DESC);
CREATE INDEX ... ON session (app_id, user_id, parent_id, time_updated DESC, id DESC);
CREATE INDEX ... ON session (app_id, user_id, directory, time_updated DESC, id DESC);

-- message（按 time_created 月分区）
PRIMARY KEY (app_id, user_id, id, time_created);
CREATE INDEX ... ON message (app_id, user_id, session_id, time_created, id);

-- part（按 time_created 月分区）
PRIMARY KEY (app_id, user_id, id, time_created);
CREATE INDEX ... ON part (app_id, user_id, message_id, message_time_created, id);
CREATE INDEX ... ON part (app_id, user_id, session_id, time_created, id);

-- session_message（按 time_created 月分区）
CREATE UNIQUE INDEX ... ON session_message (app_id, user_id, session_id, seq, time_created);
CREATE INDEX ... ON session_message (app_id, user_id, session_id, type, seq);
CREATE INDEX ... ON session_message (app_id, user_id, session_id, time_created, id);

-- session_input（不分区）
CREATE UNIQUE INDEX ... ON session_input (app_id, user_id, session_id, admitted_seq);
CREATE UNIQUE INDEX ... ON session_input (app_id, user_id, session_id, promoted_seq)
  WHERE promoted_seq IS NOT NULL;
CREATE INDEX ... ON session_input (app_id, user_id, session_id, promoted_seq, delivery, admitted_seq);

-- event（按 time 月分区）
PRIMARY KEY (app_id, user_id, id, time);
CREATE UNIQUE INDEX ... ON event (app_id, user_id, aggregate_id, seq, time);
CREATE INDEX ... ON event (app_id, user_id, aggregate_id, type, seq);
CREATE INDEX ... ON event (app_id, user_id, aggregate_id, seq DESC, time);

-- event_sequence（不分区）
CREATE UNIQUE INDEX ... ON event_sequence (app_id, user_id, aggregate_id);

-- 其他不分区表
-- todo / permission / project / project_directory / workspace / session_share /
-- credential / session_context_epoch / account / account_state / control_account
-- 均以 (app_id, user_id, ...) 建立唯一约束和查询索引
```

说明：分区表的主键已包含租户列、业务 ID 和分区键；除 `session_message` 的跨月序号唯一由事务/会话串行保证外，其余业务 ID 唯一性依赖 ID 生成器和 `(app_id, user_id, id, time_key)` 唯一约束。未分区表（如 `session_input`、`event_sequence`）可继续使用原来的租户唯一约束。`part` 的 `session_id` 当前没有外键（SQLite 现状也仅对 `message_id` 建外键），因此不需要 `session_time_created` 冗余列。

索引约束：

- 所有业务查询过滤条件必须包含 `(app_id, user_id)`；排序字段应出现在索引顺序中。
- 为可空唯一字段使用**部分唯一索引**（如 `promoted_seq IS NOT NULL`），避免多个 NULL/pending 行冲突。
- 禁止依赖应用层过滤替代数据库租户条件；禁止无界查询大量 part/event 正文。
- 上线前用 `EXPLAIN (ANALYZE, BUFFERS)` 检查核心查询必须命中租户前缀索引，避免 `Seq Scan`。
- 索引数量保持克制，只建查询必需索引和唯一索引，避免拖慢写入。
- 如启用 PostgreSQL RLS 作为纵深防御，策略同样必须以 `current_setting`/tenant context 过滤，但不得只依赖 RLS 而省掉查询里的 `app_id`/`user_id` 条件。

#### 事件表注意

- `event` 保留现有 durable event 语义。当前 SQLite 字段为 `id`、`aggregate_id`、`seq`、`type`、`data`（没有 `time` 和 `event_id` 列）；PG 在保留这些字段的基础上新增可查询 UTC 时间字段 `time bigint NOT NULL` 作为月分区键，`id` 即事件唯一 ID（`EventV2.ID`）。
- 当前 `EventV2` 在 SQLite 上使用 `db.transaction(... { behavior: "immediate" })` 串行化 durable event 写入；PG 版本改为 `SELECT ... FOR UPDATE` 锁 `event_sequence` 行（按 `(app_id, user_id, aggregate_id)`）。
- 事件写入、业务投影、`event_sequence` 更新放入同一个 PostgreSQL 事务。
- `remove(aggregateID)` 保持现有硬删除语义：在同一事务内按 `(app_id, user_id, aggregate_id)` 删除 `event` 行并删除 `event_sequence` 行，不使用 tombstone；该操作不带时间范围时会扫描分区，仅用于低频删除，重放逻辑必须幂等。
- 当前 `packages/opencode/src/server/routes/instance/httpapi/handlers/sync.ts` 直接查询 `EventTable`，迁移时必须一并带租户条件和 `time` 范围。
- 事件保留期由 `OPENCODE_PG_EVENT_RETENTION_DAYS` 控制；清理任务按 `time` 带时间范围小批量 `DELETE`（每批独立小事务，避免长事务锁表），也可由 DBA 对已完整过期的整月分区执行 `DROP TABLE`/`DETACH PARTITION` 归档。

### 3.4 事务、事件与一致性

当前 `EventV2` 的 durable event 提交依赖 SQLite 单库事务，PostgreSQL 版本继续保持事务语义：

- 一次事件写入 + 业务投影 + `event_sequence` 更新放入同一个 PostgreSQL transaction。
- `event_sequence` 更新使用 `SELECT ... FOR UPDATE`（或 `UPDATE ... RETURNING`）串行化同 aggregate 的序号分配；aggregate 范围必须包含 `(app_id, user_id, aggregate_id)`，避免跨租户共享计数。
- 默认隔离级别 `READ COMMITTED` 即可；需要快照一致性的读操作使用 `REPEATABLE READ` 短事务，避免长事务。
- 事务尽量短，避免在事务中等待外部 IO / LLM / 工具执行；不要把模型调用放进数据库事务。
- 写入失败可重试的操作必须幂等；事件投影和 consumer 支持重放/重试。
- 多实例需要实时广播时可评估 PostgreSQL `LISTEN/NOTIFY`，但不能只依赖它解决进程内执行协调。
- DDL 由 DBA 通过评审后的变更脚本执行，使用事务（或 DBA 标准变更流程）保证幂等；opencode 应用启动时不得执行 migration DDL。若 DBA 脚本需要并发保护，可在脚本内使用 `pg_advisory_lock`。

### 3.5 大对象与数据上限

PostgreSQL 有较大的行/字段承载能力，但仍需约束：

- message 元数据和正文分开存储；
- 单个 part 过大时拆分子表/分块存储，并把分块设计纳入访问接口；
- 大附件/图片/二进制不要直接塞入数据库业务表，存对象存储或文件存储，数据库只存引用/元数据；
- 写入前检查字段大小，超限时拆分或拒绝并记录明确错误；
- 不要把整个 session 的所有 message 塞进单个 JSONB 字段；
- 定期清理 TOAST 膨胀，关注 `pg_total_relation_size`。

### 3.6 多实例与进程内状态

PostgreSQL 只解决持久化数据共享，当前这些状态仍是进程内的：

- `InstanceStore`（按 directory 缓存）
- `Warmup`
- `SessionExecution` / `SessionRunCoordinator`
- `SessionStatus` / `SessionRunState`
- `SessionRequestMeta`
- `EventV2` PubSub / projector
- `Permission` / `Question` pending 状态
- SSE / WebSocket 连接
- 缓存、工具运行状态

多个 opencode 实例接同一 PostgreSQL 后，如果同一个 session 的请求落到不同实例，会出现：

- 两个实例同时运行同一个 session；
- 事件只广播到当前实例；
- 权限/问题弹窗状态不一致；
- abort/interrupt 找不到实际运行的实例；
- SSE 收不到另一个实例产生的事件。

落地策略二选一：

1. **先做 session sticky routing**：网关按 `sessionID` 路由到固定实例，最简单稳妥；
2. **做分布式协调**：PostgreSQL advisory lock 抢占 session 执行权 + 分布式事件总线/listen-notify + 执行协调层重构，成本更高。

B2 方案默认建议先采用 sticky routing；同一 session 的 drain 可在 PostgreSQL 用 `pg_try_advisory_lock` 加租户+session 维度锁作为并发保护，再根据需求决定是否做完整分布式协调。

---

## 4. 代码改造范围

### 4.1 数据层

**当前代码现状：**

- `packages/core/src/database/database.ts` 通过 `EffectDrizzleSqlite.makeWithDefaults()` + `#sqlite` 创建 `Database.Service`，接口直接暴露 Drizzle SQLite 的 `{ db }`；`defaultLayer`/`node` 按 `path()` 打开本地 SQLite 文件并执行 `PRAGMA` 与 `DatabaseMigration.apply(db)`（SQLite 的 `migration` 表 + `migration.gen.ts` 39 个迁移，初始 DDL 在 `schema.gen.ts`）。
- 业务层大量直接使用 `Database.Service` 的 Drizzle `db`（不是 repository 抽象）：`packages/core/src/session.ts`、`event.ts`、`credential.ts`、`session/todo.ts`、`session/projector.ts`、`session/runner/llm.ts`、`session/store.ts`、`session/revert.ts`、`project/directories.ts`、`project/copy.ts`、`permission/saved.ts`；`packages/opencode/src/session/message-v2.ts`、`session/todo.ts`、`session/session.ts`、`session/processor.ts`、`session/prompt.ts`、`session/import.ts`、`tool/task.ts`、`project/project.ts`、`control-plane/workspace.ts`、`account/repo.ts`、`share/share-next.ts`、`server/routes/instance/httpapi/handlers/sync.ts`、`middleware/fence.ts`、`cli/cmd/stats.ts`、`cli/cmd/db.ts`；`packages/server/src/middleware/session-location.ts`。因此 PG 改造不能只替换 `database.ts`，必须逐个迁移这些调用点或收口到 repository。
- 当前 core 尚未在 `package.json` 中声明 PostgreSQL driver；根 `node_modules` 已存在 `postgres@3.4.7`（`packages/console/core` 依赖），引入前需确认依赖声明与离线安装方式。

**改造要求：**

- `packages/core/src/database/`
  - 保留现有 SQLite 实现供 `OPENCODE_STORAGE=sqlite` 使用；新增独立 PostgreSQL 连接/配置/校验与 repository layer 供 `postgres` 模式使用，两种模式不混用；
  - postgres 模式不初始化/打开 SQLite 文件，也不执行现有 Drizzle SQLite migration（`migration.ts`/`migration.gen.ts`/`schema.gen.ts` 在 PG 模式完全跳过）；
  - 提供由 DBA 手工执行的 PostgreSQL DDL 文件/升级脚本，不在应用运行时执行 DDL migration；
  - 启动时只读校验 schema 版本/表/当前月分区/权限，失败 fail-closed；
  - 连接配置、重试、超时、连接池、健康检查、README/脚本中明确 `search_path` 和 schema/表名映射。
- `packages/core/src/session/sql.ts` 及所有当前直接使用 Drizzle SQLite 的 repository/query/service；
- `packages/core/src/event.ts` / `event/sql.ts`
  - durable event 事务提交、sequence、projector 投影；同步迁移 `packages/opencode/src/server/routes/instance/httpapi/handlers/sync.ts`。
- 其他表定义：`project/sql.ts`、`credential/sql.ts`、`permission/sql.ts`、`share/sql.ts`、`account/sql.ts`、`control-plane/workspace.sql.ts`、`data-migration.sql.ts`。

建议先抽象 repository/service 接口，再实现 PostgreSQL 版本，避免业务 handler 直接改写为散落的 SQL 查询。

### 4.2 HTTP Middleware 与身份上下文

- `packages/opencode/src/server/routes/instance/httpapi/middleware/`
  - 新增 tenant middleware（当前目录下只有 authorization/compression/cors-vary/error/fence/instance-context/proxy/request-log/schema-error/workspace-routing，尚无租户 middleware）；
  - 与 `authorization.ts`、`workspace-routing.ts`、`instance-context.ts` 协作；租户 middleware 必须早于 `workspace-routing.ts` 中按 sessionID 查库的逻辑，以及 `packages/server/src/middleware/session-location.ts` 的 sessionID 查询；
  - 所有请求进入 handler 前校验 `app_id` + `user_id`；
  - 对 path/query/body 中的 sessionID 校验归属；
  - 失败直接返回 400/401/403/404。
- Effect Context / FiberRef 增加 `TenantContext`；
- 后台 fiber、session loop、processor、tool/task、compaction、summary、title、permission/question、share、event projector 必须继承/携带 tenant context；
- 丢失 tenant context 时直接失败，不能默认落到全局租户。
- v2 API（`packages/server` 的 `ServerApi`，`LocationMiddleware`/`SessionLocationMiddleware`/handlers）同样需要租户上下文；`SessionLocationMiddleware` 当前直接按 sessionID 查 `SessionTable` 且无租户条件，必须改造。

### 4.3 API Handler

重点检查：

- `handlers/session.ts`
- `handlers/event.ts`
- `handlers/global.ts`
- session v2 路由
- sync / permission / question / project / workspace / file / pty / mcp / provider / config / instance / tui 路由

当前 `x-message-meta` 只应用于：

- `POST /session/:sessionID/message`（prompt）
- `POST /session/:sessionID/prompt_async`

且目前由 `handlers/session.ts` 内的 `messageMeta`/`applyMessageMeta` 处理：缺失 header 时返回 `undefined`（不拒绝），非 JSON object 返回 400，合法对象直接合并进 `session.metadata` 并设置 `SessionRequestMeta`。B2 模式下统一 middleware 先从 `x-message-meta` 中提取并剥离 `app_id`/`user_id` 作为租户身份（缺失/非法 400），其余字段继续按现有语义作为 session metadata 处理。

- 所有读取分区表（`session`/`message`/`part`/`session_message`/`event`）的 GET/list/search 接口统一支持可选 query 参数 `time_from`、`time_to`（UTC epoch 毫秒整数，左闭右开 `[time_from, time_to)`）；未传时使用 `OPENCODE_PG_RECENT_MONTHS` 计算的默认窗口；非法范围返回 `400`。需要同步扩展 `groups/session.ts` 的 query schema（如 `ListQuery`/`MessagesQuery`/`ExportQuery`）和 v2 `/api/session` 对应 schema。
- 带 `sessionID`/`messageID` 的路径接口同样按上述窗口查询；记录存在但不在请求时间范围内按不存在处理（`404`），不泄露存在性。
- `handlers/session.ts` 的 `requireSession`/`session.get` 等现有实现没有租户条件；走 session repository 统一按当前租户 + 时间窗口查询。`handlers/sync.ts` 直接查询 `EventTable`，也要按租户与 `time` 范围改造。

### 4.4 缓存和全局状态

所有以 directory / sessionID 为 key 的进程内缓存都要补充租户维度或严格校验：

- directory 路径可能被不同租户复用；
- sessionID 查询必须带租户；
- SSE / event 订阅必须按租户过滤；
- warmup / instance cache 不能跨租户污染。

### 4.5 opencode serve 前端

当前 `opencode serve` 通过 `packages/opencode/src/server/shared/ui.ts` 提供内置 UI（`opencode-web-ui.gen.ts` 由构建脚本生成）或代理到 `https://app.opencode.ai`；serve 前端的源码和 API client 不在 `packages/opencode` 内，前端页面在 `packages/app`，v2 SDK/client 在 `packages/sdk/js`（`src/v2/client.ts` 对 `/api/*` 有单独的 query 处理），会话创建/列表调用的是 v2 `/api/session`。前端改造需在对应包中完成：

- 创建 session 前弹窗填写并校验 `app_id`、`user_id`，取消或校验失败不创建 session；
- 创建成功后保存 `session_id -> (app_id, user_id)` 绑定，并在该 session 的所有普通请求和流式连接上统一注入 `x-message-meta`；
- 会话列表、标题和当前会话展示每条 session 的 `app_id`、`user_id`；
- 刷新/重新打开 session 后从 session 详情/列表响应恢复租户绑定；缺失时不猜测、不降级、不发送无租户 header 的请求；
- 前端 API client 统一封装 `x-message-meta` 注入，处理浏览器 `EventSource` 不能传 header 的限制；
- 需要跨租户汇总列表时，前端按租户分别查询或调用受信聚合接口，不修改普通 `/session` 的租户过滤语义。

### 4.6 PostgreSQL DDL 文件交付物

开发完成后必须单独提供一个纯 SQL 的 PostgreSQL DDL 文件，供 DBA 评审后手工执行；opencode 应用启动和运行时不得自动执行该文件或任何 DDL。

DDL 文件必须包含：

1. **所有需要按月分区表的父表建表语句**：固定包含 `session`、`message`、`part`、`session_message`、`event`，含租户列 `app_id`/`user_id`、主键、唯一约束、外键、默认值和 `PARTITION BY RANGE (time_created/time)` 定义；包含 `session_time_created`、`message_time_created` 等复合外键冗余列。
2. **36 个月子分区建表语句**：上述每张分区表都提供连续 36 个月的子分区 `CREATE TABLE ... PARTITION OF ... FOR VALUES FROM (...) TO (...)`；**起始月份在 DDL 交付时按计划上线月份写成常量（例如 2026-12 至 2029-11 共 36 个子分区），DBA 执行前确认并按需调整，不能在 SQL 中用 `now()` 动态生成边界**。180 张子分区（5 张父表 × 36 个月）由同一个生成脚本产出，避免手写漏月；月份边界按 `Asia/Shanghai` 月初换算成 UTC 毫秒时间戳，范围左闭右开；子分区不重复写列和索引，自动继承父表定义。到期前由 DBA 另行补建新月份分区。
3. **所有其他不分区表的 `CREATE TABLE`**：包含 `session_input`、`session_context_epoch`、`todo`、`event_sequence`、`permission`、`project`、`project_directory`、`workspace`、`session_share`、`credential`、`account`、`account_state`、`control_account` 以及全局 `data_migration`；除 `data_migration` 为全局表外，其余均包含 `app_id`/`user_id`、主键、唯一约束、外键和默认值。
4. **所有索引语句**：包括主键/唯一索引、查询索引、部分唯一索引、必要的 GIN 索引等；分区表的索引建在父表上，由 PostgreSQL 自动继承到各子分区；分区表的唯一索引必须包含分区键时间列。
5. **必要的权限语句**：提供 `GRANT USAGE ON SCHEMA "public"`、表 `SELECT/INSERT/UPDATE/DELETE` 等最小权限语句（不包含 `CREATE SCHEMA`）；不得授予应用账号任何 DDL 权限。应用只读校验的 schema 版本记录（例如 `oc_data_migration` 中的 `postgres_b2_v1`）也在 DDL 文件内由 DBA 执行写入。
6. **不包含**：自动迁移逻辑、应用启动时执行逻辑、`DROP` 现有对象的语句、业务数据 DML/迁移脚本（如需数据迁移另行提供）。
7. **命名与 schema**：目标平台不支持自定义 schema，DDL 文件固定生成 `public` schema 下的 `oc_` 表前缀（不包含 `CREATE SCHEMA`），与实际代码中的固定命名和只读 schema 校验保持一致。

交付验收要求：开发必须在本地同构 PostgreSQL 上用该 DDL 文件从空库建出完整结构，验证所有表、36 个月分区、索引、约束和权限均可创建并符合本文档约定；DDL 文件与代码中的 repository 查询、只读 schema 校验版本保持一致。

---

## 5. 实施阶段建议

### Phase 0：接口抽象和方案验证

- 抽象 repository/service 接口；
- 完成 PostgreSQL 连接配置、连接池、健康检查、只读/读写权限验证；
- 用本地同构 PG 验证现有核心表映射、事务和租户过滤；
- 确认目标库完整元数据及 `laipllmaopr` 权限；命名已定稿为 `public` schema + `oc_` 前缀。

### Phase 1：Schema / 表 / 索引 / Migration

- 交付完整 PostgreSQL DDL 文件（父表 + 36 个月子分区 + 其他表 + 索引 + 权限），由 DBA 手工评审执行；应用运行时不执行任何 DDL；
- 所有租户表加 `app_id`、`user_id`、复合主键/外键/索引；分区表按“分区表清单定稿”建父表和 36 个月子分区，并补齐 `session_time_created`/`message_time_created` 等复合外键所需冗余列；
- 应用启动只读校验 schema/表/版本/权限，不满足时 fail-closed；
- 开始双写或测试数据迁移工具（如需要）。

### Phase 2：Repository 替换

- 替换 session/message/part/session_message/session_input/todo 等核心查询；
- 保留租户过滤兜底，禁止查询条件遗漏 `app_id`/`user_id`；
- 补充核心查询的 `EXPLAIN` 和索引测试。

### Phase 3：EventV2 事务与重放

- 事件写入、投影、sequence 更新使用 PostgreSQL 事务；
- `remove(aggregateID)` 保持硬删除语义，按租户 + aggregate 删除 event 和 event_sequence；保留期按 `time` 小批量清理；
- 验证重放、幂等和并发 sequence 分配。

### Phase 4：API fail-closed 全覆盖

- 中间件解析/校验租户 header；
- 所有路由和后台 fiber 携带 tenant context；
- sessionID 归属校验统一 404；
- 持久化/前端租户绑定与展示。

### Phase 5：后台传播和多实例

- 先实施 session sticky routing；
- 需要时增加 PostgreSQL advisory lock、LISTEN/NOTIFY 或分布式协调；
- 压测连接池、慢查询、长事务和锁等待。

---

## 6. 验收清单

- 缺少 `app_id`/`user_id`、header 非法或租户不匹配的请求全部拒绝，不回退默认租户。
- 跨租户访问 sessionID、messageID、permission/question requestID、project/workspace 等全部返回 404/403，不泄露存在性。
- 任意两张表之间不存在跨租户外键/关联；所有查询都有租户条件。
- 已交付一个完整 PostgreSQL DDL 文件，包含 `message`、`session` 等按月分区表的父表及 36 个月子分区建表语句，以及所有其他表的 CREATE/索引/权限语句；该文件可在本地同构 PG 空库完整执行。
- 应用运行时不执行 DDL；DBA 变更脚本幂等；PostgreSQL schema/表/索引与目标环境结构一致，应用启动只读校验失败即 fail-closed。
- `EventV2` 事件和业务投影在同一事务中提交；重放幂等；`event_sequence` 并发正确。
- 核心查询使用 `(app_id, user_id)` 前缀索引，无无租户条件的 Seq Scan。
- 所有分区表查询都带 `time_from`/`time_to` 或默认窗口范围；`EXPLAIN` 能裁剪分区；超出窗口的旧数据只有显式传入覆盖范围才能访问。
- 日志不输出密码或带凭据 URI；连接失败/权限不足时启动 fail-closed。
- 前端创建 session 必须填写租户，session 列表展示租户，刷新后能恢复绑定。
- 不读写目标库已有业务表、`pgext`、`dbmgr` 以及非 `oc_` 前缀对象。

---

## 7. 当前结论

1. 目标库平台为 **rasesql**（PostgreSQL 兼容，版本输出 PostgreSQL 16.11）主库，库名 `laipllma`，约 12 GB，主库运行约 123 天，当前无备库和复制槽，`max_connections=1000`、巡检时连接数 93，时区 Asia/Shanghai；rasesql 兼容性待按 2.3、2.4 实测确认。
2. 已验证 `/data/pg_inspect.py` 可在内网获取全量元数据；搭建同构开发库前应运行该脚本，补齐 schema、扩展、表结构、权限和 GUC 信息。
3. B2 设计确定为 **PostgreSQL 共享主存储多租户**：`public` schema 下 `oc_` 前缀表 + `app_id`/`user_id` 列 + 按月 RANGE 分区 + 复合索引/外键 + PostgreSQL 事务/行锁/advisory lock。
4. 先以 session sticky routing 落地多实例，后续按需演进到分布式协调；不引入按租户拆库拆 schema。
5. 本地同构开发库已用 PostgreSQL 16.11（Docker 容器 `postgres`，`127.0.0.1:15432`）启动，已创建 `laipllma` 数据库和 `laipllmaopr` 角色；schema、表和分区尚未创建，待开发交付 DDL 文件后由 DBA 按步骤在本地和目标环境执行。本地开发只验证结构兼容，不代替目标 DBA 变更流程。

---

## 8. 实现契约与默认决策

### 8.1 B2 定义与存储模式

- `OPENCODE_STORAGE=sqlite`：保持现有行为，不做租户改造，继续使用现有 SQLite/Drizzle 实现和本地文件。
- `OPENCODE_STORAGE=postgres`：强制 PG 连接配置，启动失败不回退 SQLite；不打开 SQLite 文件、不执行 SQLite migration，只使用 PostgreSQL repository。
- 不区分 stg/prd 表结构；固定使用 `public` schema + `oc_` 表前缀；DDL 文件、代码和只读校验使用同一套命名。

### 8.2 租户身份契约

- `app_id`、`user_id` 必须来自可信网关注入的 `x-message-meta`，且校验格式。
- middleware 剥离这两个字段，不写入 `session.metadata`；session 详情/列表把 `app_id`、`user_id` 作为顶层只读字段返回。
- 后台任务/事件投影必须显式携带租户上下文；丢失即失败。

### 8.3 路由校验策略

- 白名单只放健康检查、文档、静态资源、认证入口和管理员接口。
- 任何带 sessionID 的请求先校验租户归属，不匹配 404。
- SSE/WebSocket 握手校验并在整个连接生命周期过滤租户事件。

### 8.4 数据模型、ID 和索引定稿

- 所有租户表主键/唯一约束以 `(app_id, user_id, ...)` 开头；外键包含租户字段；分区表主键/唯一约束还必须包含分区键时间列（`time_created`/`time`）。
- 业务 ID 保持全局唯一生成，查询必须带租户；分区表数据库唯一约束为 `(app_id, user_id, id, time_key)`，跨月唯一性由 ID 生成器和序号分配事务保证。
- `event` 当前没有 `time`/`event_id` 列，PG 新增 `time bigint NOT NULL`；`id` 即事件 ID；`event_sequence` 字段为 `aggregate_id`/`seq`/`owner_id`。
- JSON 字段使用 `jsonb`；时间使用 UTC epoch ms（`bigint`）；分区键月份边界按 `Asia/Shanghai` 月初换算。
- 可空唯一字段使用部分唯一索引；`session_input.promoted_seq` 从 SQLite 完整唯一索引改为 `WHERE promoted_seq IS NOT NULL` 的部分唯一索引。
- 所有热点查询必须有租户前缀索引，列表查询按 `time_updated DESC, id DESC` 排序；分区表查询必须带分区键范围，按 `time_from`/`time_to` 或 `OPENCODE_PG_RECENT_MONTHS` 计算。

### 8.5 事件、事务、分区与清理

- durable event、业务投影、sequence 更新同事务。
- `event_sequence` 按 `(app_id, user_id, aggregate_id)` 行锁分配序号。
- `remove(aggregateID)` 保持硬删除语义：同事务按租户 + aggregate 删除 `event` 与 `event_sequence` 行，不使用 tombstone；保留期清理按 `time` 小批量 `DELETE`，使用独立小事务。
- 分区表固定为 `session`、`message`、`part`、`session_message`（按 `time_created`）和 `event`（按 `time`）；其他表不分区；所有租户数据通过 `(app_id, user_id)` 和索引隔离。
- PostgreSQL 16 没有内置“周期自动建分区”能力，也没有表级自动按月分区配置；分区父表和子分区必须由 DBA 预先创建：
  - DBA 预建按月 RANGE 分区覆盖 36 个月（约 3 年），建议多留缓冲；到期前由 DBA 手工追加新分区；
  - 优先提前预建，不依赖 DEFAULT 分区；如加 DEFAULT 兜底，后续拆分 DEFAULT 仍需 DBA DDL；
  - 可选由 DBA 在平台允许的前提下维护 `pg_partman` + `pg_cron`，但 opencode 应用不得创建分区或修改分区结构；
  - 插入无匹配分区会失败，因此必须监控剩余分区覆盖月份，并在耗尽前由 DBA 补建。
- 按月 RANGE 分区使用 `bigint` UTC 毫秒时间戳作为分区键，月份边界统一按 `Asia/Shanghai` 月初换算；子分区 DDL 只写时间戳范围，列名只在父表 `PARTITION BY RANGE (...)` 指定。
- 应用只访问父表（如 `message`），不引用 `message_2026_01` 之类的子分区表名；子分区自动继承父表列、约束和索引。
- 分区表主键/唯一约束必须包含分区键时间列，引用方外键也要携带该时间列；按 `id` 查询也要带时间范围才能裁剪分区。
- 查询只有带分区键时间范围条件（如 `time_created >= ? AND time_created < ?`，直接比较原始 `bigint` 列，不要对列套函数）时 PostgreSQL 才会裁剪分区，否则扫描全部分区；默认窗口由 `OPENCODE_PG_RECENT_MONTHS`（`1..36` 的整数，默认 `6`）控制，按北京时间自然月计算 `[起始月月初, 下月月初)` 并换算成 UTC 毫秒时间戳，例如近 6 个月就传近 6 个月的时间戳范围；显式范围通过 GET query 参数 `time_from`、`time_to`（UTC ms，左闭右开）传入并校验。
- 除连接 PostgreSQL 及其连接参数的环境变量外，仅使用 `OPENCODE_PG_RECENT_MONTHS` 控制近期查询窗口；所有分区表查询由 repository 统一附加时间范围，禁止无时间范围查询分区表。
- 清理归档可按时间字段小批量删除或导出；已按月分区的表可由 DBA 整月 `DROP TABLE`/`DETACH PARTITION` 归档，分区 DDL 只能由 DBA 执行。

### 8.6 大对象与连接限制

- 大附件/二进制不入业务表，只存引用。
- 超大 part 拆分/分块存储；写入前校验大小。
- 连接池默认上限 20，结合 `max_connections=1000` 做全局核算。

### 8.7 多实例、缓存与目录隔离

- 先做 session sticky routing；需要时用 advisory lock 防止同一 session 并发 drain。
- 所有 directory/sessionID 缓存增加租户维度；
- 事件订阅/LISTEN NOTIFY 按租户过滤。

### 8.8 连接、配置和健康检查

- 连接信息只从 `OPENCODE_PG_URL`/`OPENCODE_PG_USERNAME`/`OPENCODE_PG_PASSWORD` 读取；查询时间窗口只从 `OPENCODE_PG_RECENT_MONTHS` 读取（`1..36`，默认 6，非法值 fail-closed）；
- 启动只读检查连接、`public` schema `USAGE`/已有对象读写权限、`oc_data_migration` 中约定的 schema 版本记录、关键父表存在以及当前月分区存在；不检查 `CREATE`，不执行任何 DDL；
- 日志不输出密码和完整带凭据 URI；
- 失败 fail-closed，不回退 SQLite。

### 8.9 编码顺序与验收补充

- 先完成 Phase 0 元数据补全与本地同构 PG，再进入 schema/repository 改造；
- 编码顺序：配置与连接 → DBA DDL 脚本与只读 schema 校验 → repository → event 事务 → middleware/路由 → 前端；
- 每阶段都必须用租户隔离测试、跨租户 404 测试、索引命中测试和事务幂等测试验收。
