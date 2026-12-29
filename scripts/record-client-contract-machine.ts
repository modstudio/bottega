// concern: released record client contract machine name samples
/** Keeps machine-name request examples together for released-client replay. */

export const MACHINE_NAMES = [
  'listMachineNames',
  'renameMachine',
  'resolveMachineName',
  'retireMachine',
] as const

export function machineNameArguments(id: string) {
  return {
    listMachineNames: () => [],
    renameMachine: () => [{ machineId: id, name: 'sample' }],
    resolveMachineName: () => ['sample'],
    retireMachine: () => ['sample'],
  }
}
