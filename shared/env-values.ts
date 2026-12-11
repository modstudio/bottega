import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { type ConfigEnvironment, resolveEnvFilePaths } from './config-directory.ts'

function buildEnvironment(
  env: ConfigEnvironment,
  texts: readonly (string | undefined)[],
): ConfigEnvironment {
  const files: Record<string, string> = {}
  for (const text of texts) if (text !== undefined) Object.assign(files, parseEnv(text))
  const processValues = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  return { ...files, ...processValues }
}

function readEnvFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`cannot read environment file ${path}: ${detail}`)
  }
}

export function readEnvironment(env: ConfigEnvironment): ConfigEnvironment {
  return buildEnvironment(env, resolveEnvFilePaths(env).map(readEnvFile))
}
