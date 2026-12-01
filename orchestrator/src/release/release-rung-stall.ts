// concern: release rung stall policy
/** Pure release-rung bounds, stall vocabulary, filenames, and operator messages. */

export const RELEASE_RUNG_STALLED_EXIT_CODE = 124
const DEFAULT_RELEASE_RUNG_IDLE_MS = 5 * 60_000
const DEFAULT_RELEASE_RUNG_TOTAL_MS = 20 * 60_000
export const MAX_RELEASE_RUNG_BOUND_MS = 21_600_000

export type StallBound = 'idle' | 'total' | 'parent' | 'parent-gone'

export type ReleaseRungStall = {
  bound: StallBound
  boundMs: number
  idleSeconds?: number
  logPath: string
}

const STALL_PREFIX = 'release rung stalled:'

function safePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'rung'
}

export function releaseRungBounds(rung: { idleMs?: number; totalMs?: number }): {
  idleMs: number
  totalMs: number
} {
  return {
    idleMs: rung.idleMs ?? DEFAULT_RELEASE_RUNG_IDLE_MS,
    totalMs: rung.totalMs ?? DEFAULT_RELEASE_RUNG_TOTAL_MS,
  }
}

export function releaseRungLogFileName(project: string, rung: string, startedAt: Date): string {
  const stamp = startedAt.toISOString().replaceAll(':', '-').replace('.000Z', 'Z')
  return `${safePart(project)}-${safePart(rung)}-${stamp}.log`
}

export function releaseRungStalledMessage(rung: string, stall: ReleaseRungStall): string {
  return `release rung ${rung} stalled on its ${stall.bound} bound after ${stall.boundMs}ms; log ${stall.logPath}`
}

export function releaseRungStallVerdict(stall: ReleaseRungStall): string {
  const parentGone = stall.bound === 'parent-gone' ? ' (parent is gone)' : ''
  const idleSeconds = stall.idleSeconds === undefined ? 'unmeasured' : stall.idleSeconds.toFixed(3)
  return `${STALL_PREFIX} bound=${stall.bound} valueMs=${stall.boundMs} idleSeconds=${idleSeconds} log=${stall.logPath}; stalled${parentGone}`
}

export function parseReleaseRungStall(output: string): ReleaseRungStall | null {
  const escaped = STALL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = output.match(
    new RegExp(
      `${escaped} bound=(idle|total|parent|parent-gone) valueMs=(\\d+) idleSeconds=(unmeasured|\\d+(?:\\.\\d+)?) log=(.+); stalled(?:\\s|$)`,
    ),
  )
  if (!match) return null
  return {
    bound: match[1] as StallBound,
    boundMs: Number(match[2]),
    ...(match[3] === 'unmeasured' ? {} : { idleSeconds: Number(match[3]) }),
    logPath: match[4]!,
  }
}

/**
 * Whether a failed signal means nothing is left to signal. macOS answers EPERM rather than
 * ESRCH when every process in the target group has exited but is not yet reaped.
 */
export function nothingLeftToSignal(code: string | undefined): boolean {
  return code === 'ESRCH' || code === 'EPERM'
}
