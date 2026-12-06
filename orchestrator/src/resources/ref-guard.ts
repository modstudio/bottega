// concern: ref-guard

import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { db, sessionId } from '../database/db.ts'
import type {
  FilesystemIdentityPlan,
  FilesystemIdentityProject,
  FilesystemIdentityRun,
} from '../filesystem-identity-plan.ts'
import { commonGitDir, gitConfigOk, linkedWorktreePaths } from '../git/git-environment.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { readWorktreeMarker, worktreeNameRunId } from '../worktree/worktree-attribution.ts'
import { resolveRefGuardHook } from './ref-guard-runtime.ts'
import { settleClaims } from './resource-claims.ts'
import { installWorkerHooks } from './worker-hooks.ts'

export type SharedRefGuardEnvironment = {
  GIT_CONFIG_COUNT: string
  GIT_CONFIG_KEY_0: string
  GIT_CONFIG_VALUE_0: string
  BOTTEGA_GUARDED_GIT_COMMON_DIR: string
  BOTTEGA_ALLOWED_GIT_REF?: string
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const REF_GUARD_WRAPPER_MARKER = `# ${PLATFORM_SLUG} shared-ref guard wrapper\n`
const LEGACY_REF_GUARD_WRAPPER_MARKER = '# orch shared-ref guard wrapper\n'

function sharedRefGuardWrapper(
  hookDir: string,
  guard: string,
  original: string,
  marker = REF_GUARD_WRAPPER_MARKER,
): string {
  const guardMarker = Buffer.from(guard).toString('base64')
  const originalMarker = Buffer.from(original).toString('base64')
  return `#!/bin/sh\n${marker}# guard-hook-base64: ${guardMarker}\n# original-hook-base64: ${originalMarker}\nset -eu\nprotected_common=\${BOTTEGA_GUARDED_GIT_COMMON_DIR:-}\n[ -n "$protected_common" ] || exit 0\ncurrent_common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0\ncurrent_common=$(cd "$current_common" 2>/dev/null && pwd -P) || exit 0\n[ "$current_common" = "$protected_common" ] || exit 0\ninput=${shellQuote(join(hookDir, '.reference-transaction-input'))}.$$\ntrap 'rm -f "$input"' EXIT HUP INT TERM\ncat > "$input"\n${shellQuote(guard)} "$@" < "$input"\n${shellQuote(original)} "$@" < "$input"\n`
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

type InstalledRefGuard = {
  kind: 'guard' | 'wrapper'
  content: Buffer
  executable: boolean
  wrappedGuard?: string
  original?: string
}

function sameFileBytes(left: string, right: string): boolean {
  try {
    return readFileSync(left).equals(readFileSync(right))
  } catch {
    return false
  }
}

function installedRefGuard(installed: string, guard: string): InstalledRefGuard | null {
  if (!pathEntryExists(installed)) return null
  let executable: boolean
  let content: Buffer
  try {
    accessSync(installed, constants.X_OK)
    executable = true
    content = readFileSync(installed)
  } catch {
    try {
      content = readFileSync(installed)
      executable = false
    } catch {
      return null
    }
  }
  if (sameFileBytes(installed, guard)) {
    return { kind: 'guard', content, executable }
  }
  const text = content.toString()
  const marker = text.match(
    /^#!\/bin\/sh\n(# [a-z]+ shared-ref guard wrapper\n)# guard-hook-base64: ([A-Za-z0-9+/=]+)\n# original-hook-base64: ([A-Za-z0-9+/=]+)\n/,
  )
  if (!marker) return null
  const wrapperMarker = marker[1]!
  if (![REF_GUARD_WRAPPER_MARKER, LEGACY_REF_GUARD_WRAPPER_MARKER].includes(wrapperMarker))
    return null
  const wrappedGuard = Buffer.from(marker[2]!, 'base64').toString()
  const original = Buffer.from(marker[3]!, 'base64').toString()
  if (!sameFileBytes(wrappedGuard, guard)) return null
  try {
    accessSync(wrappedGuard, constants.X_OK)
  } catch {
    return null
  }
  return text === sharedRefGuardWrapper(dirname(installed), wrappedGuard, original, wrapperMarker)
    ? { kind: 'wrapper', content, executable, wrappedGuard, original }
    : null
}

const REF_GUARD_STAGE_PREFIX = '.orch-hooks-'

const UNMARKED_GUARD_PREFIX = 'unmarked-'

const refGuardName = (recordId: string): string => recordId
const legacyRefGuardNumber = (name: string): string | null =>
  /^[1-9]\d*$/.test(name) ? name : null

export type RefGuardMigrationCandidate = {
  directory: string
  name: string
  destinationExists: boolean
}

export function planRefGuardMigration(
  candidates: readonly RefGuardMigrationCandidate[],
  runs: ReadonlyMap<string, FilesystemIdentityRun>,
): FilesystemIdentityPlan {
  const plan: FilesystemIdentityPlan = { mapped: [], collisions: [], unmapped: [] }
  for (const candidate of candidates) {
    const number = legacyRefGuardNumber(candidate.name)
    if (!number) continue
    const source = join(candidate.directory, candidate.name)
    const run = runs.get(number)
    if (!run) {
      plan.unmapped.push({ source, number })
      continue
    }
    const move = {
      source,
      destination: join(candidate.directory, refGuardName(run.recordId)),
      run,
      payload: undefined,
    }
    ;(candidate.destinationExists ? plan.collisions : plan.mapped).push(move)
  }
  return plan
}

function refGuardMigrationDirectory(project: FilesystemIdentityProject): string | null {
  if (!existsSync(project.path)) return null
  try {
    lstatSync(join(project.path, '.git'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(
      `${project.name}: repository metadata could not be read: ${(error as Error).message}`,
    )
  }
  const directory = refGuardDirectory(project.path)
  if (!directory) throw new Error(`${project.name}: git common directory could not be read`)
  return existsSync(directory) ? directory : null
}

/** The directory containing one repository's per-run shared-ref guards. */
export function refGuardDirectory(cwd: string): string | null {
  const common = commonGitDir(cwd)
  return common ? join(common, 'orch-guards') : null
}

function refGuardMigrationNames(project: FilesystemIdentityProject, directory: string): string[] {
  try {
    return readdirSync(directory)
  } catch (error) {
    throw new Error(
      `${project.name}: ref-guard directory could not be read: ${(error as Error).message}`,
    )
  }
}

export function discoverRefGuardMigration(
  projects: readonly FilesystemIdentityProject[],
  runs: ReadonlyMap<string, FilesystemIdentityRun>,
): FilesystemIdentityPlan {
  const candidates: RefGuardMigrationCandidate[] = []
  for (const project of projects) {
    const directory = refGuardMigrationDirectory(project)
    if (!directory) continue
    for (const name of refGuardMigrationNames(project, directory)) {
      const number = legacyRefGuardNumber(name)
      const run = number ? runs.get(number) : undefined
      candidates.push({
        directory,
        name,
        destinationExists: Boolean(run && existsSync(join(directory, refGuardName(run.recordId)))),
      })
    }
  }
  return planRefGuardMigration(candidates, runs)
}

export function applyRefGuardMigration(plan: FilesystemIdentityPlan): number {
  for (const move of plan.mapped) renameSync(move.source, move.destination)
  return plan.mapped.length
}

/**
 * The guard directory's name. A tree orchestrator cut carries its run id in the
 * marker; a tree built by hand (the lifecycle harness, an operator landing a
 * branch from a tree orchestrator did not cut) has none and gets a key derived from
 * its real path, so concurrent preparations on one tree still converge on one
 * directory. Refusing here would leave a hand-made tree UNGUARDED at
 * the point the guard matters most. Unmarked guards are not reclaimed as
 * litter: nothing records which tree they served once it is gone, and a
 * hand-made tree is rare.
 */
function refGuardOwner(cwd: string, runId?: string): string {
  if (runId) return runId
  const value = worktreeNameRunId(cwd)
  if (value !== null) return value
  let real = cwd
  try {
    real = realpathSync(cwd)
  } catch {
    /* the path as given still keys deterministically */
  }
  return `${UNMARKED_GUARD_PREFIX}${createHash('sha256').update(real).digest('hex').slice(0, 16)}`
}

export function markedWorktreeRunId(cwd: string): string | null {
  return markedWorktreeAttribution(cwd).ownerRunId
}

export function markedWorktreeAttribution(cwd: string): {
  ownerRunId: string | null
  source: ReturnType<typeof readWorktreeMarker>['source']
} {
  const marker = readWorktreeMarker(cwd)
  const value = marker.runRecordId
  if (!value) return { ownerRunId: null, source: marker.source }
  return {
    ownerRunId:
      db()
        .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
        .get(value)?.record_id ?? null,
    source: marker.source,
  }
}

function refGuardCheckpoint(name: string): void {
  if (process.env.BOTTEGA_TEST_REF_GUARD_CHECKPOINT !== name) return
  const ready = process.env.BOTTEGA_TEST_REF_GUARD_READY
  if (!ready) return
  writeFileSync(ready, `${name}\n`)
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)
}

function cleanupRefGuardLitter(gitDir: string, hookDir?: string): void {
  for (const name of readdirSync(gitDir)) {
    if (name.startsWith(REF_GUARD_STAGE_PREFIX)) {
      const pid = Number(name.slice(REF_GUARD_STAGE_PREFIX.length).split('-', 1)[0])
      if (Number.isInteger(pid) && pidAlive(pid)) continue
      rmSync(join(gitDir, name), { recursive: true, force: true })
      continue
    }
    const run = db().query(`SELECT status, worktree FROM run WHERE record_id=?`).get(name) as {
      status: string
      worktree: string | null
    } | null
    if (!run || run.worktree !== null || !TERMINAL_RUN_STATUS_SET.has(run.status)) {
      continue
    }
    rmSync(join(gitDir, name), { recursive: true, force: true })
  }
  if (!hookDir || !pathEntryExists(hookDir) || !lstatSync(hookDir).isDirectory()) return
  for (const name of readdirSync(hookDir)) {
    const temporary = name.match(/^\.reference-transaction-(\d+)-/)
    if (!temporary) continue
    if (temporary && pidAlive(Number(temporary[1]))) continue
    rmSync(join(hookDir, name), { recursive: true, force: true })
  }
}

function stageRefGuardDirectory(
  gitDir: string,
  hookDir: string,
  guard: string,
  wrapper: string | null,
): void {
  const stage = join(gitDir, `${REF_GUARD_STAGE_PREFIX}${process.pid}-${randomUUID()}`)
  const staged = join(stage, 'reference-transaction')
  let fd: number | null = null
  try {
    mkdirSync(stage)
    refGuardCheckpoint('mkdir')
    cleanupRefGuardLitter(gitDir)
    refGuardCheckpoint('cleanup')
    fd = openSync(staged, 'wx', 0o600)
    refGuardCheckpoint('temporary-open')
    writeFileSync(fd, wrapper ?? readFileSync(guard))
    refGuardCheckpoint('write')
    fchmodSync(fd, 0o755)
    refGuardCheckpoint('chmod')
    fsyncSync(fd)
    refGuardCheckpoint('fsync')
    closeSync(fd)
    fd = null
    refGuardCheckpoint('close')
    const directoryFd = openSync(stage, constants.O_RDONLY)
    try {
      fsyncSync(directoryFd)
    } finally {
      closeSync(directoryFd)
    }
    renameSync(stage, hookDir)
  } finally {
    if (fd !== null) closeSync(fd)
    rmSync(stage, { recursive: true, force: true })
  }
}

function verifiedSharedRefGuardEnvironment(
  paths: { commonDir: string },
  hookDir: string,
  guard: string,
  allowedRef?: string,
): SharedRefGuardEnvironment {
  const installed = join(hookDir, 'reference-transaction')
  const verified = installedRefGuard(installed, guard)
  if (!verified?.executable) {
    throw new Error(`refusing to expose unverified shared ref guard hooks path: ${hookDir}`)
  }
  installWorkerHooks(hookDir)
  return sharedRefGuardEnvironment(paths, hookDir, allowedRef)
}

function refGuardPaths(cwd: string, readonlyRepoRoot?: string): { commonDir: string } {
  const linkedPaths = linkedWorktreePaths(cwd)
  if (linkedPaths) return linkedPaths
  const readonlyCommonDir = readonlyRepoRoot ? commonGitDir(readonlyRepoRoot) : null
  if (readonlyCommonDir) return { commonDir: readonlyCommonDir }
  throw new Error(
    readonlyRepoRoot
      ? `cannot guard read-only pushes: ${readonlyRepoRoot} has no common git directory`
      : `cannot guard shared refs: ${cwd} is not a linked worktree`,
  )
}

/** The exact per-run guard directory selected before installation begins. */
export function sharedRefGuardPath(cwd: string, readonlyRepoRoot?: string, runId?: string): string {
  const paths = refGuardPaths(cwd, readonlyRepoRoot)
  return join(paths.commonDir, 'orch-guards', refGuardOwner(cwd, runId))
}

/** Install the ref-update boundary without changing the shared repository config. */
export function prepareSharedRefGuard(
  cwd: string,
  allowedRef?: string,
  readonlyRepoRoot?: string,
  runId?: string,
): SharedRefGuardEnvironment {
  const paths = refGuardPaths(cwd, readonlyRepoRoot)
  const hookDir = sharedRefGuardPath(cwd, readonlyRepoRoot, runId)
  if (pathEntryExists(hookDir) && realpathSync(hookDir) !== resolve(hookDir)) {
    throw new Error(`refusing shared ref guard hook directory symlink: ${hookDir}`)
  }
  const guardRoot = dirname(hookDir)
  mkdirSync(guardRoot, { recursive: true })
  cleanupRefGuardLitter(guardRoot, hookDir)

  const configured = gitConfigOk(['config', '--path', 'core.hooksPath'], cwd)
  const originalDir = configured
    ? configured.startsWith('/')
      ? configured
      : resolve(cwd, configured)
    : join(paths.commonDir, 'hooks')

  const guard = resolveRefGuardHook()
  const originalReferenceHook = join(originalDir, 'reference-transaction')
  const installed = join(hookDir, 'reference-transaction')
  const installedGuard = installedRefGuard(installed, guard)
  let wrapper: string | null = null

  if (pathEntryExists(originalReferenceHook)) {
    let original: string
    try {
      original = realpathSync(originalReferenceHook)
    } catch {
      throw new Error(
        `refusing shared ref guard wrapper: original hook cannot be resolved: ${originalReferenceHook}`,
      )
    }
    if (resolve(originalReferenceHook) === resolve(installed)) {
      throw new Error(
        `refusing shared ref guard wrapper: original hook resolves to its own path ${installed}`,
      )
    }
    if (original === resolve(installed)) {
      throw new Error(
        `refusing shared ref guard wrapper: original hook resolves to its own path ${installed}`,
      )
    }
    if (sameFileBytes(original, guard)) {
      throw new Error(
        `refusing shared ref guard wrapper: original hook ${originalReferenceHook} ` +
          `resolves to tracked shared guard ${guard}`,
      )
    }
    wrapper = sharedRefGuardWrapper(hookDir, guard, original)
    if (installedGuard?.kind === 'wrapper' && installedGuard.original === original) {
      if (installedGuard.executable) {
        return verifiedSharedRefGuardEnvironment(paths, hookDir, guard, allowedRef)
      }
    }
    if (pathEntryExists(installed)) {
      let target = installed
      if (lstatSync(installed).isSymbolicLink()) {
        try {
          target = realpathSync(installed)
        } catch {
          target = '(dangling symlink)'
        }
      }
      throw new Error(
        `refusing to replace existing shared ref guard hook ${installed} (resolves to ${target})`,
      )
    }
  } else if (installedGuard !== null) {
    if (installedGuard.executable) {
      return verifiedSharedRefGuardEnvironment(paths, hookDir, guard, allowedRef)
    }
    throw new Error(`shared ref guard is not executable: ${realpathSync(installed)}`)
  } else if (pathEntryExists(installed)) {
    throw new Error(`refusing to replace unrecognized shared ref guard hook ${installed}`)
  }

  try {
    accessSync(existsSync(hookDir) ? hookDir : guardRoot, constants.W_OK)
  } catch {
    throw new Error(`cannot install shared ref guard: hook path is not writable: ${hookDir}`)
  }
  // core.hooksPath is injected into the worker's process environment, not
  // configured for this repository. It therefore reaches every scratch
  // repository the worker touches. Checkout-local hooks are not inherited, so
  // this directory carries the worker-wide push and attribution boundaries too.
  // The complete directory is assembled and synced under a private sibling
  // name. Only one rename publishes it at the path a worker may receive.
  try {
    stageRefGuardDirectory(guardRoot, hookDir, guard, wrapper)
  } catch (error) {
    if (!pathEntryExists(hookDir)) throw error
    const winner = installedRefGuard(installed, guard)
    const expectedOriginal = wrapper === null ? undefined : realpathSync(originalReferenceHook)
    if (
      !winner?.executable ||
      winner.kind !== (wrapper === null ? 'guard' : 'wrapper') ||
      winner.original !== expectedOriginal
    ) {
      throw new Error(`shared ref guard publication raced with an unsafe hook at ${installed}`)
    }
  }

  return verifiedSharedRefGuardEnvironment(paths, hookDir, guard, allowedRef)
}

/** Remove the guard owned by one run. A missing repository or directory is already clean. */
export function removeSharedRefGuard(cwd: string, runId: string): void {
  const directory = refGuardDirectory(cwd)
  if (!directory) return
  const database = db()
  const owner = database
    .query<{ record_id: string; root_id: string }, [string]>(
      `SELECT record_id,COALESCE(parent_run_record_id,record_id) root_id
       FROM run WHERE record_id=?`,
    )
    .get(runId)
  if (!owner) return
  const path = join(directory, owner.record_id)
  rmSync(path, {
    recursive: true,
    force: true,
  })
  settleClaims(database, {
    rootRunId: owner.root_id,
    kind: 'ref_guard',
    state: 'released',
    settledAt: new Date().toISOString(),
    detail: 'shared ref guard directory removed',
    by: { verb: 'ref-guard:removeSharedRefGuard', session: sessionId() },
    allocationKey: path,
  })
}

/**
 * Canonicalise a writable root that may not exist yet. Git may keep a slash
 * branch only in packed-refs, so the loose namespace directory is absent.
 * Realpath the nearest existing ancestor and append the unresolved suffix so
 * symlink containment still holds.
 */
function canonicalWritableRoot(root: string): string {
  let ancestor = resolve(root)
  const suffix: string[] = []
  while (!pathEntryExists(ancestor)) {
    const parent = dirname(ancestor)
    if (parent === ancestor) break
    suffix.unshift(basename(ancestor))
    ancestor = parent
  }
  return join(realpathSync(ancestor), ...suffix)
}

/**
 * Refuse dispatch if the worker can write the hook that constrains its shared ref writes.
 * Writable roots are canonicalised through the realpath of the nearest existing
 * ancestor so a missing directory still compares symlink-safely.
 */
export function assertSharedRefGuardOutsideWritableRoots(
  hookDir: string,
  guardPath: string,
  writableRoots: string[],
): void {
  assertOrchestratorOwnedPathsOutsideWritableRoots(
    [realpathSync(hookDir), realpathSync(guardPath)],
    writableRoots,
    'THE GUARD LIVES OUTSIDE EVERY ROOT THE WORKER CAN WRITE',
  )
}

/** Refuse an orchestrator-owned path that a worker could replace through any granted root. */
export function assertOrchestratorOwnedPathsOutsideWritableRoots(
  paths: string[],
  writableRoots: string[],
  invariant: string,
): void {
  const protectedPaths = paths.map(canonicalWritableRoot)
  for (const root of writableRoots) {
    const canonicalRoot = canonicalWritableRoot(root)
    for (const protectedPath of protectedPaths) {
      const rel = relative(canonicalRoot, protectedPath)
      if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) {
        throw new Error(
          `${invariant} invariant failed: ${protectedPath} is inside writable root ${canonicalRoot}`,
        )
      }
    }
  }
}

function sharedRefGuardEnvironment(
  paths: { commonDir: string },
  hookDir: string,
  allowedRef?: string,
): SharedRefGuardEnvironment {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: hookDir,
    BOTTEGA_GUARDED_GIT_COMMON_DIR: paths.commonDir,
    ...(allowedRef ? { BOTTEGA_ALLOWED_GIT_REF: allowedRef } : {}),
  }
}

function workerBranchNamespaceDirs(
  cwd: string,
  branch: string,
): {
  objects: string
  refDir: string
  reflogDir: string
  heads: string
  logHeads: string
} {
  const paths = linkedWorktreePaths(cwd)
  if (!paths) throw new Error(`cannot resolve shared git roots: ${cwd} is not a linked worktree`)
  const ref = resolve(paths.commonDir, 'refs', 'heads', ...branch.split('/'))
  const reflog = resolve(paths.commonDir, 'logs', 'refs', 'heads', ...branch.split('/'))
  return {
    objects: join(paths.commonDir, 'objects'),
    refDir: dirname(ref),
    reflogDir: dirname(reflog),
    heads: resolve(paths.commonDir, 'refs', 'heads'),
    logHeads: resolve(paths.commonDir, 'logs', 'refs', 'heads'),
  }
}

/**
 * Common immutable objects plus the run branch's ref/reflog directories are the only shared writes.
 * A flat branch necessarily grants all of refs/heads and logs/refs/heads. That is acceptable only
 * because the guard is outside those roots and refuses every ref except the worker's exact branch.
 */
export function workerSharedGitRoots(cwd: string, branch: string): string[] {
  const dirs = workerBranchNamespaceDirs(cwd, branch)
  return [dirs.objects, dirs.refDir, dirs.reflogDir]
}

/**
 * Recursively create the branch namespace directories `workerSharedGitRoots`
 * names when they are missing. Does not create `refs/heads` or `logs/refs/heads`.
 */
export function ensureWorkerBranchNamespaceDirs(cwd: string, branch: string): void {
  const dirs = workerBranchNamespaceDirs(cwd, branch)
  if (dirs.refDir !== dirs.heads) mkdirSync(dirs.refDir, { recursive: true })
  if (dirs.reflogDir !== dirs.logHeads) mkdirSync(dirs.reflogDir, { recursive: true })
}
