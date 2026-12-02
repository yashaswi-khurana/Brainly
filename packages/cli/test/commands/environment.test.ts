import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"

const MANIFEST = path.join(".opencode", "environment.json")

const manifest = {
  schemaVersion: 1,
  isolation: { provider: "sandbox", network: "restricted", filesystem: "sandbox" },
  toolchain: { runtime: "bun", packageManager: "bun" },
  commands: { build: "true", test: "true" },
}

async function project() {
  const directory = await tmpdir()
  await mkdir(path.join(directory.path, ".git"), { recursive: true })
  return directory
}

async function write(root: string, value: unknown) {
  const filepath = path.join(root, MANIFEST)
  await mkdir(path.dirname(filepath), { recursive: true })
  await writeFile(filepath, JSON.stringify(value, null, 2) + "\n")
  return filepath
}

async function read(root: string) {
  return JSON.parse(await readFile(path.join(root, MANIFEST), "utf8"))
}

async function cli(args: string[], options: { cwd: string; home: string }) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../../src/index.ts"), ...args], {
    cwd: options.cwd,
    env: isolatedEnv(options.home),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

test("show finds a manifest above the working directory and prints it", async () => {
  await using root = await project()
  await using home = await tmpdir()
  const filepath = await write(root.path, manifest)
  const nested = path.join(root.path, "packages", "app")
  await mkdir(nested, { recursive: true })

  const result = await cli(["environment", "show"], { cwd: nested, home: home.path })
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain(`Manifest: ${filepath}`)
  expect(result.stdout).toContain("Isolation: sandbox (restricted network, sandbox files)")
  expect(result.stdout).toContain("Toolchain: runtime bun, package manager bun")
  expect(result.stdout).toContain("  build: true")

  const json = await cli(["environment", "show", "--json"], { cwd: nested, home: home.path })
  expect(json.exitCode).toBe(0)
  expect(JSON.parse(json.stdout)).toEqual(manifest)
})

test("show exits 0 when no manifest exists", async () => {
  await using root = await project()
  await using home = await tmpdir()

  const result = await cli(["environment", "show"], { cwd: root.path, home: home.path })
  expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(result.stdout).toContain("No environment manifest found.")
})

test("show exits 1 for an invalid manifest", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await write(root.path, { schemaVersion: 2 })

  const result = await cli(["environment", "show"], { cwd: root.path, home: home.path })
  expect(result.exitCode).toBe(1)
  expect(result.stderr).toContain("Invalid environment manifest")
})

test("init detects the package manager, writes the manifest, and is idempotent", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await writeFile(path.join(root.path, "bun.lock"), "")

  const first = await cli(["environment", "init", "--json"], { cwd: root.path, home: home.path })
  expect(first.exitCode).toBe(0)
  const value = JSON.parse(first.stdout)
  expect(value).toMatchObject({
    schemaVersion: 1,
    isolation: { provider: "local", network: "open", filesystem: "location" },
    toolchain: { runtime: "bun", packageManager: "bun" },
    commands: { install: "bun install", build: "bun run build", test: "bun test" },
  })
  const filepath = path.join(root.path, MANIFEST)
  const text = await readFile(filepath, "utf8")
  expect(text).toBe(JSON.stringify(value, null, 2) + "\n")
  expect(await read(root.path)).toEqual(value)

  const second = await cli(["environment", "init", "--json"], { cwd: root.path, home: home.path })
  expect(second.exitCode).toBe(0)
  expect(await readFile(filepath, "utf8")).toBe(text)
})

test("init merges into an existing manifest unless forced", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await write(root.path, {
    schemaVersion: 1,
    isolation: { provider: "sandbox", network: "restricted", filesystem: "sandbox" },
    toolchain: { runtime: "deno" },
    commands: { build: "true" },
  })
  await writeFile(path.join(root.path, "pnpm-lock.yaml"), "")

  const merged = JSON.parse((await cli(["environment", "init", "--json"], { cwd: root.path, home: home.path })).stdout)
  expect(merged.isolation.provider).toBe("sandbox")
  expect(merged.toolchain).toEqual({ runtime: "deno", packageManager: "pnpm" })
  expect(merged.commands.build).toBe("true")
  expect(merged.commands.install).toBe("pnpm install")

  const forced = JSON.parse(
    (await cli(["environment", "init", "--force", "--json"], { cwd: root.path, home: home.path })).stdout,
  )
  expect(forced.isolation.provider).toBe("local")
  expect(forced.toolchain).toEqual({ runtime: "node", packageManager: "pnpm" })
  expect(forced.commands.build).toBe("pnpm run build")
})

test("verify records passing checks and exits 0", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await write(root.path, { ...manifest, commands: { build: "true", test: "true" } })

  const result = await cli(["environment", "verify", "--timeout", "5000"], { cwd: root.path, home: home.path })
  expect(result.exitCode).toBe(0)
  expect(result.stdout).toContain("PASS  build")
  expect(result.stdout).toContain("PASS  test")

  const saved = await read(root.path)
  expect(saved.bootstrap.checks).toHaveLength(2)
  expect(saved.bootstrap.checks.every((check: { ok: boolean }) => check.ok)).toBe(true)
  expect(saved.bootstrap.verifiedAt).toEqual(expect.any(Number))
})

test("verify records failures and exits 1", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await write(root.path, { ...manifest, commands: { build: "false", test: "true" } })

  const result = await cli(["environment", "verify", "--timeout", "5000"], { cwd: root.path, home: home.path })
  expect(result.exitCode).toBe(1)
  expect(result.stdout).toContain("FAIL  build")
  expect(result.stdout).toContain("PASS  test")

  const saved = await read(root.path)
  expect(saved.bootstrap.checks.map((check: { ok: boolean }) => check.ok)).toEqual([false, true])
  expect(saved.bootstrap.verifiedAt).toBeUndefined()
})

test("verify stops a command after the timeout", async () => {
  await using root = await project()
  await using home = await tmpdir()
  await write(root.path, { ...manifest, commands: { test: `"${process.execPath}" -e "setTimeout(() => {}, 5000)"` } })

  const result = await cli(["environment", "verify", "--timeout", "100"], { cwd: root.path, home: home.path })
  expect(result.exitCode).toBe(1)
  expect(result.stdout).toContain("FAIL  test")

  const saved = await read(root.path)
  expect(saved.bootstrap.checks[0].ok).toBe(false)
  expect(saved.bootstrap.checks[0].output).toContain("Timed out after 100ms")
})
