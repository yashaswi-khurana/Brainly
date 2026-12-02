import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { Schema } from "effect"
import { Manifest } from "@opencode/schema/environment"

/** The manifest path relative to the project root. */
export const FILE = path.join(".opencode", "environment.json")

/** The order commands run and render in. */
export const ORDER = ["install", "build", "test", "lint", "typecheck", "dev"] as const

const decode = Schema.decodeUnknownSync(Manifest, { onExcessProperty: "ignore" })
const encode = Schema.encodeSync(Manifest)

const LOCKFILES: ReadonlyArray<readonly [string, string]> = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
]

const COMMANDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  bun: {
    install: "bun install",
    build: "bun run build",
    test: "bun test",
    lint: "bun run lint",
    typecheck: "bun run typecheck",
    dev: "bun run dev",
  },
  npm: {
    install: "npm install",
    build: "npm run build",
    test: "npm test",
    lint: "npm run lint",
    typecheck: "npm run typecheck",
    dev: "npm run dev",
  },
  pnpm: {
    install: "pnpm install",
    build: "pnpm run build",
    test: "pnpm test",
    lint: "pnpm run lint",
    typecheck: "pnpm run typecheck",
    dev: "pnpm run dev",
  },
  yarn: {
    install: "yarn install",
    build: "yarn build",
    test: "yarn test",
    lint: "yarn lint",
    typecheck: "yarn typecheck",
    dev: "yarn dev",
  },
}

export interface Project {
  /** The git root, or the starting directory when it is not in a repository. */
  readonly root: string
  /** The first manifest found between the starting directory and the root. */
  readonly manifestPath?: string
  /** The directory the search started in, which the manifest may live in. */
  readonly directory: string
}

export const manifestJSON = (manifest: Manifest) => JSON.stringify(encode(manifest), null, 2) + "\n"

export const manifestValue = (manifest: Manifest) => encode(manifest)

export const decodeManifest = (value: unknown) => decode(value)

export function summary(manifest: Manifest, filepath?: string) {
  const lines = [...(filepath === undefined ? [] : [`Manifest: ${filepath}`])]
  lines.push(
    `Isolation: ${manifest.isolation.provider} (${manifest.isolation.network} network, ${manifest.isolation.filesystem} files)`,
  )
  const toolchain = manifest.toolchain
  if (toolchain) {
    const runtime = toolchain.runtime === undefined ? [] : [`runtime ${toolchain.runtime}`]
    const manager = toolchain.packageManager === undefined ? [] : [`package manager ${toolchain.packageManager}`]
    lines.push(`Toolchain: ${[...runtime, ...manager].join(", ") || "none declared"}`)
  }
  const commands = commandEntries(manifest)
  lines.push(commands.length === 0 ? "Commands: none declared" : "Commands:")
  for (const [name, command] of commands) lines.push(`  ${name}: ${command}`)
  const bootstrap = manifest.bootstrap
  const verified = bootstrap !== undefined && bootstrap.checks.length > 0 && bootstrap.checks.every((check) => check.ok)
  lines.push(
    !verified
      ? "Bootstrap: not verified"
      : bootstrap.verifiedAt === undefined
        ? "Bootstrap: verified"
        : `Bootstrap: verified at ${new Date(bootstrap.verifiedAt).toISOString()}`,
  )
  return lines.join("\n") + "\n"
}

export function commandEntries(manifest: Manifest): ReadonlyArray<readonly [string, string]> {
  const commands = manifest.commands
  if (!commands) return []
  const entries = Object.entries(commands).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  return entries.toSorted(([left], [right]) => {
    const a = rank.get(left) ?? ORDER.length
    const b = rank.get(right) ?? ORDER.length
    if (a !== b) return a - b
    return left.localeCompare(right)
  })
}

const rank = new Map<string, number>(ORDER.map((name, index) => [name, index]))

/** Finds the git root and the nearest manifest between here and it. */
export async function findProject(start = process.cwd()): Promise<Project> {
  const directory = path.resolve(start)
  const root = await gitRoot(directory)
  let current = directory
  while (true) {
    const candidate = path.join(current, FILE)
    if (await isFile(candidate)) return { root, directory, manifestPath: candidate }
    if (current === root) return { root, directory }
    const parent = path.dirname(current)
    if (parent === current) return { root, directory }
    current = parent
  }
}

export async function readManifest(filepath: string): Promise<Manifest> {
  const text = await readFile(filepath, "utf8")
  try {
    return decode(JSON.parse(text))
  } catch (error) {
    throw new Error(`Invalid environment manifest at ${filepath}: ${message(error)}`)
  }
}

export async function writeManifest(filepath: string, manifest: Manifest) {
  const text = manifestJSON(manifest)
  await mkdir(path.dirname(filepath), { recursive: true })
  const temporary = filepath + ".tmp"
  await writeFile(temporary, text)
  await rename(temporary, filepath)
}

export interface Detection {
  readonly packageManager: string
  readonly runtime: string
  readonly lockfile?: string
}

export async function detect(root: string): Promise<Detection> {
  for (const [lockfile, packageManager] of LOCKFILES) {
    const filepath = path.join(root, lockfile)
    if (await isFile(filepath))
      return { packageManager, runtime: packageManager === "bun" ? "bun" : "node", lockfile: filepath }
  }
  return { packageManager: "npm", runtime: "node" }
}

export function detected(input: Detection): Manifest {
  return decode({
    schemaVersion: 1,
    isolation: { provider: "local", network: "open", filesystem: "location" },
    toolchain: { runtime: input.runtime, packageManager: input.packageManager },
    commands: COMMANDS[input.packageManager] ?? COMMANDS.npm,
  })
}

/** Fills missing fields from `next`, keeping every value the existing manifest already declares. */
export function merge(existing: Manifest, next: Manifest): Manifest {
  const current = encode(existing)
  const detected = encode(next)
  return decode({
    ...current,
    schemaVersion: 1,
    isolation: current.isolation,
    toolchain: { ...(detected.toolchain ?? {}), ...(current.toolchain ?? {}) },
    commands: { ...(detected.commands ?? {}), ...(current.commands ?? {}) },
  })
}

async function gitRoot(start: string) {
  let current = start
  while (true) {
    if (await exists(path.join(current, ".git"))) return current
    const parent = path.dirname(current)
    if (parent === current) return start
    current = parent
  }
}

async function exists(filepath: string) {
  return stat(filepath).then(
    () => true,
    () => false,
  )
}

async function isFile(filepath: string) {
  return stat(filepath).then(
    (info) => info.isFile(),
    () => false,
  )
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
