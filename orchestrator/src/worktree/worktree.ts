// concern: read-only worker checkout creation
import { existsSync } from 'node:fs'
import { type HostLoadSample, sampleHostLoad } from '../host-load-sample.ts'
import type { WorktreeTool } from '../project/projects.ts'
import { recordProvisioning as recordRunProvisioning } from './provisioning-measurement.ts'
import type { RecordWorktree } from './worktree-create.ts'
import {
  createReadOnlyWithTool,
  createReadOnlyWorktree,
  resolveSharedReadOnlyWorktree,
} from './worktree-readonly.ts'
import type { Worktree } from './worktree-types.ts'

export function worktreeExists(path: string): boolean {
  return existsSync(path)
}

type CreateWorkerWorktreeOptions = {
  tool: WorktreeTool | null
  cwd: string
  runId: string
  readOnlyBase: string
  record: RecordWorktree
  recordPending?: RecordWorktree
  provisionTimeoutMs?: number
  sharedReviewCommit?: string
  recordSharedFallback?: (reason: string) => void
}

/**
 * The lifecycle read-only creation records, decided from the tool alone.
 *
 * A caller that must name the tree before creation exists — so a half-created
 * checkout is still releaseable — needs the same answer the creator will give.
 */
export function readOnlyWorktreeSource(tool: WorktreeTool | null): NonNullable<Worktree['source']> {
  return tool?.readonly_create ? 'readonly_recipe' : 'clone'
}

export function createReadOnlyWorktreeForTool(input: {
  tool: WorktreeTool | null
  cwd: string
  runId: string
  readOnlyBase: string
  record?: RecordWorktree
  recordPending?: RecordWorktree
  provisionTimeoutMs?: number
}): Worktree {
  const tool = input.tool
  // The dispatch and the source a caller records before creation come from the
  // one decision, so the lifecycle a half-created tree is released by cannot
  // drift from the lifecycle that created it.
  return tool && readOnlyWorktreeSource(tool) === 'readonly_recipe'
    ? createReadOnlyWithTool(
        tool,
        input.cwd,
        input.runId,
        input.readOnlyBase,
        input.record,
        input.recordPending,
      )
    : createReadOnlyWorktree(
        input.cwd,
        input.runId,
        input.readOnlyBase,
        input.record,
        input.tool?.readonly_provision,
        input.provisionTimeoutMs,
        input.recordPending,
      )
}

function createReadOnlyWorkerWorktree(options: CreateWorkerWorktreeOptions): Worktree {
  if (!options.sharedReviewCommit) return createReadOnlyWorktreeForTool(options)
  const resolution = resolveSharedReadOnlyWorktree({
    cwd: options.cwd,
    runId: options.runId,
    commit: options.sharedReviewCommit,
    record: options.record,
    recordPending: options.recordPending,
    provision: options.tool?.readonly_provision,
    provisionTimeoutMs: options.provisionTimeoutMs,
  })
  if (resolution.fallbackReason) options.recordSharedFallback?.(resolution.fallbackReason)
  return resolution.worktree
}

export function recordReadOnlyProvisioning(
  options: Pick<CreateWorkerWorktreeOptions, 'tool' | 'runId'>,
  started: number,
  hostLoad: HostLoadSample,
  outcome: 'ok' | 'failed',
  worktree: Worktree | null,
): void {
  recordRunProvisioning({
    runId: options.runId,
    kind: 'read-only',
    outcome,
    started,
    hostLoad,
    tree: worktree?.path,
    provisions: options.tool?.readonly_provision ?? [],
  })
}

export function createWorkerWorktree(options: CreateWorkerWorktreeOptions): Worktree {
  const started = performance.now()
  const hostLoad = sampleHostLoad()
  let worktree: Worktree | null = null
  let outcome: 'ok' | 'failed' = 'failed'
  try {
    worktree = createReadOnlyWorkerWorktree(options)
    outcome = 'ok'
    return worktree
  } finally {
    recordReadOnlyProvisioning(options, started, hostLoad, outcome, worktree)
  }
}
