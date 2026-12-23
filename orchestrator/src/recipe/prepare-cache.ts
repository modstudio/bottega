// concern: PHP-Docker prepared dependency cache
/** Builds and reclaims machine-local dependency outputs without knowing lifecycle rows. */

import { createHash, randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  prepareCacheDirectory,
  resolveStateRoot,
  type StateEnvironment,
} from '../../../shared/state-directory.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  composerContainerArgv,
  ensureComposerImage,
  phpLineFromComposerJson,
} from './composer-container.ts'

export type PrepareInput = { path: string; contents: string | Uint8Array }
type PrepareCacheManifest = {
  key: string
  inputs: Array<{ path: string; sha256: string }>
  builtAt: string
  backend: string
}

/** Hash declared lockfiles, platform, and architecture with unambiguous framing. */
/**
 * The files a prepared key hashes: the declared lockfiles plus composer.json, whose
 * require.php picks the PHP line Composer runs under.
 */
export function prepareKeyPaths(lockfiles: readonly string[]): string[] {
  return [...new Set([...lockfiles, 'composer.json'])].sort()
}

export function prepareKey(
  inputs: readonly PrepareInput[],
  platform: NodeJS.Platform,
  arch: string,
): string {
  const hash = createHash('sha256')
  const add = (label: string, value: string | Uint8Array) => {
    const bytes = Buffer.from(value)
    hash.update(`${label}:${bytes.byteLength}:`)
    hash.update(bytes)
  }
  for (const input of [...inputs].sort((left, right) => left.path.localeCompare(right.path))) {
    add('path', input.path)
    add('contents', input.contents)
  }
  add('platform', platform)
  add('arch', arch)
  return hash.digest('hex')
}

function inputManifest(inputs: readonly PrepareInput[]): PrepareCacheManifest['inputs'] {
  return [...inputs]
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((input) => ({
      path: input.path,
      sha256: createHash('sha256').update(input.contents).digest('hex'),
    }))
}

function readManifest(path: string): PrepareCacheManifest | null {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<PrepareCacheManifest>
    return typeof value.key === 'string' &&
      Array.isArray(value.inputs) &&
      typeof value.builtAt === 'string' &&
      typeof value.backend === 'string'
      ? (value as PrepareCacheManifest)
      : null
  } catch {
    return null
  }
}

function copyBuildInput(tree: string, build: string, relativePath: string): void {
  const source = join(tree, relativePath)
  if (!existsSync(source)) throw new Error(`prepare input is missing: ${relativePath}`)
  const target = join(build, relativePath)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
}

function composerPathRepository(composerJson: unknown): string | null {
  if (!composerJson || typeof composerJson !== 'object') return null
  const repositories = (composerJson as { repositories?: unknown }).repositories
  const values = Array.isArray(repositories)
    ? repositories
    : repositories && typeof repositories === 'object'
      ? Object.values(repositories)
      : []
  for (const repository of values) {
    if (!repository || typeof repository !== 'object') continue
    const candidate = repository as { type?: unknown; url?: unknown }
    if (candidate.type === 'path')
      return typeof candidate.url === 'string' ? candidate.url : '(path)'
  }
  return null
}

function assertComposerCacheable(build: string): void {
  const manifestPath = join(build, 'composer.json')
  let composerJson: unknown
  try {
    composerJson = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (cause) {
    throw new Error(`prepare could not read composer.json: ${String((cause as Error).message)}`)
  }
  const path = composerPathRepository(composerJson)
  if (path === null) return
  throw new Error(
    `PHP-Docker prepare cannot cache composer path repository ${JSON.stringify(path)}; declare phases.prepare.install for this project`,
  )
}

export type PrepareRunner = (
  argv: string[],
  cwd: string,
  options?: { stdin?: string },
) => {
  exitCode: number | null
  stdout: string
  stderr: string
}

function requireCommand(runner: PrepareRunner, argv: string[], cwd: string): void {
  const result = runner(argv, cwd)
  if (result.exitCode === 0) return
  const detail = [result.stdout.trim(), result.stderr.trim()]
    .filter(Boolean)
    .join('\n')
    .slice(-1500)
  throw new Error(
    `PHP-Docker prepare failed running "${argv.join(' ')}": ${detail || `exit ${result.exitCode}`}`,
  )
}

export type PreparedCache = {
  key: string
  directory: string
  outputs: string[]
  built: boolean
  complete(backend: string): void
}

/** Build one incomplete key. The caller writes the manifest only after cloning succeeds. */
export function preparePhpDockerCache(input: {
  env: StateEnvironment
  project: string
  tree: string
  lockfiles: string[]
  platform: NodeJS.Platform
  arch: string
  runner: PrepareRunner
  now?: () => string
}): PreparedCache {
  const declared = [...new Set(input.lockfiles)].sort()
  const inputs = prepareKeyPaths(declared).map((path) => ({
    path,
    contents: readFileSync(join(input.tree, path)),
  }))
  const phpLine = phpLineFromComposerJson(readFileSync(join(input.tree, 'composer.json'), 'utf8'))
  if (typeof phpLine !== 'string') throw new RefusalError(phpLine)
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid === undefined || gid === undefined) {
    throw new Error('PHP-Docker prepare could not resolve the host uid and gid for Docker')
  }
  const composerCache = join(resolveStateRoot(input.env), 'composer-cache')
  mkdirSync(composerCache, { recursive: true })
  const key = prepareKey(inputs, input.platform, input.arch)
  const directory = prepareCacheDirectory(input.env, input.project, key)
  const manifestPath = join(directory, 'manifest.json')
  const existing = readManifest(manifestPath)
  const outputs = ['vendor', ...(declared.includes('package-lock.json') ? ['node_modules'] : [])]
  if (existing?.key === key && outputs.every((path) => existsSync(join(directory, path)))) {
    return { key, directory, outputs, built: false, complete: () => {} }
  }

  // A cache hit needs no image; only a build runs Composer.
  ensureComposerImage(phpLine, (argv, options) => input.runner(argv, input.tree, options))
  rmSync(directory, { recursive: true, force: true })
  const build = join(directory, `.build-${randomUUID()}`)
  mkdirSync(build, { recursive: true })
  try {
    copyBuildInput(input.tree, build, 'composer.json')
    copyBuildInput(input.tree, build, 'composer.lock')
    assertComposerCacheable(build)
    if (declared.includes('package-lock.json')) {
      copyBuildInput(input.tree, build, 'package.json')
      copyBuildInput(input.tree, build, 'package-lock.json')
    }
    const runner = input.runner
    requireCommand(
      runner,
      composerContainerArgv({
        line: phpLine,
        dir: build,
        uid,
        gid,
        cacheDir: composerCache,
        args: ['install', '--no-interaction', '--prefer-dist', '--no-scripts', '--no-autoloader'],
      }),
      build,
    )
    if (declared.includes('package-lock.json')) requireCommand(runner, ['npm', 'ci'], build)
    for (const output of outputs) {
      const built = join(build, output)
      if (!existsSync(built) || !statSync(built).isDirectory()) {
        throw new Error(`PHP-Docker prepare did not create ${output}`)
      }
      renameSync(built, join(directory, output))
    }
  } catch (cause) {
    rmSync(directory, { recursive: true, force: true })
    throw cause
  }
  rmSync(build, { recursive: true, force: true })
  return {
    key,
    directory,
    outputs,
    built: true,
    complete: (backend) => {
      const manifest: PrepareCacheManifest = {
        key,
        inputs: inputManifest(inputs),
        builtAt: (input.now ?? (() => new Date().toISOString()))(),
        backend,
      }
      const temporary = join(directory, '.manifest.json.tmp')
      writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`)
      renameSync(temporary, manifestPath)
    },
  }
}

export type PrepareReclamation = { removed: string[]; kept: string[]; durationMs: number }

/** Keep current, newest other completed key, and every key named by a live snapshot. */
export function reclaimPrepareCache(input: {
  directory: string
  currentKey: string
  liveKeys: ReadonlySet<string>
  startedAt?: number
}): PrepareReclamation {
  const started = input.startedAt ?? performance.now()
  if (!existsSync(input.directory))
    return { removed: [], kept: [], durationMs: performance.now() - started }
  const entries = readdirSync(input.directory, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  )
  const manifests = entries.flatMap((entry) => {
    const manifest = readManifest(join(input.directory, entry.name, 'manifest.json'))
    return manifest?.key === entry.name ? [{ name: entry.name, manifest }] : []
  })
  const previous = manifests
    .filter((entry) => entry.name !== input.currentKey)
    .sort((left, right) => right.manifest.builtAt.localeCompare(left.manifest.builtAt))[0]?.name
  const keep = new Set([input.currentKey, ...(previous ? [previous] : []), ...input.liveKeys])
  const removed: string[] = []
  const kept: string[] = []
  for (const entry of entries) {
    if (keep.has(entry.name)) kept.push(entry.name)
    else {
      rmSync(join(input.directory, entry.name), { recursive: true, force: true })
      removed.push(entry.name)
    }
  }
  return { removed, kept, durationMs: performance.now() - started }
}
