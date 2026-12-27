// concern: workflows
/** Validates required lifecycle bindings on stored catalogue steps. */

import {
  LIFECYCLE_STAGES,
  LIFECYCLE_STEP_SETS,
  type LifecycleStage,
} from '../../../shared/lifecycle-stages.ts'

export function lifecycleBindingErrors(item: Record<string, unknown>): string[] {
  const errors: string[] = []
  const slug = String(item.slug ?? '')
  if (item.lifecycle === undefined)
    errors.push(
      `step "${slug}" is missing lifecycle; set lifecycle to one of ${LIFECYCLE_STAGES.join(' | ')}`,
    )
  else if (!(LIFECYCLE_STAGES as readonly unknown[]).includes(item.lifecycle))
    errors.push(
      `step "${slug}" has unknown lifecycle "${String(item.lifecycle)}"; set lifecycle to one of ${LIFECYCLE_STAGES.join(' | ')}`,
    )
  const allowed = (LIFECYCLE_STAGES as readonly unknown[]).includes(item.lifecycle)
    ? (LIFECYCLE_STEP_SETS[item.lifecycle as LifecycleStage] ?? null)
    : null
  if (allowed && item.step === undefined)
    errors.push(
      `step "${slug}" with lifecycle ${item.lifecycle} requires step; set step to one of ${allowed.join(' | ')}`,
    )
  else if (!allowed && item.step !== undefined)
    errors.push(
      `step "${slug}" declares step "${String(item.step)}" without lifecycle plan or review; remove step or set lifecycle to plan or review`,
    )
  else if (allowed && !(allowed as readonly unknown[]).includes(item.step))
    errors.push(
      `step "${slug}" has unknown ${item.lifecycle} step "${String(item.step)}"; set step to one of ${allowed.join(' | ')}`,
    )
  return errors
}
