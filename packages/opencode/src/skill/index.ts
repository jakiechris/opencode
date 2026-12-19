import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer, Context, Option, Schema } from "effect"
import { NamedError } from "@opencode-ai/core/util/error"
import type { Agent } from "@/agent/agent"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Database } from "@opencode-ai/core/database/database"
import { PgTenant } from "@opencode-ai/core/database/pg-tenant"
import { InstanceState } from "@/effect/instance-state"
import { Global } from "@opencode-ai/core/global"
import { Permission } from "@/permission"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Config } from "@/config/config"
import { FrontmatterError } from "@opencode-ai/core/v1/config/error"
import { ConfigMarkdown } from "@/config/markdown"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Glob } from "@opencode-ai/core/util/glob"
import { Discovery } from "./discovery"
import { Warmup } from "@/project/warmup"
import { isRecord } from "@/util/record"

const CLAUDE_EXTERNAL_DIR = ".claude"
const AGENTS_EXTERNAL_DIR = ".agents"
// Only the documented layout is a skill: <root>/skills/<name>/SKILL.md (one
// level). Deeper layouts and vendored dependencies are not skill locations.
const EXTERNAL_SKILL_PATTERN = "skills/*/SKILL.md"
const OPENCODE_SKILL_PATTERN = "{skill,skills}/*/SKILL.md"
// For explicitly configured paths / pulled repos, accept either a skill
// directory itself or a directory of skills.
const SKILL_PATTERN = "{SKILL.md,*/SKILL.md}"
const SKILL_IGNORE = ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/.venv/**"]

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  location: Schema.String,
  content: Schema.String,
})
export type Info = Schema.Schema.Type<typeof Info>

const Issue = Schema.StructWithRest(
  Schema.Struct({
    message: Schema.String,
    path: Schema.Array(Schema.String),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
)

function isSkillFrontmatter(data: unknown): data is { name: string; description?: string } {
  return (
    isRecord(data) &&
    typeof data.name === "string" &&
    (data.description === undefined || typeof data.description === "string")
  )
}

export class InvalidError extends Schema.TaggedErrorClass<InvalidError>()("SkillInvalidError", {
  path: Schema.String,
  message: Schema.optional(Schema.String),
  issues: Schema.optional(Schema.Array(Issue)),
}) {}

export class NameMismatchError extends Schema.TaggedErrorClass<NameMismatchError>()("SkillNameMismatchError", {
  path: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
}) {}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Skill.NotFoundError", {
  name: Schema.String,
  available: Schema.Array(Schema.String),
}) {
  override get message() {
    return `Skill "${this.name}" not found. Available skills: ${this.available.join(", ") || "none"}`
  }
}

type State = {
  skills: Record<string, Info>
  dirs: Set<string>
}

type DiscoveryState = {
  matches: string[]
  dirs: string[]
}

type ScanState = {
  matches: Set<string>
  dirs: Set<string>
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly require: (name: string) => Effect.Effect<Info, NotFoundError>
  readonly all: () => Effect.Effect<Info[]>
  readonly dirs: () => Effect.Effect<string[]>
  readonly available: (agent?: Agent.Info) => Effect.Effect<Info[]>
}

// Parsing a SKILL.md depends only on the file, never on the instance directory.
// One fixed `.opencode` serves many session directories, so the first discovery
// of each file pays the parse and every other directory reuses it.
const parseCache = new Map<string, { mtimeMs: number; info?: Info }>()

const remember = Effect.fnUntraced(function* (state: State, match: string, info: Info) {
  if (state.skills[info.name]) {
    yield* Effect.logWarning("duplicate skill name", {
      name: info.name,
      existing: state.skills[info.name].location,
      duplicate: match,
    })
  }

  state.dirs.add(path.dirname(match))
  state.skills[info.name] = info
})

const add = Effect.fnUntraced(function* (
  state: State,
  match: string,
  events: EventV2Bridge.Service["Service"],
  fsys: FSUtil.Interface,
) {
  const stat = yield* fsys.stat(match).pipe(Effect.option)
  const mtimeMs = Option.isSome(stat) ? Option.getOrElse(stat.value.mtime, () => new Date(0)).getTime() : 0

  const cached = parseCache.get(match)
  if (cached?.mtimeMs === mtimeMs) {
    if (cached.info) yield* remember(state, match, cached.info)
    return
  }

  const info = yield* Effect.tryPromise({
    try: () => ConfigMarkdown.parse(match),
    catch: (err) => err,
  }).pipe(
    Effect.catch(
      Effect.fnUntraced(function* (err) {
        const message = FrontmatterError.isInstance(err) ? err.data.message : `Failed to parse skill ${match}`
        const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
        const tenant = yield* Effect.serviceOption(PgTenant.TenantContext)
        if (database?.storage !== "postgres" || Option.isSome(tenant)) {
          const { Session } = yield* Effect.promise(() => import("@/session/session"))
          yield* events.publish(Session.Event.Error, { error: new NamedError.Unknown({ message }).toObject() })
        }
        yield* Effect.logError("failed to load skill", { skill: match, error: err })
        return undefined
      }),
    ),
    Effect.map((md): Info | undefined =>
      md && isSkillFrontmatter(md.data)
        ? { name: md.data.name, description: md.data.description, location: match, content: md.content }
        : undefined,
    ),
  )

  parseCache.set(match, { mtimeMs, info })
  if (info) yield* remember(state, match, info)
})

// Scan results are shared across instances of the same directory tree. The key
// includes the watched skill roots' mtimes so adding/removing a skill rescans.
const scanCache = new Map<string, { mtimeMs: number; matches: string[] }>()

function watchRoots(root: string, pattern: string) {
  if (pattern.startsWith("{skill,skills}")) return [path.join(root, "skill"), path.join(root, "skills")]
  if (pattern.startsWith("skills/")) return [path.join(root, "skills")]
  return [root]
}

const scan = Effect.fnUntraced(function* (
  state: ScanState,
  fsys: FSUtil.Interface,
  root: string,
  pattern: string,
  opts?: { dot?: boolean; scope?: string },
) {
  const stats = yield* Effect.forEach(watchRoots(root, pattern), (item) => fsys.stat(item).pipe(Effect.option), {
    concurrency: "unbounded",
  })
  const mtimeMs = stats.reduce((latest, stat) => {
    if (Option.isNone(stat)) return latest
    return Math.max(latest, Option.getOrElse(stat.value.mtime, () => new Date(0)).getTime())
  }, 0)
  const key = `${root}\n${pattern}\n${opts?.dot ? "dot" : ""}`
  const cached = scanCache.get(key)
  let matches: string[]
  if (cached && cached.mtimeMs === mtimeMs) {
    matches = cached.matches
  } else {
    matches = yield* Effect.tryPromise({
      try: () =>
        Glob.scan(pattern, {
          cwd: root,
          absolute: true,
          include: "file",
          symlink: false,
          ignore: SKILL_IGNORE,
          dot: opts?.dot,
        }),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) => {
        if (!opts?.scope) return Effect.die(error)
        return Effect.logError(`failed to scan ${opts.scope} skills`, { dir: root, error: error }).pipe(
          Effect.as([] as string[]),
        )
      }),
    )
    scanCache.set(key, { mtimeMs, matches })
  }

  for (const match of matches) {
    state.matches.add(match)
    state.dirs.add(path.dirname(match))
  }
})

const discoverSkills = Effect.fnUntraced(function* (
  config: Config.Interface,
  discovery: Discovery.Interface,
  fsys: FSUtil.Interface,
  global: Global.Interface,
  disableExternalSkills: boolean,
  disableClaudeCodeSkills: boolean,
  directory: string,
  worktree: string,
) {
  const state: ScanState = { matches: new Set(), dirs: new Set() }

  const externalDirs: string[] = []
  if (!disableExternalSkills) {
    if (!disableClaudeCodeSkills) externalDirs.push(CLAUDE_EXTERNAL_DIR)
    externalDirs.push(AGENTS_EXTERNAL_DIR)

    for (const dir of externalDirs) {
      const root = path.join(global.home, dir)
      if (!(yield* fsys.isDir(root))) continue
      yield* scan(state, fsys, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "global" })
    }

    const upDirs = yield* fsys
      .up({ targets: externalDirs, start: directory, stop: worktree })
      .pipe(Effect.catch(() => Effect.succeed([] as string[])))

    for (const root of upDirs) {
      yield* scan(state, fsys, root, EXTERNAL_SKILL_PATTERN, { dot: true, scope: "project" })
    }
  }

  const configDirs = yield* config.directories()
  for (const dir of configDirs) {
    yield* scan(state, fsys, dir, OPENCODE_SKILL_PATTERN)
  }

  const cfg = yield* config.get()
  for (const item of cfg.skills?.paths ?? []) {
    const expanded = item.startsWith("~/") ? path.join(global.home, item.slice(2)) : item
    const dir = path.isAbsolute(expanded) ? expanded : path.join(directory, expanded)
    if (!(yield* fsys.isDir(dir))) {
      yield* Effect.logWarning("skill path not found", { path: dir })
      continue
    }

    yield* scan(state, fsys, dir, SKILL_PATTERN)
  }

  for (const url of cfg.skills?.urls ?? []) {
    const pulledDirs = yield* discovery.pull(url)
    for (const dir of pulledDirs) {
      yield* scan(state, fsys, dir, SKILL_PATTERN)
    }
  }

  return {
    matches: Array.from(state.matches),
    dirs: Array.from(state.dirs),
  }
})

const loadSkills = Effect.fnUntraced(function* (
  state: State,
  discovered: DiscoveryState,
  events: EventV2Bridge.Service["Service"],
  fsys: FSUtil.Interface,
) {
  yield* Effect.forEach(discovered.matches, (match) => add(state, match, events, fsys), {
    concurrency: "unbounded",
    discard: true,
  })

  const skillNames = Object.keys(state.skills).sort()
  yield* Effect.logInfo("init", { count: skillNames.length, names: skillNames.join(", ") })
})

export class Service extends Context.Service<Service, Interface>()("@opencode/Skill") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const discovery = yield* Discovery.Service
    const config = yield* Config.Service
    const events = yield* EventV2Bridge.Service
    const fsys = yield* FSUtil.Service
    const global = yield* Global.Service
    const flags = yield* RuntimeFlags.Service
    const discovered = yield* InstanceState.make(
      Effect.fn("Skill.discovery")(function* (ctx) {
        return yield* Warmup.get("skill.discovery", ctx, () => discoverSkills(
          config,
          discovery,
          fsys,
          global,
          flags.disableExternalSkills,
          flags.disableClaudeCodeSkills,
          ctx.directory,
          ctx.worktree,
        ))
      }),
    )
    const state = yield* InstanceState.make(
      Effect.fn("Skill.state")(function* (ctx) {
        return yield* Warmup.get("skill.state", ctx, () =>
          Effect.gen(function* () {
            const s: State = { skills: {}, dirs: new Set() }
            yield* loadSkills(s, yield* InstanceState.get(discovered), events, fsys)
            return s
          }),
        )
      }),
    )

    const get = Effect.fn("Skill.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      return s.skills[name]
    })

    const require = Effect.fn("Skill.require")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      const info = s.skills[name]
      if (info) return info
      return yield* new NotFoundError({ name, available: Object.keys(s.skills).toSorted() })
    })

    const all = Effect.fn("Skill.all")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.values(s.skills)
    })

    const dirs = Effect.fn("Skill.dirs")(function* () {
      return (yield* InstanceState.get(discovered)).dirs
    })

    const available = Effect.fn("Skill.available")(function* (agent?: Agent.Info) {
      const s = yield* InstanceState.get(state)
      const list = Object.values(s.skills).toSorted((a, b) => a.name.localeCompare(b.name))
      if (!agent) return list
      return list.filter((skill) => Permission.evaluate("skill", skill.name, agent.permission).action !== "deny")
    })

    return Service.of({ get, require, all, dirs, available })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Discovery.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(EventV2Bridge.defaultLayer),
  Layer.provide(FSUtil.defaultLayer),
  Layer.provide(Global.layer),
  Layer.provide(RuntimeFlags.defaultLayer),
)

export function fmt(list: Info[], opts: { verbose: boolean }) {
  const described = list.filter((skill) => skill.description !== undefined)
  if (described.length === 0) return "No skills are currently available."
  if (opts.verbose) {
    return [
      "<available_skills>",
      ...described
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .flatMap((skill) => [
          "  <skill>",
          `    <name>${skill.name}</name>`,
          `    <description>${skill.description}</description>`,
          `    <location>${pathToFileURL(skill.location).href}</location>`,
          "  </skill>",
        ]),
      "</available_skills>",
    ].join("\n")
  }

  return [
    "## Available Skills",
    ...described
      .toSorted((a, b) => a.name.localeCompare(b.name))
      .map((skill) => `- **${skill.name}**: ${skill.description}`),
  ].join("\n")
}

export const node = LayerNode.make(layer, [
  Discovery.node,
  Config.node,
  EventV2Bridge.node,
  FSUtil.node,
  Global.node,
  RuntimeFlags.node,
])

export * as Skill from "."
