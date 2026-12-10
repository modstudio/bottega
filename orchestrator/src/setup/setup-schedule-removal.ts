// concern: skipped schedule removal policy
/** Decides cleanup actions from observed activation and installation facts. */

export type ScheduleRemovalFacts = {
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

/** Remove only the opted-out machine sleep schedule; other skip reasons preserve prior installs. */
export function decideSkippedScheduleRemoval(
  label: string,
  skipReason: string,
  facts: ScheduleRemovalFacts,
): ScheduleRemovalDecision {
  if (label !== 'com.user.machine-sleep' || skipReason !== 'machine.sleep.provider is unset') {
    return { disableUnits: [], removeUnits: [], daemonReload: false }
  }
  return decideScheduleRemoval(facts)
}
