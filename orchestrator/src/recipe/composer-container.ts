// concern: Composer execution in Docker
/** Chooses and runs Composer on the PHP line declared by the project. */

import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'

export type ComposerRunner = (
  argv: string[],
  options?: { stdin?: string },
) => { exitCode: number | null; stdout: string; stderr: string }

const phpLineRefusal = (): Refusal =>
  refusal(
    'recipe.composer-php-line-required',
    'composer.json require.php must declare a PHP version',
    { kind: 'edit', text: 'declare a PHP version in composer.json require.php' },
  )

/** Select the lowest named version in the first Composer constraint alternative. */
export function phpLineFromComposerJson(text: string): string | Refusal {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return phpLineRefusal()
  }
  if (!parsed || typeof parsed !== 'object') return phpLineRefusal()
  const require = (parsed as { require?: unknown }).require
  if (!require || typeof require !== 'object') return phpLineRefusal()
  const constraint = (require as { php?: unknown }).php
  if (typeof constraint !== 'string') return phpLineRefusal()
  const firstAlternative = constraint.split('||', 1)[0]!.trim()
  const versions = [...firstAlternative.matchAll(/(?:^|[^0-9])([0-9]+)\.([0-9]+)(?:\.[0-9*]+)?/g)]
    .map((match) => ({ major: Number(match[1]), minor: Number(match[2]) }))
    .filter(({ major, minor }) => Number.isSafeInteger(major) && Number.isSafeInteger(minor))
    .sort((left, right) => left.major - right.major || left.minor - right.minor)
  const lowest = versions[0]
  return lowest ? `${lowest.major}.${lowest.minor}` : phpLineRefusal()
}

export function composerImageTag(line: string): string {
  const hash = createHash('sha256').update(composerImageDockerfile(line)).digest('hex').slice(0, 12)
  return `${PLATFORM_SLUG}-composer:php${line}-${hash}`
}

export function composerImageDockerfile(line: string): string {
  return `FROM php:${line}-cli\nRUN apt-get update && apt-get install -y --no-install-recommends unzip git && rm -rf /var/lib/apt/lists/*\nCOPY --from=composer:2 /usr/bin/composer /usr/bin/composer`
}

export function composerContainerArgv(input: {
  line: string
  dir: string
  uid: number
  gid: number
  cacheDir: string
  args: string[]
}): string[] {
  return [
    DOCKER_EXECUTABLE,
    'run',
    '--rm',
    '--user',
    `${input.uid}:${input.gid}`,
    '-e',
    'COMPOSER_HOME=/tmp/composer-home',
    '-e',
    'COMPOSER_CACHE_DIR=/composer-cache',
    '-v',
    `${input.cacheDir}:/composer-cache`,
    '-v',
    `${input.dir}:${input.dir}`,
    '-w',
    input.dir,
    composerImageTag(input.line),
    'composer',
    ...input.args,
    '--ignore-platform-req=ext-*',
  ]
}

function dockerFailure(result: ReturnType<ComposerRunner>): string {
  return (
    [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n') ||
    `exit ${result.exitCode}`
  )
}

/** Ensure the local Composer image exists, building its content-addressed image on a miss. */
export function ensureComposerImage(line: string, runner: ComposerRunner): void {
  const tag = composerImageTag(line)
  if (runner([DOCKER_EXECUTABLE, 'image', 'inspect', tag]).exitCode === 0) return
  const built = runner([DOCKER_EXECUTABLE, 'build', '-t', tag, '-'], {
    stdin: composerImageDockerfile(line),
  })
  if (built.exitCode !== 0) throw new Error(dockerFailure(built))
}
