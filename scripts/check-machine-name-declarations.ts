import { MACHINE_CONFIG } from '../shared/machine-config.ts'

const MACHINE_NAME_KEYS = new Set([
  'machine.short_name',
  'machine.display_name',
  'machine.former_short_names',
])
const SSH_HOST_ENTRY_KEYS = new Set(['machine.ssh.addresses'])
const REFERENCING_KEYS = new Set(['machine.wake.ssh_hosts', 'model_host.ssh_alias'])

export function undeclaredMachineNameKeys(keys: readonly string[]): string[] {
  return keys.filter((key) => {
    const leaf = key.split('.').at(-1)!
    return (
      /(^|_)(name|names|host|hosts|hostname|hostnames|alias|aliases|address|addresses)$/.test(
        leaf,
      ) &&
      !MACHINE_NAME_KEYS.has(key) &&
      !SSH_HOST_ENTRY_KEYS.has(key) &&
      !REFERENCING_KEYS.has(key)
    )
  })
}

if (import.meta.main) {
  const started = performance.now()
  const invalid = undeclaredMachineNameKeys(Object.keys(MACHINE_CONFIG))
  if (invalid.length)
    throw new Error(
      `SSH host names and addresses belong only to signed host entries; remove catalogue declarations: ${invalid.join(', ')}`,
    )
  console.log(
    `machine name declarations have one owner (${Math.ceil(performance.now() - started)}ms)`,
  )
}
