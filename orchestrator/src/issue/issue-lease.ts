// concern: filed-issue coordinator lease
/** Owns issue lease acquisition and observation, independently of issue dispatch. */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type KernelLease, projectGitCommonDir, tryKernelLease } from '../project/project-lock.ts'
import { projectByName } from '../project/projects.ts'

function issueLeaseDirectory(): string {
  const platform = projectByName(PLATFORM_SLUG)
  if (!platform) throw new Error(`unknown platform project "${PLATFORM_SLUG}"`)
  return join(projectGitCommonDir(platform.path), 'orch-issue-leases')
}

function leasePath(key: string): string {
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(key)) throw new Error(`invalid task key ${key}`)
  return join(issueLeaseDirectory(), `${key}.lock`)
}

export function acquireIssueLease(key: string): KernelLease | null {
  const path = leasePath(key)
  mkdirSync(dirname(path), { recursive: true })
  const lease = tryKernelLease(path, true)
  if (!lease) return null
  try {
    writeFileSync(
      path,
      `${JSON.stringify({ pid: process.pid, since: new Date().toISOString() })}\n`,
    )
    return lease
  } catch (error) {
    lease.release()
    throw error
  }
}

export function observeIssueLease(key: string): { pid: number | null; process: string } | null {
  try {
    const path = leasePath(key)
    try {
      statSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    const lease = tryKernelLease(path)
    if (lease) {
      lease.release()
      return null
    }
    const holder = JSON.parse(readFileSync(path, 'utf8')) as { pid?: unknown }
    if (typeof holder.pid !== 'number' || !Number.isSafeInteger(holder.pid) || holder.pid <= 0)
      throw new Error('holder PID is missing or invalid')
    return { pid: holder.pid, process: `pid ${holder.pid}` }
  } catch (error) {
    return {
      pid: null,
      process: `a process whose issue lease could not be read (${String(error)})`,
    }
  }
}
