# 插件文件夹自动发现(plugins/<文件夹>/)

`.opencode/plugins/` 下放文件夹现在也会被自动发现。前提是文件夹自己声明了入口:有 index 文件,或者 `package.json` 里写了 `main` / `exports["./server"]`。

`opencode.json` 的 `plugin` 数组写路径这条老机制**照样能用,两者并存**,同时写也只加载一次(见下方"和 `opencode.json` 里写路径并存")。

## 改动前

`packages/opencode/src/config/plugin.ts` 的 `load()` 只扫一层文件:

```js
Glob.scan("{plugin,plugins}/*.{ts,js}", { cwd: dir, absolute: true, dot: true, symlink: true })
```

`plugins/good/index.ts` 是两层路径,匹配不到,文件夹被静默忽略。

## 改动后

同一个 `load()` 扫一层全部条目(`include: "all"` 让目录也进结果),再按下面的规则挑:

```
plugins/
├── top.ts                  ← 文件,*.ts / *.js → 插件
├── good/                   ← 有 index → 插件,入口 = 第一个 index
├── pkgfold/                ← 没有 index,但 package.json 声明了 main → 插件,按包规则解析
├── pkgonly/                ← package.json 只有 name → 跳过
├── tuionly/                ← 只有 tui.tsx → 跳过
└── helpers/                ← 只有 util.ts,没有 index → 跳过
```

## 完整规则(实测过)

| 放进 `plugins/` 的东西 | 算不算插件 | 从哪加载 / 为什么 |
|---|---|---|
| `top.ts`(单个 .ts 文件,内容是 `export default { id: "top", server: ... }`) | 算 | 直接加载 `top.ts` |
| `good/` 里只有 `index.ts` | 算 | 加载 `good/index.ts` |
| `both/` 里同时有 `index.ts` 和 `index.js` | 算 | 只加载 `both/index.ts`,`index.js` 被忽略 |
| `pkgfold/` 里是 `package.json {"name":"pkgfold","main":"./dist/index.js"}` + `dist/index.js` | 算 | 按 `main` 加载 `pkgfold/dist/index.js` |
| `pkgonly/` 里是 `package.json {"name":"pkgonly"}` + `main.js` | 不算 | `package.json` 没写入口,`main.js` 存在也不算,整个文件夹跳过 |
| `emptymain/` 里是 `package.json {"name":"emptymain","main":"   "}` | 不算 | `main` 是空白,等于没写 |
| `badjson/` 里是 `package.json` 内容 `{ this is not json` | 不算 | JSON 解析失败,跳过 |
| `dotexp/` 里是 `package.json {"name":"dotexp","exports":{".":"./main.js"}}` + `main.js` | 算 | 收进来后报错 `does not expose a server entrypoint`,因为 opencode 只认 `exports["./server"]` |
| `tuionly/` 里只有 `tui.tsx` | 不算 | 没有服务端入口,跳过 |
| `helpers/` 里只有 `util.ts`(放共享代码) | 不算 | 没有 index、没有 `package.json`,跳过 |
| `lib/` 里只有 `README.md` | 不算 | 跳过 |

一句话:**文件夹里要么有 `index.ts|tsx|js|mjs|cjs`,要么 `package.json` 里写了 `main`、`exports["./server"]`、`exports["./tui"]` 或 `exports["."]`,否则不认。**

### `exports` 是什么意思

`package.json` 的 `exports` 声明包对外提供哪些入口:

```json
{ "exports": { ".": "./main.js", "./server": "./dist/server.js" } }
```

- `"."` 是包本身,别人 `import "myplugin"` 时加载 `./main.js`
- `"./server"` 是子路径,别人 `import "myplugin/server"` 时加载 `./dist/server.js`

opencode 找服务端插件时只认 `./server`,没有才退到 `main`(`packages/opencode/src/plugin/shared.ts` 的 `resolvePackageEntrypoint`)。所以只写 `"."` 的包对 opencode 来说没有服务端入口,会报错。改成 `"./server"` 就好了。

## 改了哪两个文件

### 1. `packages/opencode/src/config/plugin.ts`

`load()` 改成:

```ts
export async function load(dir: string) {
  const plugins: ConfigPluginV1.Spec[] = []

  for (const item of await Glob.scan("{plugin,plugins}/*", {
    cwd: dir,
    absolute: true,
    dot: true,
    symlink: true,
    include: "all",
  })) {
    const stat = await Filesystem.statAsync(item)
    if (!stat) continue

    if (!stat.isDirectory()) {
      if (/\.(ts|js)$/.test(item)) plugins.push(pathToFileURL(item).href)
      continue
    }

    const index = await findIndex(item)
    if (index) {
      plugins.push(pathToFileURL(index).href)
      continue
    }
    if (await declaresPackageEntry(item)) plugins.push(pathToFileURL(item).href)
  }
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
```

发现出来的 spec 格式不变,还是 `file://` URL,所以下游 `mergePluginOrigins`、`deduplicatePluginOrigins`、`PluginLoader` 一行都不用改。

### 2. `packages/opencode/src/plugin/shared.ts`

```ts
export const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs"]

// Whether a package.json actually names an entrypoint. A package.json that only carries
// metadata (name, version, dependencies) must not turn its folder into a plugin.
export function packageDeclaresEntrypoint(json: Record<string, unknown>) {
  if (typeof json.main === "string" && json.main.trim()) return true
  const exports = json.exports
  if (!isRecord(exports)) return false
  return ["./server", "./tui", "."].some((key) => extractExportValue(exports[key]) !== undefined)
}
```

`INDEX_FILES` 原来就在这个文件里(私有),改成导出,和目录解析共用同一份顺序,保证"自动发现"和"配置里显式写文件夹"落到同一个入口文件。

## 为什么解析层不用改

文件夹 → index 这条链早就有,只是发现层从来没把文件夹送进来:

- `resolveDirectoryIndex(dir)` 按 `INDEX_FILES` 顺序找第一个存在的(`shared.ts`)
- `resolvePathPluginTarget()` 传目录时:有 `package.json` 返回目录 URL,否则返回 index 文件,两者都没有就抛 `Plugin directory ... is missing package.json or index file`
- `createPluginEntry` / `resolvePluginEntrypoint` 对文件 target 找不到 `package.json` 时,直接把该文件当入口
- `PluginLoader.load` 读入口文件时会把相对导入改写成绝对 `file://` 路径,所以文件夹里拆多个文件(`import "./helper"`)能正常工作
- 文件夹里 `import ... from "@opencode-ai/plugin"`:配置目录会后台 `npm install @opencode-ai/plugin` 到 `.opencode/node_modules`,从 `plugins/foo/` 往上找得到

## 实测

用一个临时目录摆上面 11 种情况,跑真实模块:

```ts
import { ConfigPlugin } from "/data/opencode/packages/opencode/src/config/plugin"
const list = await ConfigPlugin.load("/tmp/pdir/.opencode")
console.log(JSON.stringify(list, null, 2))
```

输出:

```json
[
  "file:///tmp/pdir/.opencode/plugins/good/index.ts",
  "file:///tmp/pdir/.opencode/plugins/dotexp",
  "file:///tmp/pdir/.opencode/plugins/top.ts",
  "file:///tmp/pdir/.opencode/plugins/pkgfold",
  "file:///tmp/pdir/.opencode/plugins/both/index.ts"
]
```

再把每个 spec 喂给 `PluginLoader.resolve(spec, "server")`:

```
good/index.ts => good/index.ts
dotexp        => {"ok":false,"stage":"missing", … "does not expose a server entrypoint"}
top.ts        => top.ts
pkgfold       => pkgfold/dist/index.js
both/index.ts => both/index.ts
```

## 和 `opencode.json` 里写路径并存

`opencode.json` 的 `plugin` 数组写路径这条机制**完全没有动**(`resolvePluginSpec` 一个字符没改),和自动发现并存,同时写也不会加载两次。

`resolvePluginSpec` 会把路径规范成和自动发现**同一个 `file://` URL**,所以 `deduplicatePluginOrigins` 能把两条来源合成一条:

| `opencode.json` 里写 | 解析成 | 与自动发现的关系 |
|---|---|---|
| `"./plugins/good"` | `file:///…/plugins/good/index.ts` | 同一个 URL,去重成一条,取 json 这条 |
| `"./plugins/pkgfold"` | `file:///…/plugins/pkgfold` | 同一个 URL,去重成一条,取 json 这条 |
| `"./plugins/top.ts"` | `file:///…/plugins/top.ts` | 同一个 URL,去重成一条 |
| `"./plugins/pkgfold/dist/index.js"` | `file:///…/plugins/pkgfold/dist/index.js` | 另一个 URL,会作为独立插件再加载一次(这是显式指定具体文件,属于预期) |

实测(自动发现 5 条 + json 里又写了 `./plugins/good` 和 `./plugins/pkgfold`):

```
合并去重后:
  file:///tmp/pdir/.opencode/plugins/dotexp          [auto]
  file:///tmp/pdir/.opencode/plugins/top.ts          [auto]
  file:///tmp/pdir/.opencode/plugins/both/index.ts   [auto]
  file:///tmp/pdir/.opencode/plugins/good/index.ts   [json]
  file:///tmp/pdir/.opencode/plugins/pkgfold         [json]
```

7 条输入 → 5 条,重复的两条按"后出现的胜"保留了 json 那条。所以:

- 想放在 `plugins/` 下自动生效 → 直接放文件夹
- 想把插件放在别的地方、或者显式控制顺序 → 继续在 `opencode.json` 写路径
- 两者都写 → 只会加载一次,`scope` 记为 json 那条来源

## 注意事项

1. **只认一层**。`plugins/a/index.ts` 可以,`plugins/a/b/index.ts` 不会被发现。要递归得把 pattern 改成 `{plugin,plugins}/**`,但那样 `plugins/foo/lib/bar.ts` 也会被当插件,得再加白名单。
2. **顺序**。目录和文件混在一起按路径排序,`deduplicatePluginOrigins` 去重时是"后出现的胜"。同一个目录里不要同时放 `foo.ts` 和 `foo/index.ts`——两者 URL 不同,会变成两个插件,导出同一个 `id` 就冲突。
3. **路径插件必须 `export id`**。文件夹插件也一样,`resolvePluginId` 对 `source === "file"` 强制要求,没有就报 `Path plugin ... must export id`。
4. **坏 JSON 的 package.json 静默跳过**,不会在日志里提示。

## 没改的部分

`packages/core/src/config/plugin/external.ts` 里还有一份同样的扫描(`{plugin,plugins}/*.{ts,js}`),那是新插件系统(V2,`define` / `Effect` 写法)的发现路径。这条路径后面是 `import(entrypoint)` 直连,不经过 `resolvePathPluginTarget`,不支持直接导入目录,所以文件夹支持要单独写。当前 `opencode serve` 用的 hook 插件系统走的是上面改的 V1 路径。
