// concern: calibration-port
/** Knows the calibration evidence routing consumes. Must import only the refusal builders. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

export type Calibration = { precision: number | null }
export type CalibrationProvider = (
  lens: string,
  agent: string,
  model: string,
  baseUrl: string | null | undefined,
) => Calibration

let provider: CalibrationProvider | null = null

export function registerCalibrationProvider(next: CalibrationProvider): void {
  provider = next
}

export function calibrationFor(
  lens: string,
  agent: string,
  model: string,
  baseUrl: string | null | undefined,
): Calibration {
  if (!provider) {
    throw new RefusalError(
      refusal(
        'runtime.calibration-provider-unregistered',
        'refusing calibration lookup: standard calibration provider is not registered; routing consumes review calibration through its registered evidence port',
        { kind: 'edit', text: 'call registerStandardRuntime() before routing' },
      ),
    )
  }
  return provider(lens, agent, model, baseUrl)
}
