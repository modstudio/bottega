// concern: workflow lifecycle lease decisions
/** Pure lease-ownership decisions shared by command renewal and stage-exit facts. */

type ChangeLease = { ownerSession: string | null; leaseUntil: string | null }

export function changeLeaseHeld(change: ChangeLease, session: string | null, now: number): boolean {
  return (
    change.ownerSession === session &&
    change.leaseUntil !== null &&
    Date.parse(change.leaseUntil) > now
  )
}

/** Decide whether another session owns a lease that is still live at the supplied time. */
export function foreignChangeLeaseHeld(
  change: ChangeLease,
  session: string | null,
  now: number,
): change is ChangeLease & { ownerSession: string; leaseUntil: string } {
  return (
    change.ownerSession !== null &&
    change.ownerSession !== session &&
    change.leaseUntil !== null &&
    Date.parse(change.leaseUntil) > now
  )
}
