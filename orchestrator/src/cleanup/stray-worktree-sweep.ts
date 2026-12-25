// concern: stray worktree directory sweep
/** Applies the shared archive decision under the project's cleanup lock. */
import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { namedProjectTreePaths } from '../close/tree-keep.ts'
import { treeProcessCwdHold } from '../close/tree-process-cwd-hold.ts'
import { liveWorktreeSharers } from '../resources/resource-ownership.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { type CleanupPresentation, withCleanupLock } from './cleanup.ts'
import {
  archiveStrayWorktreeDirectory,
  inventoryStrayWorktreeDirectories,
  type StrayWorktreeDirectory,
  type StrayWorktreeProject,
} from './stray-worktree-inventory.ts'

type SweepInput = {
  projects: StrayWorktreeProject[]
  database: Database
  dryRun: boolean
  presentation: Pick<CleanupPresentation, 'log' | 'error'>
  nowMs?: number
}

async function archiveDirectory(
  input: SweepInput,
  project: StrayWorktreeProject,
  directory: StrayWorktreeDirectory,
  description: string,
): Promise<boolean> {
  try {
    let failed = false
    const cursorWorktrees = await openCursorWorktrees()
    withCleanupLock(project.path, `archive ${description}`, directory.path, () => {
      const refreshed = inventoryStrayWorktreeDirectories({
        project,
        database: input.database,
        nowMs: Date.now(),
      })
      const candidate = refreshed.directories.find((item) => item.path === directory.path)
      if (refreshed.errors.length || candidate?.decision.action !== 'archive') {
        const reason = refreshed.errors[0] ?? candidate?.decision.action ?? 'directory is absent'
        input.presentation.log(`kept ${description}; refreshed decision ${reason}`)
        return
      }
      const sharers = liveWorktreeSharers(input.database, {
        record_id: '',
        worktree: directory.path,
      })
      if (sharers.length > 0) {
        input.presentation.log(
          `kept ${description}; live run(s) ${sharers.map(({ record_id }) => record_id).join(', ')} share it`,
        )
        return
      }
      const namedPaths = namedProjectTreePaths(project.name, cursorWorktrees, input.database)
      if (namedPaths.has(realpathSync(directory.path))) {
        input.presentation.log(`kept ${description}; named by an open cursor or live run`)
        return
      }
      const processHold = treeProcessCwdHold({
        runId: directory.name,
        worktree: directory.path,
        treeAbsent: false,
      })
      if (processHold) {
        input.presentation.log(`kept ${description}; ${processHold.detail}`)
        return
      }
      const result = archiveStrayWorktreeDirectory({ directory: candidate })
      if (result.ok) input.presentation.log(`archived ${description} at ${result.destination}`)
      else {
        failed = true
        input.presentation.error(`could not archive ${description}: ${result.error}`)
      }
    })
    return failed
  } catch (error) {
    input.presentation.error(
      `could not archive ${description}: ${String((error as Error).message ?? error)}`,
    )
    return true
  }
}

async function sweepDirectory(
  input: SweepInput,
  project: StrayWorktreeProject,
  directory: StrayWorktreeDirectory,
): Promise<boolean> {
  const description = `stray directory ${project.name} ${directory.path}`
  if (directory.decision.action !== 'archive') {
    const end =
      'expiresAt' in directory.decision
        ? `; expires ${directory.decision.expiresAt}`
        : `; owner ${directory.decision.owner}`
    input.presentation.log(
      `${input.dryRun ? 'would keep' : 'kept'} ${description}; decision ${directory.decision.action}${end}${directory.reason ? `: ${directory.reason}` : ''}`,
    )
    return false
  }
  if (input.dryRun) {
    input.presentation.log(`would archive ${description}`)
    return false
  }
  return archiveDirectory(input, project, directory, description)
}

export async function sweepStrayWorktreeDirectories(input: SweepInput): Promise<boolean> {
  let failed = false
  const nowMs = input.nowMs ?? Date.now()
  for (const project of input.projects) {
    const inventory = inventoryStrayWorktreeDirectories({
      project,
      database: input.database,
      nowMs,
    })
    for (const error of inventory.errors) {
      failed = true
      input.presentation.error(error)
    }
    for (const directory of inventory.directories)
      failed = (await sweepDirectory(input, project, directory)) || failed
  }
  return failed
}
