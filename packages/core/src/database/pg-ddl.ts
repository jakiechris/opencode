export * as PgDdl from "./pg-ddl"

export const SCHEMA_VERSION = "postgres_b2_v1"
export const START_YEAR = 2026
export const START_MONTH = 12
export const PARTITION_MONTHS = 36
export const DEFAULT_ROLE = "laipllmaopr"
// Target platforms only allow the public schema; prefix every object to avoid collisions there.
export const SCHEMA = "public"
export const PREFIX = "oc_"

export const PARTITIONED = {
  session: "time_created",
  message: "time_created",
  part: "time_created",
  session_message: "time_created",
  event: "time",
} as const

export const TABLES = [
  "session",
  "message",
  "part",
  "session_message",
  "event",
  "session_input",
  "session_context_epoch",
  "todo",
  "event_sequence",
  "permission",
  "project",
  "project_directory",
  "workspace",
  "data_migration",
  "ns_shared_cache",
  "ns_session_execution_lease",
  "ns_permission_request",
  "ns_session_question",
  "ns_session_permission_grant",
  "ns_session_tool_run",
  "ns_event_projection",
] as const

export type Table = (typeof TABLES)[number]

const TABLE_COMMENTS: Record<Table, string> = {
  data_migration: "Schema migration version markers for this opencode PostgreSQL database.",
  project: "Projects tracked by opencode for each tenant.",
  project_directory: "Directories associated with projects for each tenant.",
  workspace: "Workspaces associated with projects for each tenant.",
  permission: "Project permission rules for each tenant.",
  event_sequence: "Durable monotonically increasing sequence state per aggregate.",
  ns_shared_cache: "Multi-instance shared cache entries with generation-based invalidation.",
  ns_session_execution_lease: "Session execution ownership leases and status snapshots.",
  ns_permission_request: "Pending and resolved permission requests shared across instances.",
  ns_session_question: "Pending and resolved user questions shared across instances.",
  ns_session_permission_grant: "Session-scoped permission grants shared across instances.",
  ns_session_tool_run: "Tool run lifecycle records shared across instances.",
  ns_event_projection: "Projection checkpoints and leases shared across instances.",
  session: "Sessions partitioned monthly by creation time.",
  message: "Session messages partitioned monthly by creation time.",
  part: "Message parts partitioned monthly by creation time.",
  session_message: "Ordered session message index partitioned monthly by creation time.",
  event: "Event stream records partitioned monthly by event time.",
  session_input: "Durable session prompt inbox entries.",
  session_context_epoch: "Session context epochs and baseline snapshots.",
  todo: "Session todo list entries.",
}

const COLUMN_COMMENTS: Record<Table, Record<string, string>> = {
  data_migration: {
    name: "Schema migration version name.",
    time_completed: "Schema migration completion time in epoch milliseconds.",
  },
  project: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Project identifier.",
    worktree: "Project working tree root path.",
    vcs: "Project version control metadata serialized as JSON.",
    name: "Project display name.",
    icon_url: "Project icon URL.",
    icon_url_override: "User-overridden project icon URL.",
    icon_color: "Project icon accent color.",
    time_created: "Project creation time in epoch milliseconds.",
    time_updated: "Project last update time in epoch milliseconds.",
    time_initialized: "Project initialization time in epoch milliseconds.",
    sandboxes: "Project sandbox configuration serialized as JSON.",
    commands: "Project command configuration serialized as JSON.",
  },
  project_directory: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    project_id: "Project identifier.",
    directory: "Project directory path.",
    type: "Project directory entry type.",
    strategy: "Project directory discovery strategy.",
    time_created: "Directory association creation time in epoch milliseconds.",
  },
  workspace: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Workspace identifier.",
    type: "Workspace type.",
    name: "Workspace display name.",
    branch: "Workspace git branch name.",
    directory: "Workspace directory path.",
    extra: "Additional workspace metadata serialized as JSON.",
    project_id: "Parent project identifier.",
    time_used: "Workspace last used time in epoch milliseconds.",
  },
  permission: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Permission rule identifier.",
    project_id: "Project identifier.",
    action: "Permission action such as allow or deny.",
    resource: "Permission resource pattern.",
    time_created: "Permission rule creation time in epoch milliseconds.",
    time_updated: "Permission rule last update time in epoch milliseconds.",
  },
  event_sequence: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    aggregate_id: "Aggregate identifier owning the sequence.",
    seq: "Last allocated aggregate sequence number.",
    owner_id: "Identifier of the sequence owner instance.",
  },
  ns_shared_cache: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    namespace: "Cache namespace.",
    cache_key: "Cache entry key.",
    scope_key: "Normalized scope key used for grouped invalidation.",
    fingerprint: "Content fingerprint of the cached payload.",
    schema_version: "Serialized payload schema version.",
    payload: "Cached payload serialized as JSON text.",
    generation: "Monotonic generation counter for scope invalidation.",
    lock_owner: "Identifier of the current cache lock owner.",
    lock_expires_at: "Cache lock expiration time in epoch milliseconds.",
    expires_at: "Cache entry expiration time in epoch milliseconds.",
    updated_at: "Cache entry last update time in epoch milliseconds.",
  },
  ns_session_execution_lease: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    owner_id: "Identifier of the current execution lease owner.",
    lease_epoch: "Monotonic execution lease epoch.",
    status: "Current execution status.",
    status_payload: "Execution status details serialized as JSON text.",
    lease_expires_at: "Execution lease expiration time in epoch milliseconds.",
    heartbeat_at: "Last lease heartbeat time in epoch milliseconds.",
    active_turn_id: "Identifier of the active provider turn.",
    active_tool_call_id: "Identifier of the active tool call.",
    cancel_requested_at: "Cancellation request time in epoch milliseconds.",
    cancel_requested_epoch: "Lease epoch in which cancellation was requested.",
    updated_at: "Lease record last update time in epoch milliseconds.",
  },
  ns_permission_request: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Permission request identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    permission: "Permission kind being requested.",
    patterns: "Requested permission patterns serialized as JSON text.",
    metadata: "Permission request metadata serialized as JSON text.",
    always: "Always-approved patterns serialized as JSON text.",
    tool: "Tool associated with the permission request.",
    tool_call_id: "Tool call identifier associated with the request.",
    owner_id: "Identifier of the owning instance.",
    owner_lease_epoch: "Execution lease epoch of the owning instance.",
    state: "Current permission request state.",
    reply: "Permission reply decision.",
    reply_message: "Human-readable permission reply message.",
    created_at: "Permission request creation time in epoch milliseconds.",
    responded_at: "Permission request response time in epoch milliseconds.",
    updated_at: "Permission request last update time in epoch milliseconds.",
  },
  ns_session_question: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Question identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    questions: "Question prompts serialized as JSON text.",
    tool: "Tool associated with the question.",
    tool_call_id: "Tool call identifier associated with the question.",
    owner_id: "Identifier of the owning instance.",
    owner_lease_epoch: "Execution lease epoch of the owning instance.",
    state: "Current question state.",
    answers: "Question answers serialized as JSON text.",
    created_at: "Question creation time in epoch milliseconds.",
    responded_at: "Question response time in epoch milliseconds.",
    updated_at: "Question last update time in epoch milliseconds.",
  },
  ns_session_permission_grant: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    permission: "Granted permission kind.",
    pattern: "Granted permission pattern.",
    grant_key: "Stable unique key derived from permission and pattern.",
    action: "Grant action such as allow or deny.",
    source_request_id: "Permission request that produced this grant.",
    created_at: "Grant creation time in epoch milliseconds.",
  },
  ns_session_tool_run: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Tool run identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    message_id: "Message identifier associated with the tool run.",
    part_id: "Message part identifier associated with the tool run.",
    tool_name: "Tool name.",
    state: "Current tool run state.",
    owner_id: "Identifier of the owning instance.",
    lease_epoch: "Execution lease epoch of the owning instance.",
    started_at: "Tool run start time in epoch milliseconds.",
    completed_at: "Tool run completion time in epoch milliseconds.",
    result: "Tool run result serialized as JSON text.",
    updated_at: "Tool run last update time in epoch milliseconds.",
  },
  ns_event_projection: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    projector_name: "Projector name.",
    aggregate_id: "Aggregate identifier.",
    last_seq: "Last processed aggregate sequence number.",
    owner_id: "Identifier of the projection lease owner.",
    lease_expires_at: "Projection lease expiration time in epoch milliseconds.",
    updated_at: "Projection checkpoint last update time in epoch milliseconds.",
  },
  session: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Session identifier.",
    project_id: "Project identifier.",
    workspace_id: "Workspace identifier.",
    parent_id: "Parent session identifier.",
    slug: "Human-readable session slug.",
    directory: "Session working directory.",
    path: "Session path.",
    title: "Session title.",
    version: "Session schema or client version.",
    summary_additions: "Total lines added reported in the session summary.",
    summary_deletions: "Total lines deleted reported in the session summary.",
    summary_files: "Total files changed reported in the session summary.",
    summary_diffs: "Session diff summary serialized as JSON text.",
    metadata: "Session metadata serialized as JSON text.",
    cost: "Accumulated session model cost.",
    tokens_input: "Accumulated input token count.",
    tokens_output: "Accumulated output token count.",
    tokens_reasoning: "Accumulated reasoning token count.",
    tokens_cache_read: "Accumulated cache read token count.",
    tokens_cache_write: "Accumulated cache write token count.",
    revert: "Session revert state serialized as JSON text.",
    permission: "Session permission configuration serialized as JSON text.",
    prompt_profile: "Session prompt profile.",
    agent: "Selected session agent.",
    model: "Selected session model serialized as JSON text.",
    time_created: "Session creation time in epoch milliseconds.",
    time_updated: "Session last update time in epoch milliseconds.",
    time_compacting: "Session compaction time in epoch milliseconds.",
    time_archived: "Session archive time in epoch milliseconds.",
  },
  message: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Message identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    time_created: "Message creation time in epoch milliseconds.",
    time_updated: "Message last update time in epoch milliseconds.",
    data: "Message payload serialized as JSON text.",
  },
  part: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Message part identifier.",
    message_id: "Message identifier.",
    message_time_created: "Message creation time in epoch milliseconds.",
    session_id: "Session identifier.",
    time_created: "Message part creation time in epoch milliseconds.",
    time_updated: "Message part last update time in epoch milliseconds.",
    data: "Message part payload serialized as JSON text.",
  },
  session_message: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Session message identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    type: "Session message type.",
    seq: "Session message sequence number.",
    time_created: "Session message creation time in epoch milliseconds.",
    time_updated: "Session message last update time in epoch milliseconds.",
    data: "Session message payload serialized as JSON text.",
  },
  event: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Event identifier.",
    aggregate_id: "Aggregate identifier.",
    seq: "Aggregate sequence number.",
    type: "Event type.",
    data: "Event payload serialized as JSON text.",
    time: "Event time in epoch milliseconds.",
  },
  session_input: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    id: "Session input identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    prompt: "Prompt payload serialized as JSON text.",
    delivery: "Prompt delivery mode such as steer or queue.",
    admitted_seq: "Monotonic admission sequence number within the session.",
    promoted_seq: "Monotonic promotion sequence number within the session.",
    time_created: "Session input creation time in epoch milliseconds.",
  },
  session_context_epoch: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    baseline: "Context baseline serialized as JSON text.",
    snapshot: "Context snapshot serialized as JSON text.",
    baseline_seq: "Sequence number of the context baseline.",
  },
  todo: {
    app_id: "Tenant application identifier.",
    user_id: "Tenant user identifier.",
    session_id: "Session identifier.",
    session_time_created: "Session creation time in epoch milliseconds.",
    content: "Todo item content.",
    status: "Todo item status.",
    priority: "Todo item priority.",
    position: "Todo item position within the session list.",
    time_created: "Todo item creation time in epoch milliseconds.",
    time_updated: "Todo item last update time in epoch milliseconds.",
  },
}

function sqlLiteral(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

export interface Options {
  role?: string
  startYear?: number
  startMonth?: number
  months?: number
  completedAt?: number
}

export interface Partition {
  table: Table
  year: number
  month: number
  name: string
  timeFrom: number
  timeTo: number
}

const SHANGHAI_OFFSET = 8 * 3_600_000

export function monthStart(year: number, month: number) {
  return Date.UTC(year, month - 1, 1) - SHANGHAI_OFFSET
}

export function partitions(options: Options = {}): Partition[] {
  const prefix = PREFIX
  const startYear = options.startYear ?? START_YEAR
  const startMonth = options.startMonth ?? START_MONTH
  const months = options.months ?? PARTITION_MONTHS
  const result: Partition[] = []
  for (const table of Object.keys(PARTITIONED) as Table[]) {
    for (let index = 0; index < months; index++) {
      const total = startYear * 12 + (startMonth - 1) + index
      const year = Math.floor(total / 12)
      const month = (total % 12) + 1
      const next = month === 12 ? [year + 1, 1] : [year, month + 1]
      const base = `${prefix}${table}`
      result.push({
        table,
        year,
        month,
        name: `${base}_${year}_${String(month).padStart(2, "0")}`,
        timeFrom: monthStart(year, month),
        timeTo: monthStart(next[0], next[1]),
      })
    }
  }
  return result
}

export function generate(options: Options = {}) {
  const schema = SCHEMA
  const prefix = PREFIX
  const completedAt = options.completedAt ?? Date.now()
  const name = (table: string) => `${prefix}${table}`
  const qualified = (table: string) => `"${schema}"."${prefix}${table}"`
  const table = (logical: string) => qualified(logical)
  const index = (logical: string, suffix: string) => `"${prefix}${logical}_${suffix}"`
  const uniqueIndex = (logical: string, suffix: string) => `"uk_${prefix}${logical}_${suffix}"`
  const lines: string[] = []

  lines.push(`-- opencode PostgreSQL B2 schema, version ${SCHEMA_VERSION}`)
  lines.push(`-- Schema: ${SCHEMA}; all table names use the ${PREFIX} prefix.`)
  lines.push(`-- Generated by packages/core/script/pg-ddl.ts; execute manually as DBA.`)
  lines.push(`-- DDL followed by DML; execute statements in order.`)
  lines.push(`-- No CREATE EXTENSION, no DROP, no runtime DDL.`)
  lines.push("")

  lines.push("-- Non-partitioned tables")
  lines.push(`CREATE TABLE ${table("data_migration")} (
  name text NOT NULL,
  time_completed bigint NOT NULL,
  CONSTRAINT pk_${name("data_migration")} PRIMARY KEY (name)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("project")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  worktree text NOT NULL,
  vcs text,
  name text,
  icon_url text,
  icon_url_override text,
  icon_color text,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  time_initialized bigint,
  sandboxes text NOT NULL,
  commands text,
  CONSTRAINT pk_${name("project")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("project_directory")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  project_id text NOT NULL,
  directory text NOT NULL,
  type text,
  strategy text,
  time_created bigint NOT NULL,
  CONSTRAINT pk_${name("project_directory")} PRIMARY KEY (app_id, user_id, project_id, directory)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("workspace")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  type text NOT NULL,
  name text NOT NULL DEFAULT '',
  branch text,
  directory text,
  extra text,
  project_id text NOT NULL,
  time_used bigint NOT NULL,
  CONSTRAINT pk_${name("workspace")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("permission")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  project_id text NOT NULL,
  action text NOT NULL,
  resource text NOT NULL,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  CONSTRAINT pk_${name("permission")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("event_sequence")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  aggregate_id text NOT NULL,
  seq bigint NOT NULL,
  owner_id text,
  CONSTRAINT pk_${name("event_sequence")} PRIMARY KEY (app_id, user_id, aggregate_id)
);`)
  lines.push("")
  // ns_* tables reference session, so emit them after the partitioned session tables exist.
  const nsStart = lines.length
  lines.push("-- Multi-instance stateless coordination tables")
  lines.push(`CREATE TABLE ${table("ns_shared_cache")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  namespace text NOT NULL,
  cache_key text NOT NULL,
  scope_key text NOT NULL DEFAULT '',
  fingerprint text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  payload text NOT NULL,
  generation bigint NOT NULL DEFAULT 0,
  lock_owner text,
  lock_expires_at bigint,
  expires_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_shared_cache")} PRIMARY KEY (app_id, user_id, namespace, cache_key)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_session_execution_lease")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  owner_id text,
  lease_epoch bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'idle' CHECK (status IN ('idle','running','cancelling')),
  status_payload text,
  lease_expires_at bigint,
  heartbeat_at bigint,
  active_turn_id text,
  active_tool_call_id text,
  cancel_requested_at bigint,
  cancel_requested_epoch bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_session_execution_lease")} PRIMARY KEY (app_id, user_id, session_id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_permission_request")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  permission text NOT NULL,
  patterns text NOT NULL,
  metadata text,
  always text NOT NULL DEFAULT '[]',
  tool text,
  tool_call_id text,
  owner_id text,
  owner_lease_epoch bigint,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','rejected','corrected','cancelled','expired')),
  reply text,
  reply_message text,
  created_at bigint NOT NULL,
  responded_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_permission_request")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_session_question")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  questions text NOT NULL,
  tool text,
  tool_call_id text,
  owner_id text,
  owner_lease_epoch bigint,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','answered','rejected','cancelled','expired')),
  answers text,
  created_at bigint NOT NULL,
  responded_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_session_question")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_session_permission_grant")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  permission text NOT NULL,
  pattern text NOT NULL,
  grant_key text NOT NULL,
  action text NOT NULL CHECK (action IN ('allow','deny')),
  source_request_id text,
  created_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_session_permission_grant")} PRIMARY KEY (app_id, user_id, session_id, grant_key)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_session_tool_run")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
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
  result text,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_session_tool_run")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("ns_event_projection")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  projector_name text NOT NULL,
  aggregate_id text NOT NULL,
  last_seq bigint NOT NULL DEFAULT -1,
  owner_id text,
  lease_expires_at bigint,
  updated_at bigint NOT NULL,
  CONSTRAINT pk_${name("ns_event_projection")} PRIMARY KEY (app_id, user_id, projector_name, aggregate_id)
);`)
  lines.push("")
  const nsTables = lines.splice(nsStart)

  lines.push("-- Partitioned parent tables")
  lines.push(`CREATE TABLE ${table("session")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  project_id text NOT NULL,
  workspace_id text,
  parent_id text,
  slug text NOT NULL,
  directory text NOT NULL,
  path text,
  title text NOT NULL,
  version text NOT NULL,
  summary_additions bigint,
  summary_deletions bigint,
  summary_files bigint,
  summary_diffs text,
  metadata text,
  cost double precision NOT NULL DEFAULT 0,
  tokens_input bigint NOT NULL DEFAULT 0,
  tokens_output bigint NOT NULL DEFAULT 0,
  tokens_reasoning bigint NOT NULL DEFAULT 0,
  tokens_cache_read bigint NOT NULL DEFAULT 0,
  tokens_cache_write bigint NOT NULL DEFAULT 0,
  revert text,
  permission text,
  prompt_profile text,
  agent text,
  model text,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  time_compacting bigint,
  time_archived bigint,
  CONSTRAINT pk_${name("session")} PRIMARY KEY (app_id, user_id, id, time_created)
  -- Cross-table references are validated by the application; foreign keys are
  -- intentionally omitted for target platform DDL parser compatibility.
) PARTITION BY RANGE (time_created);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("message")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  data text NOT NULL,
  CONSTRAINT pk_${name("message")} PRIMARY KEY (app_id, user_id, id, time_created)
) PARTITION BY RANGE (time_created);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("part")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  message_id text NOT NULL,
  message_time_created bigint NOT NULL,
  session_id text NOT NULL,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  data text NOT NULL,
  CONSTRAINT pk_${name("part")} PRIMARY KEY (app_id, user_id, id, time_created)
) PARTITION BY RANGE (time_created);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("session_message")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  type text NOT NULL,
  seq bigint NOT NULL,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  data text NOT NULL,
  CONSTRAINT pk_${name("session_message")} PRIMARY KEY (app_id, user_id, id, time_created)
) PARTITION BY RANGE (time_created);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("event")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  aggregate_id text NOT NULL,
  seq bigint NOT NULL,
  type text NOT NULL,
  data text NOT NULL,
  time bigint NOT NULL,
  CONSTRAINT pk_${name("event")} PRIMARY KEY (app_id, user_id, id, time)
) PARTITION BY RANGE (time);`)
  lines.push("")

  lines.push("-- Tables referencing partitioned session")
  lines.push(`CREATE TABLE ${table("session_input")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  prompt text NOT NULL,
  delivery text NOT NULL,
  admitted_seq bigint NOT NULL,
  promoted_seq bigint,
  time_created bigint NOT NULL,
  CONSTRAINT pk_${name("session_input")} PRIMARY KEY (app_id, user_id, id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("session_context_epoch")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  baseline text NOT NULL,
  snapshot text NOT NULL,
  baseline_seq bigint NOT NULL,
  CONSTRAINT pk_${name("session_context_epoch")} PRIMARY KEY (app_id, user_id, session_id)
);`)
  lines.push("")
  lines.push(`CREATE TABLE ${table("todo")} (
  app_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  session_time_created bigint NOT NULL,
  content text NOT NULL,
  status text NOT NULL,
  priority text NOT NULL,
  position bigint NOT NULL,
  time_created bigint NOT NULL,
  time_updated bigint NOT NULL,
  CONSTRAINT pk_${name("todo")} PRIMARY KEY (app_id, user_id, session_id, position)
);`)
  lines.push("")
  lines.push(...nsTables)
  lines.push("")

  lines.push("-- Monthly RANGE partitions (Asia/Shanghai month boundaries in UTC epoch ms)")
  for (const partition of partitions(options)) {
    lines.push(
      `CREATE TABLE "${schema}"."${partition.name}" PARTITION OF ${table(partition.table)} FOR VALUES FROM (${partition.timeFrom}) TO (${partition.timeTo});`,
    )
  }
  lines.push("")

  lines.push("-- Table and column comments required by target platform rules")
  for (const logical of TABLES) {
    lines.push(`COMMENT ON TABLE ${qualified(logical)} IS ${sqlLiteral(TABLE_COMMENTS[logical])};`)
    for (const [column, comment] of Object.entries(COLUMN_COMMENTS[logical])) {
      lines.push(`COMMENT ON COLUMN ${qualified(logical)}."${column}" IS ${sqlLiteral(comment)};`)
    }
  }
  // rasesql rejects secondary index columns that already belong to the table primary key.
  lines.push("-- Indexes (primary-key columns are omitted; rasesql rejects reusing PK fields in secondary indexes)")
  lines.push(`CREATE INDEX ${index("session", "project_idx")} ON ${table("session")} (project_id, time_updated);`)
  lines.push(`CREATE INDEX ${index("session", "workspace_idx")} ON ${table("session")} (workspace_id, time_updated);`)
  lines.push(`CREATE INDEX ${index("session", "parent_idx")} ON ${table("session")} (parent_id, time_updated);`)
  lines.push(`CREATE INDEX ${index("session", "directory_idx")} ON ${table("session")} (directory, time_updated);`)
  lines.push(`CREATE INDEX ${index("session", "time_updated_idx")} ON ${table("session")} (time_updated);`)
  lines.push(`CREATE INDEX ${index("message", "session_time_created_id_idx")} ON ${table("message")} (session_id);`)
  lines.push(`CREATE INDEX ${index("part", "message_id_id_idx")} ON ${table("part")} (message_id, message_time_created);`)
  lines.push(`CREATE INDEX ${index("part", "session_id_time_created_id_idx")} ON ${table("part")} (session_id);`)
  lines.push(`CREATE INDEX ${index("session_message", "session_seq_idx")} ON ${table("session_message")} (session_id, seq);`)
  lines.push(`CREATE INDEX ${index("session_message", "session_type_seq_idx")} ON ${table("session_message")} (session_id, type, seq);`)
  lines.push(`CREATE INDEX ${index("event", "aggregate_seq_time_idx")} ON ${table("event")} (aggregate_id, seq);`)
  lines.push(`CREATE INDEX ${index("event", "aggregate_type_seq_idx")} ON ${table("event")} (aggregate_id, type, seq);`)
  lines.push(`CREATE UNIQUE INDEX ${uniqueIndex("session_input", "session_admitted_seq_idx")} ON ${table("session_input")} (session_id, admitted_seq);`)
  lines.push(`CREATE UNIQUE INDEX ${uniqueIndex("session_input", "session_promoted_seq_idx")} ON ${table("session_input")} (session_id, promoted_seq) WHERE promoted_seq IS NOT NULL;`)
  lines.push(`CREATE INDEX ${index("permission", "project_action_resource_idx")} ON ${table("permission")} (project_id, action, resource);`)
  lines.push(`CREATE INDEX ${index("workspace", "project_idx")} ON ${table("workspace")} (project_id);`)
  lines.push(`CREATE INDEX ${index("ns_shared_cache", "scope_idx")} ON ${table("ns_shared_cache")} (scope_key);`)
  lines.push(`CREATE INDEX ${index("ns_shared_cache", "expire_idx")} ON ${table("ns_shared_cache")} (expires_at) WHERE expires_at IS NOT NULL;`)
  lines.push(`CREATE INDEX ${index("ns_session_execution_lease", "expire_idx")} ON ${table("ns_session_execution_lease")} (lease_expires_at) WHERE owner_id IS NOT NULL;`)
  lines.push(`CREATE INDEX ${index("ns_permission_request", "pending_idx")} ON ${table("ns_permission_request")} (session_id, state);`)
  lines.push(`CREATE INDEX ${index("ns_session_question", "pending_idx")} ON ${table("ns_session_question")} (session_id, state);`)
  lines.push(`CREATE INDEX ${index("ns_session_tool_run", "session_state_idx")} ON ${table("ns_session_tool_run")} (session_id, state);`)
  lines.push(`CREATE INDEX ${index("ns_event_projection", "lease_idx")} ON ${table("ns_event_projection")} (lease_expires_at);`)
  lines.push("")

  lines.push("-- Privilege setup is managed outside this script; rasesql rejects privilege statements in the upload.")
  lines.push("")
  lines.push("")
  lines.push(generateDml(options))
  return lines.join("\n")
}

export function generateDml(options: Options = {}) {
  const completedAt = options.completedAt ?? Date.now()
  const table = (logical: string) => `"${SCHEMA}"."${PREFIX}${logical}"`
  return [
    `-- DML: opencode PostgreSQL B2 data, version ${SCHEMA_VERSION}`,
    `-- Appended after DDL; schema version marker read-only validated by opencode at startup`,
    `INSERT INTO ${table("data_migration")} (name, time_completed) VALUES ('${SCHEMA_VERSION}', ${completedAt}) ON CONFLICT (name) DO NOTHING;`,
    "",
  ].join("\n")
}
