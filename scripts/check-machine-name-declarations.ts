import { MACHINE_CONFIG } from '../shared/machine-config.ts'

const MACHINE_NAME_KEYS = new Set([
  'machine.short_name',
  'machine.display_name',
  'machine.former_short_names',
])
const REFERENCING_KEYS = new Set(['machine.wake.ssh_hosts'])

export function undeclaredMachineNameKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const leaf = key.split('.').at(-1)!
    return (
      /(^|_)(name|names|host|hosts)$/.test(leaf) &&
      !MACHINE_NAME_KEYS.has(key) &&
      !REFERENCING_KEYS.has(key)
    )
  })
}

if (import.meta.main) {
  const started = performance.now()
  const invalid = undeclaredMachineNameKeys(Object.keys(MACHINE_CONFIG))
  if (invalid.length)
    throw new Error(
      `machine names belong only to the machine record; remove catalogue declarations: ${invalid.join(', ')}`,
    )
  console.log(
    `machine name declarations have one owner (${Math.ceil(performance.now() - started)}ms)`,
  )
}
