// concern: workflows
/** Owns class-measurement vocabulary and reads it from a closed cursor trail. */

import type { ClosedStep } from './workflow-cursor-trail.ts'

export const CLASS_MEASUREMENT_STEP = 'measure-class'
const buildSteps = new Set(['build', 'implement-fix'])
export const isBuildStep = (slug: string): boolean => buildSteps.has(slug)
export const CLASS_MEASUREMENT_EVIDENCE = {
  className: '--class',
  command: '--command',
  execId: '--exec',
  count: '--count',
} as const

export type TrailClassMeasurement = {
  className: string
  command: string
  count: number
  execId?: number
  implementClosedAt?: string
}

export function classMeasurementFromClosedSteps(
  closed: readonly ClosedStep[],
): TrailClassMeasurement | null {
  const measured = closed.find((step) => step.slug === CLASS_MEASUREMENT_STEP)
  if (!measured) return null
  const values = Object.fromEntries(
    (measured.evidence ?? []).map((item) => [item.flag, item.value]),
  )
  const className = values[CLASS_MEASUREMENT_EVIDENCE.className]?.trim()
  const command = values[CLASS_MEASUREMENT_EVIDENCE.command]
  const countValue = values[CLASS_MEASUREMENT_EVIDENCE.count]
  if (!className || !command || !countValue || !/^\d+$/.test(countValue)) return null
  const count = Number(countValue)
  if (!Number.isSafeInteger(count)) return null
  const execIdValue = values[CLASS_MEASUREMENT_EVIDENCE.execId]
  const execId = execIdValue && /^\d+$/.test(execIdValue) ? Number(execIdValue) : undefined
  const implementClosedAt = closed.findLast(
    ({ slug, skipped }) => !skipped && buildSteps.has(slug),
  )?.at
  return {
    className,
    command,
    count,
    ...(execId !== undefined && Number.isSafeInteger(execId) ? { execId } : {}),
    ...(implementClosedAt ? { implementClosedAt } : {}),
  }
}
