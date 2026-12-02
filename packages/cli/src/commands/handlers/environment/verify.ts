import { spawn } from "node:child_process"
import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { commandEntries, decodeManifest, findProject, manifestValue, readManifest, writeManifest } from "./common"

interface Result {
  readonly ok: boolean
  readonly durationMs: number
  readonly output: string
}

export default Runtime.handler(
  Commands.commands.environment.commands.verify,
  Effect.fn("cli.environment.verify")(function* (input) {
    const project = yield* Effect.promise(() => findProject())
    const filepath = project.manifestPath
    if (filepath === undefined) {
      process.stdout.write("No environment manifest found." + EOL)
      return
    }
    const manifest = yield* Effect.promise(() => readManifest(filepath))
    const timeout = Option.getOrUndefined(input.timeout) ?? 60_000
    const checks: Array<{ command: string; ok: boolean; durationMs: number; output?: string }> = []
    const rows: string[] = []
    for (const [name, command] of commandEntries(manifest)) {
      const result = yield* Effect.promise(() => run(command, project.root, timeout))
      const excerpt = (result.output.trim() || (result.ok ? "" : "Command failed without output")).slice(0, 500)
      checks.push({
        command,
        ok: result.ok,
        durationMs: result.durationMs,
        ...(result.ok || excerpt.length === 0 ? {} : { output: excerpt }),
      })
      rows.push(`${result.ok ? "PASS" : "FAIL"}  ${name.padEnd(10)} ${command} (${result.durationMs}ms)`)
    }

    const allOk = checks.every((check) => check.ok)
    const previous = manifest.bootstrap?.verifiedAt
    const updated = decodeManifest({
      ...manifestValue(manifest),
      bootstrap: {
        checks,
        ...(allOk ? { verifiedAt: Date.now() } : previous === undefined ? {} : { verifiedAt: previous }),
      },
    })
    yield* Effect.promise(() => writeManifest(filepath, updated))

    process.stdout.write(rows.length === 0 ? "No commands declared." + EOL : rows.join(EOL) + EOL)
    if (!allOk) process.exitCode = 1
  }),
)

function run(command: string, cwd: string, timeout: number): Promise<Result> {
  const started = Date.now()
  return new Promise((resolve) => {
    // A shell starts the command in its own process group on POSIX, so a timeout kills the whole tree
    // rather than only the shell and leaving its child holding the output pipes open.
    const detached = process.platform !== "win32"
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached,
    })
    let output = ""
    let timedOut = false
    child.stdout.on("data", (chunk) => {
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      output += chunk
    })
    const timer = setTimeout(() => {
      timedOut = true
      if (process.platform === "win32" && child.pid !== undefined) {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        })
        killer.once("error", () => child.kill("SIGKILL"))
        return
      }
      if (detached && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          child.kill("SIGKILL")
        }
      } else child.kill("SIGKILL")
    }, timeout)
    let settled = false
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        ok: !timedOut && code === 0,
        durationMs: Math.max(0, Math.round(Date.now() - started)),
        output: timedOut ? `Timed out after ${timeout}ms\n${output}` : output,
      })
    }
    child.once("error", () => finish(null))
    child.once("close", (code) => finish(code))
  })
}
