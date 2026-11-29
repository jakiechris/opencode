import { Glob } from "@opencode-ai/core/util/glob"
import { ConfigPluginV1 } from "@opencode-ai/core/v1/config/plugin"
import { pathToFileURL } from "url"
import {
  INDEX_FILES,
  isPathPluginSpec,
  packageDeclaresEntrypoint,
  parsePluginSpecifier,
  resolvePathPluginTarget,
} from "@/plugin/shared"
import { Filesystem } from "@/util/filesystem"
import path from "path"

export type Scope = "global" | "local"

// Origin keeps the original config provenance attached to a spec.
// After multiple config files are merged, callers still need to know which file declared the plugin
// and whether it should behave like a global or project-local plugin.
export type Origin = {
  spec: ConfigPluginV1.Spec
  source: string
  scope: Scope
}

export async function load(dir: string) {
  const started = Date.now()
  const plugins: ConfigPluginV1.Spec[] = []

  const scanStarted = Date.now()
  const items = await Glob.scan("{plugin,plugins}/*", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
    include: "all",
  })
  // TEMP latency diagnostics: this glob runs per config directory and can hit a network filesystem.
  console.log(`[latency] config.plugin glob dir=${dir} entries=${items.length} ms=${Date.now() - scanStarted}`)

  for (const item of items) {
    const itemStarted = Date.now()
    const stat = await Filesystem.statAsync(item)
    if (!stat) continue

    if (!stat.isDirectory()) {
      if (/\.(ts|js)$/.test(item)) plugins.push(pathToFileURL(item).href)
      continue
    }

    // A folder is a plugin only when it declares an entrypoint: an index file, or a
    // package.json that resolves exports/main. Anything else (helpers, docs, tui-only
    // folders) is skipped so dropping unrelated folders here stays harmless.
    const index = await findIndex(item)
    if (index) {
      plugins.push(pathToFileURL(index).href)
      continue
    }
    if (await declaresPackageEntry(item)) plugins.push(pathToFileURL(item).href)
    console.log(`[latency] config.plugin item dir=${dir} item=${item} ms=${Date.now() - itemStarted}`)
  }

  console.log(`[latency] config.plugin done dir=${dir} plugins=${plugins.length} ms=${Date.now() - started}`)
  return plugins
}

async function findIndex(dir: string) {
  for (const name of INDEX_FILES) {
    const file = path.join(dir, name)
    if (await Filesystem.exists(file)) return file
  }
}

async function declaresPackageEntry(dir: string) {
  const file = path.join(dir, "package.json")
  if (!(await Filesystem.exists(file))) return false
  const json = await Filesystem.readJson<Record<string, unknown>>(file).catch(() => undefined)
  if (!json) return false
  return packageDeclaresEntrypoint(json)
}

export function pluginSpecifier(plugin: ConfigPluginV1.Spec): string {
  return Array.isArray(plugin) ? plugin[0] : plugin
}

export function pluginOptions(plugin: ConfigPluginV1.Spec): ConfigPluginV1.Options | undefined {
  return Array.isArray(plugin) ? plugin[1] : undefined
}

// Path-like specs are resolved relative to the config file that declared them so merges later on do not
// accidentally reinterpret `./plugin.ts` relative to some other directory.
export async function resolvePluginSpec(
  plugin: ConfigPluginV1.Spec,
  configFilepath: string,
): Promise<ConfigPluginV1.Spec> {
  const spec = pluginSpecifier(plugin)
  if (!isPathPluginSpec(spec)) return plugin

  const base = path.dirname(configFilepath)
  const file = (() => {
    if (spec.startsWith("file://")) return spec
    if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) return pathToFileURL(spec).href
    return pathToFileURL(path.resolve(base, spec)).href
  })()

  const resolved = await resolvePathPluginTarget(file).catch(() => file)

  if (Array.isArray(plugin)) return [resolved, plugin[1]]
  return resolved
}

// Dedupe on the load identity (package name for npm specs, exact file URL for local specs), but keep the
// full Origin so downstream code still knows which config file won and where follow-up writes should go.
export function deduplicatePluginOrigins(plugins: Origin[]): Origin[] {
  const seen = new Set<string>()
  const list: Origin[] = []

  for (const plugin of plugins.toReversed()) {
    const spec = pluginSpecifier(plugin.spec)
    const name = spec.startsWith("file://") ? spec : parsePluginSpecifier(spec).pkg
    if (seen.has(name)) continue
    seen.add(name)
    list.push(plugin)
  }

  return list.toReversed()
}

export * as ConfigPlugin from "./plugin"
