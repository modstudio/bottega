/** Finds standalone scripts that open the default store without registering its runtime. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DEFAULT_STORE_IMPORTS = [
  '../orchestrator/src/project/project-read.ts',
  '../orchestrator/src/project/projects.ts',
  '../orchestrator/src/database/db.ts',
]
const SAFE_STORE_OPENERS = [
  'registerStandardRuntime',
  'openReadOnlyDatabase',
  'withReadOnlyDatabase',
]

export function scriptsMissingRuntimeRegistration(directory = import.meta.dir): string[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .filter((name) => {
      const source = readFileSync(join(directory, name), 'utf8')
      return (
        DEFAULT_STORE_IMPORTS.some((importPath) => source.includes(importPath)) &&
        !SAFE_STORE_OPENERS.some((opener) => source.includes(opener))
      )
    })
    .sort()
}

if (import.meta.main) {
  const offenders = scriptsMissingRuntimeRegistration()
  if (offenders.length > 0) {
    console.error(`scripts missing standard runtime registration:\n${offenders.join('\n')}`)
    process.exit(1)
  }
  console.log('script runtime registration check passed')
}
