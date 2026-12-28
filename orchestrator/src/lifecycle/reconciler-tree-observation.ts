// concern: lifecycle machine observations for a recorded tree

import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { gitRaw, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { isAncestorOrThrow } from '../lineage/lineage-git.ts'
import { processTableSnapshot, processWorkingDirectories } from '../resources/process-inventory.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import { branchTip, unmergedBranch } from '../worktree/worktree-remove.ts'
import type { ChangeTreeRow } from './change-tree-recorded-rows.ts'
import type { ReleaseObservation } from './may-release.ts'
import { filterProcessClaims, ownServiceGroups } from './tree-services.ts'

function processClaims(
  path: string,
  children: readonly LifecycleResourceRecord[],
  machine: string,
): { ids: string[]; durationMs: number } {
  const started = performance.now()
  const tree = existsSync(path) ? realpathSync(path) : resolve(path)
  const observed = processWorkingDirectories()
  if (observed.error) throw new Error(`process cwd scan failed: ${observed.error}`)
  const snapshot = processTableSnapshot()
  const excluded = new Set([
    process.pid,
    ...(snapshot.error ? [] : ancestorChain(process.pid, snapshot.facts)),
  ])
  const processFacts = new Map(snapshot.facts.map((fact) => [fact.pid, fact]))
  const serviceGroups = snapshot.error
    ? new Set<number>()
    : ownServiceGroups(
        children.filter((child) => child.kind === 'service' && child.machine === machine),
        {
          alive: (pid) => processFacts.has(pid),
          groupAlive: (pgid) => snapshot.facts.some((fact) => fact.pgid === pgid),
          startTime: (pid) => processFacts.get(pid)?.startTime ?? null,
        },
      )
  const ids = filterProcessClaims({
    tree,
    cwdByPid: observed.values,
    processFacts: snapshot.facts,
    excludedPids: excluded,
    ownGroups: serviceGroups,
  })
  return { ids, durationMs: performance.now() - started }
}

function hasBranch(row: ChangeTreeRow): boolean {
  const { branch, observed } = row.tree
  return Boolean(branch && (observed !== 'absent' || branchTip(row.projectPath, branch)))
}

function branchLanded(row: ChangeTreeRow): boolean {
  return isAncestorOrThrow(row.projectPath, row.tree.branch!, `origin/${row.landingBranch}`)
}

export function observesLandedBranch(row: ChangeTreeRow): boolean {
  return hasBranch(row) && branchLanded(row)
}

export function observe(
  row: ChangeTreeRow,
): ReleaseObservation & { cwdScanMs: number; processIds: string[] } {
  const present = row.tree.path
    ? observedChangeWorktree(worktreeListPorcelainZ(row.projectPath), row.tree.path)
    : null
  const processes = row.tree.path
    ? processClaims(row.tree.path, row.children ?? [], row.tree.machine)
    : { ids: [], durationMs: 0 }
  const branch = row.tree.branch
  const branchPresent = hasBranch(row)
  return {
    present: present !== null,
    lockReason: present?.lockReason ?? null,
    dirty:
      row.tree.path && existsSync(row.tree.path)
        ? gitRaw(['status', '--porcelain=v1', '-z', '--untracked-files=all'], row.tree.path)
            .split('\0')
            .filter(Boolean)
        : [],
    landed: branchPresent && branchLanded(row),
    unpushed:
      branchPresent && branch ? (unmergedBranch(row.projectPath, branch, null)?.count ?? 0) : 0,
    cwdScanMs: processes.durationMs,
    processIds: processes.ids,
  }
}
