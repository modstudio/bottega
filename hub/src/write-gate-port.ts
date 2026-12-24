// concern: write gate port
/** What a hub text write asks the binary: the machine's prose setting, and where a refusal is counted. Must not know the store or the setting's owner. */

export type WriteGatePort = {
  prose(): { enabled: boolean; displayName: string | null }
  recordRefusal(code: string): void
}

const uninstalled: WriteGatePort = {
  prose: () => ({ enabled: true, displayName: null }),
  recordRefusal: () => {},
}

let installed: WriteGatePort | null = null

/** Installs the port the binary supplies, or clears it with null. */
export function installWriteGatePort(port: WriteGatePort | null): void {
  installed = port
}

export function writeGatePort(): WriteGatePort {
  return installed ?? uninstalled
}
