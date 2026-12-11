// concern: pull-request admission
/** Refuses a landing pass requested from a worker session. Knows the depth marker of a session; must not know which refusal is being passed. */
import { refusal, renderRefusal } from '../../../shared/refusal.ts'

/** A worker session may not pass a landing refusal: that call belongs to the architect. */
export function refuseWorkerSessionPass(): void {
  if (process.env.BOTTEGA_DEPTH === undefined) return
  throw new Error(
    renderRefusal(
      refusal(
        'pull-request.triage-override-architect-only',
        'refusing a landing override from a worker session: BOTTEGA_DEPTH is set',
        {
          kind: 'edit',
          text: 'ask the architect session to rerun the command with the override; workers never land',
        },
      ),
    ),
  )
}
