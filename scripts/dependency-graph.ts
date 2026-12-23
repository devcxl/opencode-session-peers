/**
 * Generates and checks the package dependency graph document.
 *
 * The repository publishes one npm package. For layering, a "package" is one
 * logical source package below `src/` (a directory or a top-level module), and
 * the two root entry files are the `entry` package. Every production source
 * file belongs to exactly one package, every package has one layer, and every
 * cross-package import must point from a higher layer to a strictly lower one.
 *
 * Run `bun run graph` to regenerate `docs/package-dependency-graph.md`, and
 * `bun run graph:check` to fail on an inversion, a cycle, an unmapped file, or
 * a stale document. `test/dependency-graph.test.ts` runs the same checks.
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"

export const ROOT = resolve(import.meta.dir, "..")
export const DOCUMENT_PATH = join(ROOT, "docs", "package-dependency-graph.md")

export interface PackageDefinition {
  readonly name: string
  readonly layer: number
  readonly paths: readonly string[]
  readonly responsibility: string
}

/**
 * L0 is the bottom (pure rules) and L7 is the top (the root package entries).
 * A package may only import packages on lower layers. Update this table when a
 * package is added, moved, or deliberately re-layered, then run `bun run graph`.
 */
export const PACKAGES: readonly PackageDefinition[] = [
  {
    name: "domain",
    layer: 0,
    paths: ["src/domain/"],
    responsibility: "Pure domain rules, types, validation and formatting; no host access.",
  },
  {
    name: "config",
    layer: 1,
    paths: ["src/config.ts"],
    responsibility: "Plugin option parsing, validation, defaults and fail-closed policy.",
  },
  {
    name: "rpc",
    layer: 1,
    paths: ["src/rpc.ts"],
    responsibility: "Versioned public RPC contract and payload reader shared with the TUI half.",
  },
  {
    name: "host",
    layer: 2,
    paths: ["src/host/"],
    responsibility: "The only adapters that read the opencode plugin context, server and TUI.",
  },
  {
    name: "ask",
    layer: 3,
    paths: ["src/ask/"],
    responsibility: "The cross-process ask/reply handshake over plugin storage.",
  },
  {
    name: "peers",
    layer: 3,
    paths: ["src/peers/"],
    responsibility: "Roster publication, discovery, scope filtering and stale-record reclamation.",
  },
  {
    name: "skill",
    layer: 3,
    paths: ["src/skill.ts"],
    responsibility: "Model-facing skill text and its declarations.",
  },
  {
    name: "actions",
    layer: 4,
    paths: ["src/actions/"],
    responsibility: "One application action per peers tool action, returning text plus details.",
  },
  {
    name: "surface",
    layer: 4,
    paths: ["src/surface.ts"],
    responsibility: "Projects the roster service into the public RPC payload.",
  },
  {
    name: "tui",
    layer: 4,
    paths: ["src/tui/"],
    responsibility: "The TUI presentation half: feed, pure view model, dialog and TUI wiring.",
  },
  {
    name: "tool",
    layer: 5,
    paths: ["src/tool.ts"],
    responsibility: "Registers the single peers tool and dispatches its action enum.",
  },
  {
    name: "server",
    layer: 6,
    paths: ["src/index.ts"],
    responsibility: "Server plugin wiring: config, host, roster, RPC, skills and tool registration.",
  },
  {
    name: "entry",
    layer: 7,
    paths: ["index.ts", "tui.tsx"],
    responsibility: "Directory-import package entrypoints re-exporting the server and TUI wiring.",
  },
]

const LAYER_NAMES: Readonly<Record<number, string>> = {
  0: "Domain rules",
  1: "Contracts and configuration",
  2: "Host adapters",
  3: "Capabilities",
  4: "Application and view",
  5: "Tool orchestration",
  6: "Server wiring",
  7: "Package entrypoints",
}

export interface PackageEdge {
  readonly from: string
  readonly to: string
  readonly fromLayer: number
  readonly toLayer: number
}

export interface FileDependency {
  readonly from: string
  readonly to: string
  readonly fromPackage: string
  readonly toPackage: string
}

export interface GraphAnalysis {
  readonly root: string
  readonly files: readonly string[]
  readonly packages: readonly PackageDefinition[]
  readonly packageFiles: ReadonlyMap<string, readonly string[]>
  readonly packageDependencies: ReadonlyMap<string, readonly string[]>
  readonly packageEdges: readonly PackageEdge[]
  readonly fileDependencies: readonly FileDependency[]
  readonly packageCycles: readonly (readonly string[])[]
  readonly fileCycles: readonly (readonly string[])[]
  readonly violations: readonly string[]
}

function walkSourceFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return walkSourceFiles(path)
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [path] : []
  })
}

function productionFiles(root: string): string[] {
  const files = [
    ...walkSourceFiles(join(root, "src")),
    join(root, "index.ts"),
    join(root, "tui.tsx"),
  ].filter((path) => existsSync(path))
  return files.map((path) => toRepoPath(root, path)).sort()
}

function toRepoPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/")
}

function matchesPath(repoPath: string, pattern: string): boolean {
  return pattern.endsWith("/") ? repoPath.startsWith(pattern) : repoPath === pattern
}

/** Import specifiers from static imports, re-exports, side-effect imports and dynamic imports. */
function importSpecifiers(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
  const specifiers = new Set<string>()
  const pattern = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g
  for (const match of withoutComments.matchAll(pattern)) {
    if (match[1] !== undefined) specifiers.add(match[1])
  }
  return [...specifiers].sort()
}

function findCycles(
  nodes: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0
  const indices = new Map<string, number>()
  const lowLinks = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const cycles: string[][] = []

  const visit = (node: string): void => {
    indices.set(node, nextIndex)
    lowLinks.set(node, nextIndex)
    nextIndex += 1
    stack.push(node)
    onStack.add(node)

    for (const neighbour of adjacency.get(node) ?? []) {
      if (!indices.has(neighbour)) {
        visit(neighbour)
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(neighbour)!))
      } else if (onStack.has(neighbour)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(neighbour)!))
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return
    const component: string[] = []
    for (;;) {
      const member = stack.pop()!
      onStack.delete(member)
      component.push(member)
      if (member === node) break
    }
    const selfLoop = component.length === 1 && (adjacency.get(node) ?? []).includes(node)
    if (component.length > 1 || selfLoop) cycles.push(component.sort())
  }

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) visit(node)
  }
  return cycles.sort((a, b) => a.join("\0").localeCompare(b.join("\0")))
}

export function analyzeDependencyGraph(root: string = ROOT): GraphAnalysis {
  const violations: string[] = []
  const files = productionFiles(root)
  const packageByName = new Map<string, PackageDefinition>()
  const filePackage = new Map<string, string>()
  const packageFiles = new Map<string, string[]>(PACKAGES.map((item) => [item.name, []]))
  const packageDependencies = new Map<string, Set<string>>(
    PACKAGES.map((item) => [item.name, new Set<string>()]),
  )
  const fileAdjacency = new Map<string, string[]>(files.map((file) => [file, []]))
  const fileDependencies: FileDependency[] = []

  for (const item of PACKAGES) {
    if (!Number.isInteger(item.layer) || item.layer < 0) {
      violations.push(`package "${item.name}" has an invalid layer: ${String(item.layer)}`)
    }
    if (packageByName.has(item.name)) {
      violations.push(`package "${item.name}" is declared more than once`)
    }
    packageByName.set(item.name, item)
  }

  for (const file of files) {
    const matches = PACKAGES.filter((item) => item.paths.some((pattern) => matchesPath(file, pattern)))
    if (matches.length === 0) {
      violations.push(`source file "${file}" does not belong to any package`)
      continue
    }
    if (matches.length > 1) {
      violations.push(
        `source file "${file}" belongs to multiple packages: ${matches.map((item) => item.name).join(", ")}`,
      )
      continue
    }
    const match = matches[0]!
    filePackage.set(file, match.name)
    packageFiles.get(match.name)!.push(file)
  }

  for (const item of PACKAGES) {
    if (packageFiles.get(item.name)!.length === 0) {
      violations.push(`package "${item.name}" matches no production source file`)
    }
  }

  for (const file of files) {
    const fromPackage = filePackage.get(file)
    if (fromPackage === undefined) continue
    const source = readFileSync(join(root, file), "utf8")
    for (const specifier of importSpecifiers(source)) {
      if (!specifier.startsWith(".")) continue
      const target = toRepoPath(root, resolve(root, dirname(file), specifier))
      if (!fileAdjacency.has(target)) {
        violations.push(`source file "${file}" imports unresolved relative path "${specifier}"`)
        continue
      }
      const toPackage = filePackage.get(target)
      if (toPackage === undefined) continue
      fileAdjacency.get(file)!.push(target)
      fileDependencies.push({ from: file, to: target, fromPackage, toPackage })
      if (fromPackage !== toPackage) packageDependencies.get(fromPackage)!.add(toPackage)
    }
  }

  for (const file of fileAdjacency.keys()) fileAdjacency.get(file)!.sort()

  const packageEdges: PackageEdge[] = []
  for (const from of PACKAGES) {
    const dependencies = [...(packageDependencies.get(from.name) ?? [])].sort((a, b) => {
      const byLayer = packageByName.get(b)!.layer - packageByName.get(a)!.layer
      return byLayer !== 0 ? byLayer : a.localeCompare(b)
    })
    for (const toName of dependencies) {
      const to = packageByName.get(toName)!
      const edge: PackageEdge = {
        from: from.name,
        to: to.name,
        fromLayer: from.layer,
        toLayer: to.layer,
      }
      packageEdges.push(edge)
      if (from.layer < to.layer) {
        violations.push(
          `upward dependency: ${from.name} (L${from.layer}) -> ${to.name} (L${to.layer})`,
        )
      } else if (from.layer === to.layer) {
        violations.push(
          `same-layer dependency: ${from.name} (L${from.layer}) -> ${to.name} (L${to.layer})`,
        )
      }
    }
  }
  packageEdges.sort((a, b) => {
    return (
      b.fromLayer - a.fromLayer ||
      a.from.localeCompare(b.from) ||
      b.toLayer - a.toLayer ||
      a.to.localeCompare(b.to)
    )
  })

  const packageAdjacency = new Map<string, string[]>(
    PACKAGES.map((item) => [item.name, [...(packageDependencies.get(item.name) ?? [])].sort()]),
  )
  const packageCycles = findCycles(
    PACKAGES.map((item) => item.name),
    packageAdjacency,
  )
  const fileCycles = findCycles(files, fileAdjacency)
  for (const cycle of packageCycles) {
    violations.push(`package cycle: ${cycle.join(" -> ")}`)
  }
  for (const cycle of fileCycles) {
    violations.push(`file cycle: ${cycle.join(" -> ")}`)
  }

  return {
    root,
    files,
    packages: PACKAGES,
    packageFiles,
    packageDependencies: new Map(
      [...packageDependencies].map(([name, dependencies]) => [
        name,
        [...dependencies].sort((a, b) => a.localeCompare(b)),
      ]),
    ),
    packageEdges,
    fileDependencies,
    packageCycles,
    fileCycles,
    violations,
  }
}

function directDevDependencies(root: string): string[] {
  const manifestPath = join(root, "package.json")
  if (!existsSync(manifestPath)) return []
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    devDependencies?: Record<string, string>
  }
  return Object.keys(manifest.devDependencies ?? {}).sort()
}

function mermaidLabel(text: string): string {
  return text.replaceAll('"', "'")
}

export function renderDependencyGraphDocument(analysis: GraphAnalysis): string {
  const packageByName = new Map(analysis.packages.map((item) => [item.name, item]))
  const packagesByLayer = new Map<number, PackageDefinition[]>()
  for (const item of analysis.packages) {
    packagesByLayer.set(item.layer, [...(packagesByLayer.get(item.layer) ?? []), item])
  }
  const layers = [...packagesByLayer.keys()].sort((a, b) => b - a)
  for (const layer of layers) {
    packagesByLayer.get(layer)!.sort((a, b) => a.name.localeCompare(b.name))
  }

  const lines: string[] = [
    "<!-- Generated by scripts/dependency-graph.ts. Do not edit by hand; run `bun run graph`. -->",
    "",
    "# Package dependency graph and layers",
    "",
    "This document is generated from the actual imports in `src/` and the two root package entry",
    "files by `scripts/dependency-graph.ts`. The repository publishes one npm package; in this",
    "document a **package** is a logical source package (a directory or a top-level module) used as",
    "the unit of layering. Every production source file belongs to exactly one package; tests and",
    "the development scripts are outside this production graph.",
    "",
    "## Layering rule",
    "",
    "- Layer numbers grow toward the caller: **L0 is the bottom** and **L7 is the top**.",
    "- Every package occupies exactly one layer in the table below.",
    "- A cross-package import is valid only when it goes from a higher layer to a strictly lower",
    "  layer. Upward and same-layer dependencies between different packages are rejected.",
    "- Imports inside one package are internal and are not inter-package edges.",
    "- The full file dependency graph and the package dependency graph must both be acyclic.",
    "- External imports (`node:*`, `@opencode/*`, `@opentui/*`, `solid-js`) are outside this",
    "  internal package graph; the npm boundary is described at the end of this document.",
    "",
    "Run `bun run graph` to regenerate this file and `bun run graph:check` to validate the graph",
    "and detect a stale document. `test/dependency-graph.test.ts` enforces the same rules in CI.",
    "",
    "## Layers and packages",
    "",
    "| Layer | Package | Source paths | Responsibility |",
    "| ---: | --- | --- | --- |",
  ]

  for (const layer of layers) {
    for (const item of packagesByLayer.get(layer)!) {
      const paths = item.paths.map((path) => `\`${path}\``).join(", ")
      lines.push(`| L${layer} | \`${item.name}\` | ${paths} | ${item.responsibility} |`)
    }
  }

  lines.push("", "## Dependency graph", "", "```mermaid", "flowchart TB")
  for (const layer of layers) {
    const name = LAYER_NAMES[layer] ?? `Layer ${layer}`
    lines.push(`  subgraph L${layer}["L${layer} · ${mermaidLabel(name)}"]`)
    for (const item of packagesByLayer.get(layer)!) lines.push(`    ${item.name}["${item.name}"]`)
    lines.push("  end")
  }
  for (const edge of analysis.packageEdges) lines.push(`  ${edge.from} --> ${edge.to}`)
  lines.push("```", "")

  lines.push(
    "## Package dependencies",
    "",
    "| Package | Layer | Direct dependencies (target layer) |",
    "| --- | ---: | --- |",
  )
  for (const layer of layers) {
    for (const item of packagesByLayer.get(layer)!) {
      const dependencies = analysis.packageDependencies.get(item.name) ?? []
      const rendered =
        dependencies.length === 0
          ? "—"
          : dependencies
              .map((target) => {
                const targetLayer = packageByName.get(target)?.layer
                return `\`${target}\` (L${String(targetLayer)})`
              })
              .join(", ")
      lines.push(`| \`${item.name}\` | L${item.layer} | ${rendered} |`)
    }
  }

  const upward = analysis.violations.filter((violation) => violation.startsWith("upward dependency:"))
  const sameLayer = analysis.violations.filter((violation) =>
    violation.startsWith("same-layer dependency:"),
  )
  lines.push(
    "",
    "## Validation summary",
    "",
    `- Production source files mapped: ${analysis.files.length}`,
    `- Logical packages: ${analysis.packages.length}`,
    `- Inter-package dependency edges: ${analysis.packageEdges.length}`,
    `- File-level dependency edges: ${analysis.fileDependencies.length}`,
    `- Upward dependencies: ${upward.length}`,
    `- Same-layer cross-package dependencies: ${sameLayer.length}`,
    `- Package cycles: ${analysis.packageCycles.length}`,
    `- File-level cycles: ${analysis.fileCycles.length}`,
    `- Result: ${analysis.violations.length === 0 ? "PASS" : "FAIL"}`,
  )

  if (analysis.violations.length > 0) {
    lines.push("", "### Violations", "")
    for (const violation of analysis.violations) lines.push(`- ${violation}`)
  }

  const devDependencies = directDevDependencies(analysis.root)
  lines.push(
    "",
    "## npm package boundary",
    "",
    "`package.json` declares no runtime `dependencies`. Its direct `devDependencies` are:",
    "",
    ...(devDependencies.length === 0
      ? ["- none"]
      : devDependencies.map((dependency) => `- \`${dependency}\``)),
    "",
    "These external packages support building, host types and the TUI; they are not part of the",
    "internal package layers above.",
    "",
  )

  return lines.join("\n")
}

export function checkDependencyGraph(
  root: string = ROOT,
  documentPath: string = DOCUMENT_PATH,
): GraphAnalysis {
  const analysis = analyzeDependencyGraph(root)
  const current = existsSync(documentPath) ? readFileSync(documentPath, "utf8") : undefined
  const expected = renderDependencyGraphDocument(analysis)
  if (current === expected) return analysis
  return {
    ...analysis,
    violations: [
      ...analysis.violations,
      `${toRepoPath(root, documentPath)} is stale; run \`bun run graph\``,
    ],
  }
}

if (import.meta.main) {
  const checkOnly = process.argv.includes("--check")
  const analysis = checkOnly ? checkDependencyGraph() : analyzeDependencyGraph()

  if (!checkOnly) {
    writeFileSync(DOCUMENT_PATH, renderDependencyGraphDocument(analysis))
    console.log(
      `wrote ${toRepoPath(ROOT, DOCUMENT_PATH)} (${analysis.packages.length} packages, ${analysis.packageEdges.length} edges)`,
    )
  }

  if (analysis.violations.length > 0) {
    const label = checkOnly ? "dependency graph check failed" : "dependency graph has violations"
    console.error(`${label}:`)
    for (const violation of analysis.violations) console.error(`  - ${violation}`)
    process.exitCode = 1
  } else {
    console.log(
      `dependency graph OK: ${analysis.files.length} files, ${analysis.packages.length} packages, ${analysis.packageEdges.length} edges, 0 inversions, 0 cycles`,
    )
  }
}
