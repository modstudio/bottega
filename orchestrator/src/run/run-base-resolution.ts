// concern: run-base-resolution
/** Resolves a run base and adds both durable and readable identities to a resume refusal. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import { resolveBase } from '../git/git-environment.ts'
import { resolveNewTreeBase } from '../worktree/trunk-base-choice.ts'
import { readOnlyBaseProjectPath } from './run-project-context.ts'

/** Validate and resolve the launch base shared by reader and writer dispatch. */
export function prepareRunBase(input: {
  job: string
  base?: string
  automaticFailover?: boolean
  readsRepo: boolean
  writesRepo: boolean
  resumeWorktreePresent: boolean
  resumeReadOnlyBase?: string
  reviewCommit?: string
  carry?: boolean
  cwd: string
  projectName?: string
  resumeParent?: string
  launchBase?: string
}): string | null {
  if (input.base) {
    const internalRepositoryFailover = input.automaticFailover && input.readsRepo
    if (input.job !== 'implement' && input.job !== 'fix' && !internalRepositoryFailover) {
      throw new Error('--base is only valid for the implement and fix jobs')
    }
  }
  const readOnlyBase =
    input.readsRepo && !input.writesRepo && !input.resumeWorktreePresent
      ? resolveNewTreeBase({
          cwd: input.cwd,
          ref: input.resumeReadOnlyBase ?? input.reviewCommit ?? input.base ?? null,
          carry: Boolean(input.carry),
          automaticFailover: input.automaticFailover,
          registeredProjectPath: readOnlyBaseProjectPath(input.projectName, input.cwd),
        })
      : null
  if (shouldResolveRunBase(input.base, readOnlyBase)) {
    resolveRunBase({
      cwd: input.cwd,
      base: input.base,
      resumeParent: input.resumeParent,
      launchBase: input.launchBase,
    })
  }
  return readOnlyBase
}

export function shouldResolveRunBase(
  base: string | undefined,
  readOnlyBase: string | null,
): base is string {
  return base !== undefined && readOnlyBase === null
}

export function resolveRunBase(
  input: { cwd: string; base: string; resumeParent?: string; launchBase?: string },
  database: Database = db(),
  resolve: (cwd: string, base: string) => string = resolveBase,
): void {
  try {
    resolve(input.cwd, input.base)
  } catch (error) {
    const root = input.resumeParent
      ? (database
          .query('SELECT launch_base,base_commit FROM run WHERE record_id=?')
          .get(input.resumeParent) as {
          launch_base: string | null
          base_commit: string | null
        } | null)
      : null
    const recordedCommit = root?.base_commit ?? (input.launchBase ? input.base : null)
    const launchBranch = root?.launch_base ?? input.launchBase
    if (!recordedCommit) throw error
    throw new Error(
      `cannot resolve recorded base commit ${recordedCommit} ` +
        `for launch branch ${launchBranch ?? '(none)'}: ${(error as Error).message}`,
    )
  }
}
