// concern: record-machine-credential
/** Defines the machine credential shape crossing the record API JSON boundary. */

export type MachineCredentialWire = {
  id: string
  name: string
  machineId: string
  start: string | null
  createdAt: string
  lastRequest: string | null
}
