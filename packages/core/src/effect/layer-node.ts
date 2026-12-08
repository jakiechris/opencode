import { Effect, Layer } from "effect"

type RuntimeLayer = Layer.Layer<never, unknown, unknown>
type AnyNode = Node<unknown, unknown>
type NodeList = readonly [] | readonly [AnyNode, ...AnyNode[]]
type Output<Item> = [Item] extends [never] ? never : Item extends Node<infer A, unknown> ? A : never
type Error<Item> = [Item] extends [never] ? never : Item extends Node<unknown, infer E> ? E : never
type Missing<Required, Dependencies extends NodeList> = Exclude<Required, Output<Dependencies[number]>>
type CheckDependencies<Implementation extends Layer.Any, Dependencies extends NodeList> = [
  Missing<Layer.Services<Implementation>, Dependencies>,
] extends [never]
  ? unknown
  : { readonly "Missing dependencies": Missing<Layer.Services<Implementation>, Dependencies> }
declare const $OutputType: unique symbol
declare const $ErrorType: unique symbol

export type Node<A, E = never> = {
  readonly kind: "layer" | "group"
  readonly name?: string
  readonly implementation?: Layer.Any
  readonly dependencies: readonly AnyNode[]
  readonly [$OutputType]?: () => A
  readonly [$ErrorType]?: () => E
}

export function make<const Implementation extends Layer.Any, const Items extends NodeList>(
  implementation: Implementation,
  dependencies: Items & CheckDependencies<Implementation, NoInfer<Items>>,
  name?: string,
): Node<Layer.Success<Implementation>, Layer.Error<Implementation> | Error<Items[number]>> {
  return { kind: "layer", implementation: implementation as Layer.Any, dependencies, name }
}

export function group<const Items extends NodeList>(
  dependencies: Items,
  name?: string,
): Node<Output<Items[number]>, Error<Items[number]>> {
  return { kind: "group", dependencies, name }
}

export type Replacement<A = unknown> = {
  readonly source: Node<A, unknown>
  readonly replacement: Node<A, unknown>
}

type CheckReplacementErrors<SourceError, ReplacementError> = [Exclude<ReplacementError, SourceError>] extends [never]
  ? unknown
  : { readonly "New replacement errors": Exclude<ReplacementError, SourceError> }

export function replaceWithNode<A, E, E2>(
  source: Node<A, E>,
  replacement: Node<NoInfer<A>, E2> & CheckReplacementErrors<E, NoInfer<E2>>,
): Replacement<A> {
  return { source, replacement }
}

export function replace<A, E, E2>(
  source: Node<A, E>,
  replacement: Layer.Layer<NoInfer<A>, E2, never> & CheckReplacementErrors<E, NoInfer<E2>>,
): Replacement<A> {
  return { source, replacement: make(replacement as Layer.Layer<A, E2>, []) }
}

export function buildLayer<A, E>(node: Node<A, E>, options?: { readonly replacements?: readonly Replacement[] }) {
  const t0 = performance.now()
  const replacements = new Map(options?.replacements?.map((item) => [item.source, item.replacement]))
  const cache = new Map<AnyNode, RuntimeLayer>()
  const visiting = new Set<AnyNode>()
  const stack: AnyNode[] = []
  const ids = new Map<AnyNode, number>()
  const buildStart = performance.now()

  const withTiming = (n: AnyNode, layer: RuntimeLayer): RuntimeLayer => {
    const label = n.name
    if (!label) return layer
    return Layer.unwrap(
      Effect.gen(function* () {
        const elapsed = performance.now() - buildStart
        yield* Effect.logInfo(`[Module] ${label} building... (+${elapsed.toFixed(0)}ms)`)
        return layer
      }),
    ) as RuntimeLayer
  }

  const visit = (input: AnyNode): RuntimeLayer => {
    const node = replacements.get(input) ?? input
    // The cycle check has to precede the cache lookup: a node is cached only once it is
    // fully built, so a node reached again while still on the stack is a cycle, not a hit.
    if (visiting.has(node)) {
      const start = stack.indexOf(node)
      const cycle = [...stack.slice(start), node].map((item) => `${item.kind}#${ids.get(item)}`).join(" -> ")
      throw new Error(`Cycle detected in app graph: ${cycle}`)
    }
    const cached = cache.get(node)
    if (cached) return cached
    if (!ids.has(node)) ids.set(node, ids.size + 1)
    visiting.add(node)
    stack.push(node)
    try {
      const dependencies = node.dependencies.map(visit)
      const nonEmpty = dependencies as [RuntimeLayer, ...RuntimeLayer[]]
      const result =
        node.kind === "group"
          ? dependencies.length === 0
            ? Layer.empty
            : Layer.mergeAll(...nonEmpty)
          : dependencies.length === 0
            ? withTiming(node, node.implementation as RuntimeLayer)
            : withTiming(node, Layer.provide(node.implementation as RuntimeLayer, nonEmpty))
      cache.set(node, result)
      return result
    } finally {
      stack.pop()
      visiting.delete(node)
    }
  }

  const result = visit(node)
  const t1 = performance.now()
  if (node.name) {
    console.log(`[Module] ${node.name} graph built (${(t1 - t0).toFixed(0)}ms)`)
  }
  return result as unknown as Layer.Layer<A, E, never>
}

export * as LayerNode from "./layer-node"
