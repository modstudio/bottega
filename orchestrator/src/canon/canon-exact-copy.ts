// concern: canon-exact-copy
/** Proves that a recorded mirror publication applies precisely the current hydration plan. */

import type { Database } from 'bun:sqlite'
import { gitAt } from '../../../shared/git.ts'
import { splitNulPaths } from '../../../shared/git-path-list.ts'
import { forkPointOrThrow } from '../../../shared/lineage-git.ts'
import { db } from '../database/db.ts'
import type { Project } from '../project/projects.ts'
import { CANON_MIRROR_JOB, canonMirrorPublicationBranch } from '../run/synthetic-lifecycle-job.ts'
import { collectCanonTreeAtTreeish } from './canon-files.ts'
import {
  emptyStoreHydrationRefusal,
  type HydrationPlan,
  hydrationDrift,
  planHydration,
} from './canon-hydrate.ts'
import { storedRepositoryCanonRows } from './canon-stored-rows.ts'

export type CanonExactCopy = { exact: true } | { exact: false; reason: string }
type Entry = { path: string; mode: string }
type CopyFacts = {
  branches: readonly (string | null)[]
  branch: string
  projectRowCount: number
  plan: HydrationPlan
  changed: readonly Entry[]
  merged: readonly Entry[]
  mergedPlan: HydrationPlan
}

function refusal(reason: string): CanonExactCopy {
  return { exact: false, reason }
}

function identityRefusal(branches: CopyFacts['branches'], branch: string): string | null {
  if (branches.length === 0) return 'commit is not recorded by this project’s canon mirror'
  if (!branches.includes(branch)) return 'branch does not match the recorded canon publication'
  return null
}

export function decideCanonExactCopy(input: CopyFacts | { problem: string }): CanonExactCopy {
  if ('problem' in input) return refusal(input.problem)
  const identity = identityRefusal(input.branches, input.branch)
  if (identity) return refusal(identity)
  if (
    emptyStoreHydrationRefusal({
      projectRowCount: input.projectRowCount,
      deleteCount: input.plan.deletes.length,
    })
  )
    return refusal('the store holds no project canon and hydration would delete canon')
  if (input.changed.length === 0) return refusal('the commit changes no paths')
  const planned = new Set(hydrationDrift(input.plan).map(({ path }) => path))
  const changed = new Set(input.changed.map(({ path }) => path))
  const extra = input.changed.find(({ path }) => !planned.has(path))
  if (extra) return refusal(`unexpected changed path ${JSON.stringify(extra.path)}`)
  const extraMerged = input.merged.find(({ path }) => !planned.has(path))
  if (extraMerged) return refusal(`unexpected merged path ${JSON.stringify(extraMerged.path)}`)
  const missing = [...planned].find((path) => !changed.has(path))
  if (missing !== undefined) return refusal(`missing hydration path ${JSON.stringify(missing)}`)
  const [drift] = hydrationDrift(input.mergedPlan, planned)
  if (drift) return refusal(`merge result differs from hydration at ${JSON.stringify(drift.path)}`)
  const wrongMode = [...input.changed, ...input.merged].find(
    ({ mode }) => !['000000', '100644', '120000'].includes(mode),
  )
  if (wrongMode)
    return refusal(`unsupported mode ${wrongMode.mode} at ${JSON.stringify(wrongMode.path)}`)
  return { exact: true }
}

type CopyTarget = { project: Project; cwd: string; branch: string; commit: string }
type CanonRows = Awaited<ReturnType<typeof storedRepositoryCanonRows>>

function exactCopyGit(cwd: string, args: readonly string[]) {
  return gitAt(cwd, ['--no-replace-objects', ...args])
}

function readGit(cwd: string, args: string[]): string {
  const result = exactCopyGit(cwd, args)
  if (result.code !== 0) throw new Error(`git ${args[0]} failed (exit ${result.code})`)
  return result.stdout
}

function changes(cwd: string, before: string, after: string): Entry[] {
  const fields = splitNulPaths(
    readGit(cwd, [
      'diff',
      '--raw',
      '--no-renames',
      '--no-ext-diff',
      '--no-relative',
      '--ignore-submodules=none',
      '-z',
      before,
      after,
      '--',
    ]),
  )
  const entries: Entry[] = []
  for (let index = 0; index < fields.length; index += 2) {
    const mode = /^:[0-7]{6} ([0-7]{6}) /.exec(fields[index]!)?.[1]
    const path = fields[index + 1]
    if (!mode || !path || path.includes('\uFFFD'))
      throw new Error('cannot read exact changed entries')
    entries.push({ path, mode })
  }
  return entries
}

export function checkCanonExactCopy(
  { project, cwd, branch, commit }: CopyTarget,
  rows: CanonRows,
  database: Database = db(),
): CanonExactCopy {
  try {
    const branches = database
      .query<{ launch_key: string | null }, [string, string, string]>(
        'SELECT launch_key FROM run WHERE project_record_id=? AND job=? AND head_commit=?',
      )
      .all(project.recordId, CANON_MIRROR_JOB, commit)
      .map(({ launch_key }) => canonMirrorPublicationBranch(CANON_MIRROR_JOB, launch_key))
    const identity = identityRefusal(branches, branch)
    if (identity) return refusal(identity)
    if (!project.settings.trunk) return refusal('the project has no registered landing branch')
    const landing = readGit(cwd, [
      'rev-parse',
      '--verify',
      `refs/remotes/origin/${project.settings.trunk}^{commit}`,
    ]).trim()
    const mergeBase = forkPointOrThrow(cwd, landing, commit, (repo, args) => {
      const result = exactCopyGit(repo, args)
      return { exitCode: result.code, output: result.stdout.trim() }
    })
    const tree = collectCanonTreeAtTreeish(cwd, landing)
    const mergedTree = readGit(cwd, ['merge-tree', '--write-tree', landing, commit]).trim()
    return decideCanonExactCopy({
      branches,
      branch,
      projectRowCount: rows.filter(({ subject }) => subject === project.name).length,
      plan: planHydration({ rows, tree }),
      changed: changes(cwd, mergeBase, commit),
      merged: changes(cwd, landing, mergedTree),
      mergedPlan: planHydration({ rows, tree: collectCanonTreeAtTreeish(cwd, mergedTree) }),
    })
  } catch (cause) {
    return decideCanonExactCopy({
      problem: `could not verify the canon copy: ${(cause as Error).message}`,
    })
  }
}

export async function checkStoredCanonExactCopy(
  target: CopyTarget,
  database: Database,
): Promise<CanonExactCopy> {
  try {
    return checkCanonExactCopy(
      target,
      await storedRepositoryCanonRows(target.project.name, database),
      database,
    )
  } catch {
    return decideCanonExactCopy({
      problem:
        'could not read authoritative canon; verify record access and retry the canon mirror',
    })
  }
}
