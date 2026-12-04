import childProcess from 'node:child_process'
import type { CliLoadSpawn } from './cli-load-spawn-types.ts'

globalThis.__bottegaCliLoadSpawns = []

function commandArguments(command: unknown, args?: unknown): string[] {
  if (Array.isArray(command)) return command.map(String)
  if (command && typeof command === 'object' && 'cmd' in command) {
    const cmd = (command as { cmd?: unknown }).cmd
    if (Array.isArray(cmd)) return cmd.map(String)
  }
  return [String(command), ...(Array.isArray(args) ? args.map(String) : [])]
}

function spawnOrigin(): string | null {
  const stack = new Error().stack?.split('\n').slice(2) ?? []
  return (
    stack
      .find(
        (line) =>
          !line.includes('cli-load-spawn-preload.ts') &&
          !line.includes('shared/bounded-process.ts') &&
          !line.includes('node_modules/execa'),
      )
      ?.trim() ?? null
  )
}

function record(command: unknown, args?: unknown): void {
  const row: CliLoadSpawn = {
    argv: commandArguments(command, args),
    module: globalThis.__bottegaCliLoadModule ?? '<preload>',
    origin: spawnOrigin(),
  }
  globalThis.__bottegaCliLoadSpawns?.push(row)
}

type SpawnFunction = (...args: unknown[]) => unknown

const bun = Bun as unknown as Record<'spawn' | 'spawnSync', SpawnFunction>
const bunSpawn = bun.spawn.bind(Bun)
const bunSpawnSync = bun.spawnSync.bind(Bun)
bun.spawn = (...args: unknown[]) => {
  record(args[0])
  return bunSpawn(...args)
}
bun.spawnSync = (...args: unknown[]) => {
  record(args[0])
  return bunSpawnSync(...args)
}

for (const name of [
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
] as const) {
  const original = childProcess[name] as unknown as SpawnFunction
  Object.assign(childProcess, {
    [name]: (...args: unknown[]) => {
      record(args[0], args[1])
      return original(...args)
    },
  })
}
