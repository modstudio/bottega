// concern: skipped schedule removal policy
/** Decides cleanup actions from observed activation and installation facts. */

export type ScheduleRemovalFacts = {
  retired: boolean
  activationUnits: readonly { name: string; enabled: boolean; active: boolean }[]
  installedUnits: readonly string[]
}

export type ScheduleRemovalDecision = {
  disableUnits: string[]
  removeUnits: string[]
  daemonReload: boolean
}

export function decideScheduleRemoval(facts: ScheduleRemovalFacts): ScheduleRemovalDecision {
  const removeUnits = [...facts.installedUnits]
  return {
    disableUnits: facts.activationUnits.flatMap((unit) =>
      unit.enabled || unit.active ? [unit.name] : [],
    ),
    removeUnits,
    daemonReload: removeUnits.length > 0,
  }
}

/** Remove retired launchd schedules and the opted-out machine sleep schedule. */
export function decideSkippedScheduleRemoval(
  skipReason: string,
  facts: ScheduleRemovalFacts,
): ScheduleRemovalDecision {
  const optedOutMachineSleep = skipReason === 'machine.sleep.provider is unset'
  if (!facts.retired && !optedOutMachineSleep) {
    return { disableUnits: [], removeUnits: [], daemonReload: false }
  }
  return decideScheduleRemoval(facts)
}
