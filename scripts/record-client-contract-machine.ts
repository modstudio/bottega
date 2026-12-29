// concern: released record client contract machine name samples
/** Keeps machine-name request examples together for released-client replay. */

export const MACHINE_NAMES = [
  'listMachineNames',
  'lookupMachineRetirement',
  'renameMachine',
  'resolveMachineName',
  'retireMachine',
] as const

export function machineNameArguments(id: string) {
  return {
    listMachineNames: () => [],
    lookupMachineRetirement: () => ['sample'],
    renameMachine: () => [{ machineId: id, name: 'sample' }],
    resolveMachineName: () => ['sample'],
    retireMachine: () => ['sample'],
  }
}
