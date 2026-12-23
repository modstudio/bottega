/** Worktree provisioning places declared dependency paths without knowing reader or writer lifecycles. */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { refusal } from '../../../shared/refusal.ts'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import { type PrepareRunner, preparePhpDockerCache } from '../recipe/prepare-cache.ts'
import { validateProvisionGroups } from '../recipe/provision-group-validation.ts'
import type { ProvisionMetadata } from '../recipe/recipe-schema.ts'
import { RefusalError } from '../refusal-error.ts'
import { cloneDirectory } from './clone-directory.ts'

export type ProvisionEntry = ProvisionMetadata & {
  path: string
  method: 'link' | 'clone' | 'install'
  required?: boolean
  lockfile?: string
  install?: string
}
export type WorktreeProvision = ProvisionEntry[]
export type ReadonlyProvision = WorktreeProvision
export type ProvisionDecision = 'provision' | 'skip' | 'fail'
export type ProvisionGroupDecision =
  | { action: 'provision'; entries: ProvisionEntry[] }
  | { action: 'install'; entries: ProvisionEntry[] }
  | { action: 'clone-and-install'; entries: ProvisionEntry[] }
export type ProvisionSkip = {
  path: string
  reason: 'missing source' | 'existing target'
}
type CloneProvisionMeasurement = {
  kind: 'clone'
  path: string
  mechanism: 'clonefile' | 'cp'
  durationMs: number
}
type InstallProvisionMeasurement = {
  kind: 'install'
  path: string
  backend: string | null
  durationMs: number
}
export type ProvisionMeasurement = CloneProvisionMeasurement | InstallProvisionMeasurement
export type PrepareCacheProvision = {
  env: StateEnvironment
  project: string
  platform: NodeJS.Platform
  arch: string
  runner?: PrepareRunner
  recordKey(key: string): void
}

const prepareCommandRunner: PrepareRunner = (argv, cwd, options) => {
  const result = startBoundedSync(argv, {
    budget: 'release-build',
    cwd,
    env: installEnvironment(process.env),
    stdin: options?.stdin,
  })
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

const INSTALL_ENVIRONMENT_PREFIXES = ['BOTTEGA_', 'SSH_'] as const
const INSTALL_ENVIRONMENT_SECRET_MARKERS = [
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'KEY',
  'CREDENTIAL',
] as const

/** Remove orchestration context and credentials from the installer's inherited environment. */
export function installEnvironment(
  parent: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue
    const normalized = key.toUpperCase()
    if (INSTALL_ENVIRONMENT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) continue
    if (INSTALL_ENVIRONMENT_SECRET_MARKERS.some((marker) => normalized.includes(marker))) continue
    environment[key] = value
  }
  return environment
}

function targetExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * The deepest existing ancestor of `target` must resolve inside the tree. A
 * symlinked ancestor checked out by the branch would otherwise send the
 * provisioned copy outside the tree, where tree removal never reaches it.
 */
function escapesTree(tree: string, target: string): boolean {
  let ancestor = dirname(target)
  while (!targetExists(ancestor)) ancestor = dirname(ancestor)
  const root = realpathSync(tree)
  const resolved = realpathSync(ancestor)
  return resolved !== root && !resolved.startsWith(root + sep)
}

function linkProvision(source: string, target: string): void {
  if (!statSync(source).isDirectory()) {
    symlinkSync(relative(dirname(target), source), target)
    return
  }
  mkdirSync(target)
  for (const entry of readdirSync(source)) {
    const entryTarget = join(target, entry)
    symlinkSync(relative(dirname(entryTarget), join(source, entry)), entryTarget)
  }
}

/** Decide how one declared dependency is handled without consulting the filesystem. */
export function decideProvision(entry: ProvisionEntry, sourceExists: boolean): ProvisionDecision {
  if (sourceExists) return 'provision'
  return entry.required === true ? 'fail' : 'skip'
}

/** Decide one lockfile group's safe materialization without consulting the filesystem. */
export function decideProvisionGroup(
  entries: ProvisionEntry[],
  treeLockfile: string | null,
  sourceLockfile: string | null,
): ProvisionGroupDecision {
  if (entries.some((entry) => entry.method === 'install')) {
    return { action: 'install', entries }
  }
  if (sourceLockfile !== null && treeLockfile === sourceLockfile) {
    return { action: 'provision', entries }
  }
  return {
    action: 'clone-and-install',
    entries: entries.map((entry) => ({ ...entry, method: 'clone' as const })),
  }
}

/** Choose the platform-native directory copy command without consulting the host. */
export function copyDirectoryArgv(
  platform: NodeJS.Platform,
  source: string,
  target: string,
): string[] {
  if (platform === 'darwin') return ['cp', '-c', '-R', source, target]
  if (platform === 'linux') return ['cp', '--reflink=auto', '-R', source, target]
  return ['cp', '-R', source, target]
}

function cloneProvisionDirectory(
  source: string,
  target: string,
  path: string,
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): CloneProvisionMeasurement['mechanism'] {
  const started = performance.now()
  const cloned = cloneDirectory(source, target)
  if (cloned.status === 'cloned') {
    recordProvision?.({
      kind: 'clone',
      path,
      mechanism: 'clonefile',
      durationMs: performance.now() - started,
    })
    return 'clonefile'
  }
  if (cloned.status === 'failed') {
    throw new Error(
      `could not clone provision "${path}" with clonefile: ${cloned.errnoName} (errno ${cloned.errno}) cloning ${source} to ${target}`,
    )
  }
  const copy = Bun.spawnSync(copyDirectoryArgv(process.platform, source, target), {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (copy.exitCode !== 0) {
    const detail = copy.stderr.toString().trim() || `cp exited ${copy.exitCode}`
    throw new Error(`could not clone provision "${path}": ${detail}`)
  }
  recordProvision?.({
    kind: 'clone',
    path,
    mechanism: 'cp',
    durationMs: performance.now() - started,
  })
  return 'cp'
}

function placeProvision(
  main: string,
  tree: string,
  provision: ProvisionEntry,
  declarationSource: string,
  skipped: ProvisionSkip[],
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): void {
  const source = join(main, provision.path)
  const target = join(tree, provision.path)
  const decision = decideProvision(provision, existsSync(source))
  if (decision === 'fail') {
    throw new Error(
      `required provision "${provision.path}" from ${declarationSource} is missing its source at ${source}; install dependencies in the main checkout, or correct ${declarationSource}`,
    )
  }
  if (decision === 'skip') {
    skipped.push({ path: provision.path, reason: 'missing source' })
    return
  }
  if (targetExists(target)) {
    skipped.push({ path: provision.path, reason: 'existing target' })
    return
  }
  if (escapesTree(tree, target)) {
    throw new Error(
      `provision "${provision.path}" resolves outside the tree through a symlinked ancestor; remove the symlink from the branch or declare a path that does not pass through it`,
    )
  }
  mkdirSync(dirname(target), { recursive: true })
  if (provision.method === 'link') {
    linkProvision(source, target)
    return
  }
  if (provision.method === 'install') {
    throw new Error(`install provision "${provision.path}" must be run as a command`)
  }
  cloneProvisionDirectory(source, target, provision.path, recordProvision)
}

function lockfileContent(root: string, lockfile: string): string | null {
  const path = join(root, lockfile)
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

const installTargetIsSymlink = (path: string) =>
  new RefusalError(
    refusal(
      'worktree-provision.install-target-symlink',
      `install-mode provision "${path}" target is a symlink; refusing to run an install that could write through it`,
      {
        kind: 'edit',
        text: `replace the symlink at ${path} in the checked-in tree with a real directory, or remove that install-mode provision from the recipe`,
      },
    ),
  )

const installTargetEscapesTree = (path: string) =>
  new RefusalError(
    refusal(
      'worktree-provision.install-target-outside-tree',
      `install-mode provision "${path}" target resolves outside the tree; refusing to run an install that could write there`,
      {
        kind: 'edit',
        text: `make ${path} resolve inside the worktree, or remove that install-mode provision from the recipe`,
      },
    ),
  )

/** Refuse a checked-in target that could let the subsequent installer leave this tree. */
export function assertInstallTargetSafe(tree: string, provision: ProvisionEntry): void {
  const target = join(tree, provision.path)
  if (!targetExists(target)) return
  if (lstatSync(target).isSymbolicLink()) {
    throw installTargetIsSymlink(provision.path)
  }
  const root = realpathSync(tree)
  const resolved = realpathSync(target)
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw installTargetEscapesTree(provision.path)
  }
}

function installProvisionGroup(
  tree: string,
  lockfile: string,
  install: string,
  entries: ProvisionEntry[],
  timeoutMs: number | undefined,
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): void {
  const started = performance.now()
  let result: { exitCode: number; stdout: Uint8Array; stderr: Uint8Array }
  try {
    result = Bun.spawnSync(['sh', '-c', install], {
      cwd: tree,
      env: installEnvironment(process.env),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: timeoutMs,
    })
  } finally {
    recordProvision?.({
      kind: 'install',
      path: entries[0]!.path,
      backend: entries[0]!.backend ?? null,
      durationMs: performance.now() - started,
    })
  }
  if (result.exitCode === 0) {
    for (const entry of entries) {
      if (entry.required === true && !targetExists(join(tree, entry.path))) {
        throw new Error(
          `required install provision "${entry.path}" is missing after running "${install}"`,
        )
      }
    }
    return
  }
  const output = [result.stdout.toString().trim(), result.stderr.toString().trim()]
    .filter(Boolean)
    .join('\n')
    .slice(-1500)
  const detail = output || `exit ${result.exitCode}`
  const group = entries.map((entry) => entry.path).join(', ')
  throw new Error(
    `provision group [${group}] for lockfile "${lockfile}" failed running "${install}": ${detail}`,
  )
}

function decideProvisionGroups(
  main: string,
  tree: string,
  grouped: ReadonlyMap<string, ProvisionEntry[]>,
): Map<string, ProvisionGroupDecision> {
  const decisions = new Map<string, ProvisionGroupDecision>()
  for (const [lockfile, entries] of grouped) {
    decisions.set(
      lockfile,
      decideProvisionGroup(
        entries,
        lockfileContent(tree, lockfile),
        lockfileContent(main, lockfile),
      ),
    )
  }
  return decisions
}

function assertInstallGroupsSafe(
  tree: string,
  decisions: ReadonlyMap<string, ProvisionGroupDecision>,
): void {
  for (const decision of decisions.values()) {
    if (decision.action === 'provision') continue
    for (const entry of decision.entries) assertInstallTargetSafe(tree, entry)
  }
}

function materializeInstallGroups(
  main: string,
  tree: string,
  decisions: ReadonlyMap<string, ProvisionGroupDecision>,
  declarationSource: string,
  skipped: ProvisionSkip[],
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): void {
  for (const decision of decisions.values()) {
    if (decision.action !== 'clone-and-install') continue
    for (const entry of decision.entries)
      placeProvision(main, tree, entry, declarationSource, skipped, recordProvision)
  }
}

function runInstallGroups(
  tree: string,
  decisions: ReadonlyMap<string, ProvisionGroupDecision>,
  timeoutMs: number | undefined,
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): void {
  for (const [lockfile, decision] of decisions) {
    if (decision.action === 'provision') continue
    installProvisionGroup(
      tree,
      lockfile,
      decision.entries[0]!.install!,
      decision.entries,
      timeoutMs,
      recordProvision,
    )
  }
}

function placeDeferredProvisions(
  main: string,
  tree: string,
  provisions: WorktreeProvision,
  decisions: ReadonlyMap<string, ProvisionGroupDecision>,
  declarationSource: string,
  skipped: ProvisionSkip[],
  recordProvision?: (measurement: ProvisionMeasurement) => void,
): void {
  const handledGroups = new Set<string>()
  for (const provision of provisions) {
    if (provision.prepareCache) continue
    if (!provision.lockfile) {
      placeProvision(main, tree, provision, declarationSource, skipped, recordProvision)
      continue
    }
    if (handledGroups.has(provision.lockfile)) continue
    handledGroups.add(provision.lockfile)
    const decision = decisions.get(provision.lockfile)!
    if (decision.action === 'install') continue
    for (const entry of decision.entries) {
      placeProvision(main, tree, entry, declarationSource, skipped, recordProvision)
    }
  }
}

/** Place declared dependencies and report entries deliberately left alone. */
export function provisionWorktree(
  main: string,
  tree: string,
  provisions: WorktreeProvision,
  declarationSource = 'the provision declaration',
  timeoutMs?: number,
  recordProvision?: (measurement: ProvisionMeasurement) => void,
  prepareCache?: PrepareCacheProvision,
): ProvisionSkip[] {
  const skipped: ProvisionSkip[] = []
  const grouped = new Map<string, ProvisionEntry[]>()
  for (const provision of provisions) {
    if (!provision.lockfile) continue
    if (provision.prepareCache) continue
    const group = grouped.get(provision.lockfile) ?? []
    group.push(provision)
    grouped.set(provision.lockfile, group)
  }
  const decisions = decideProvisionGroups(main, tree, grouped)

  const cached = provisions.filter((entry) => entry.prepareCache === 'php-docker')
  if (cached.length) {
    if (!prepareCache) throw new Error('PHP-Docker prepare cache requires project identity')
    const materializeCache = () => {
      for (const entry of cached) assertInstallTargetSafe(tree, entry)
      const prepared = preparePhpDockerCache({
        ...prepareCache,
        runner: prepareCache.runner ?? prepareCommandRunner,
        tree,
        lockfiles: cached.map((entry) => entry.lockfile!),
      })
      const mechanisms = new Set<CloneProvisionMeasurement['mechanism']>()
      for (const output of prepared.outputs) {
        const target = join(tree, output)
        if (targetExists(target)) {
          skipped.push({ path: output, reason: 'existing target' })
          continue
        }
        if (escapesTree(tree, target)) {
          throw new Error(
            `cached prepare target "${output}" resolves outside the tree through a symlinked ancestor; remove the symlink from the branch`,
          )
        }
        mkdirSync(dirname(target), { recursive: true })
        mechanisms.add(
          cloneProvisionDirectory(
            join(prepared.directory, output),
            target,
            output,
            recordProvision,
          ),
        )
      }
      prepared.complete([...mechanisms].sort().join('+'))
      prepareCache.recordKey(prepared.key)
    }
    materializeCache()
  }

  // Nothing may be linked into the tree while an installer can still run. Check every
  // install target first, then clone all install groups before starting any command.
  assertInstallGroupsSafe(tree, decisions)
  materializeInstallGroups(main, tree, decisions, declarationSource, skipped, recordProvision)
  runInstallGroups(tree, decisions, timeoutMs, recordProvision)

  // Once every install has finished, preserve declaration order for ordinary entries and
  // lockfile groups whose content matched the source checkout.
  placeDeferredProvisions(
    main,
    tree,
    provisions,
    decisions,
    declarationSource,
    skipped,
    recordProvision,
  )
  return skipped
}

function provisionPathProblem(path: string): boolean {
  return (
    !path.trim() ||
    /^[\\/]/.test(path) ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.split(/[\\/]+/).includes('..')
  )
}

function validateLockfileProvision(candidate: Record<string, unknown>): string[] {
  const problems: string[] = []
  const hasLockfile = candidate.lockfile !== undefined
  const hasInstall = candidate.install !== undefined
  const validLockfile =
    typeof candidate.lockfile === 'string' && !provisionPathProblem(candidate.lockfile)
  const validInstall = typeof candidate.install === 'string' && Boolean(candidate.install.trim())
  if (hasLockfile && !validLockfile) {
    problems.push(
      'worktree.readonly_provision lockfile must be a non-empty relative path without ..',
    )
  }
  if (hasInstall && !validInstall) {
    problems.push('worktree.readonly_provision install must be a non-empty string')
  }
  if (hasLockfile !== hasInstall) {
    problems.push('worktree.readonly_provision lockfile and install must be declared together')
  }
  return problems
}

function validateProvisionMethod(candidate: Record<string, unknown>): string[] {
  if (
    candidate.method !== 'link' &&
    candidate.method !== 'clone' &&
    candidate.method !== 'install'
  ) {
    return ["worktree.readonly_provision method must be 'link', 'clone', or 'install'"]
  }
  if (
    candidate.method === 'install' &&
    (candidate.lockfile === undefined || candidate.install === undefined)
  ) {
    return ['worktree.readonly_provision install method requires lockfile and install']
  }
  return []
}

function provisionGroupValidationEntry(candidate: Record<string, unknown>): ProvisionEntry | null {
  const validMethod =
    candidate.method === 'link' || candidate.method === 'clone' || candidate.method === 'install'
  const validLockfile = candidate.lockfile === undefined || typeof candidate.lockfile === 'string'
  const validInstall = candidate.install === undefined || typeof candidate.install === 'string'
  if (typeof candidate.path !== 'string' || !validMethod || !validLockfile || !validInstall) {
    return null
  }
  return candidate as ProvisionEntry
}

/** Validate the register-owned reader declaration at its input boundary. */
export function validateReadonlyProvision(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) return ['worktree.readonly_provision must be an array']
  const problems: string[] = []
  const paths = new Set<string>()
  const validEntries: ProvisionEntry[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push('worktree.readonly_provision entries must be objects')
      continue
    }
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.path !== 'string' || provisionPathProblem(candidate.path)) {
      problems.push('worktree.readonly_provision path must be a non-empty relative path without ..')
    } else if (paths.has(candidate.path)) {
      problems.push(`worktree.readonly_provision path must be unique: "${candidate.path}"`)
    } else {
      paths.add(candidate.path)
    }
    problems.push(...validateProvisionMethod(candidate))
    if (candidate.required !== undefined && typeof candidate.required !== 'boolean') {
      problems.push('worktree.readonly_provision required must be a boolean')
    }
    problems.push(...validateLockfileProvision(candidate))
    const validEntry = provisionGroupValidationEntry(candidate)
    if (validEntry) validEntries.push(validEntry)
  }
  problems.push(...validateProvisionGroups(validEntries, 'worktree.readonly_provision'))
  return problems
}
