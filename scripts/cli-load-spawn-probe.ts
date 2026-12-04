import './cli-load-spawn-types.ts'
import { CLI_LOAD_MODULES } from './check-cli-load-spawns.ts'

for (const entry of CLI_LOAD_MODULES) {
  globalThis.__bottegaCliLoadModule = `${entry.path} — ${entry.reason}`
  if (entry.path === 'cli/bottega.ts') {
    process.argv = [process.execPath, entry.path, '--version']
  }
  await import(`../${entry.path}`)
}

console.log(`CLI_LOAD_SPAWNS=${JSON.stringify(globalThis.__bottegaCliLoadSpawns ?? [])}`)
