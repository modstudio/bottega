// concern: settings machine apply runtime
/** Applies machine settings with the setup-owned live harness fact. */

import {
  currentInstalledMcpHarnesses,
  currentInUseHarnesses,
} from '../setup/setup-in-use-harnesses-runtime.ts'
import { applyMachineSettings } from './settings-machine-apply.ts'

export function applyCurrentMachineSettings(input: { check: boolean }) {
  return applyMachineSettings(input, {
    inUseHarnesses: currentInUseHarnesses,
    installedMcpHarnesses: currentInstalledMcpHarnesses,
  })
}
