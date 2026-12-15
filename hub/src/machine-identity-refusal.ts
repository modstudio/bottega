import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { type Refusal, refusal } from '../../shared/refusal.ts'

/** Build the refusal shared by every daily-totals writer that finds no stored machine identity. */
export const machineIdentityMissingRefusal = (): Refusal =>
  refusal(
    'hub.machine-identity-missing',
    'refusing to write daily totals without a machine identity',
    { kind: 'edit', text: `run \`${PLATFORM_SLUG} machine migrate\`, then rerun the command` },
  )
