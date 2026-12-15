// concern: config entry policy
/** Decides config homes and validates plain hosted setting values. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigHome,
  configHomes,
  DISPLAY_TIMEZONE_KEY,
  isDisplayTimezone,
  isSubscriptionPriceKey,
  type MachineValueSource,
  validateAutonomyEntry,
} from '../../../shared/machine-config.ts'
import {
  configKeyFamilyRefusal,
  configKeyHomeRefusal,
  displayTimezoneInvalidRefusal,
  subscriptionPriceInvalidRefusal,
} from './config-refusals.ts'

export function machineSourceLabel(source: MachineValueSource): string {
  if (source.kind === 'environment') return `environment ${source.name}`
  if (source.kind === 'machine-file') return 'machine.toml'
  return 'default'
}

function acceptedHomes(key: string): readonly ConfigHome[] {
  const homes = configHomes(key)
  if (homes) return homes
  throw configKeyFamilyRefusal(key)
}

function homeLabel(home: ConfigHome): string {
  return home === 'machine' ? 'machine' : `hosted ${home} scope`
}

export function setRemedy(
  key: string,
  home: ConfigHome,
  spaceSlug?: string,
  value = '<value>',
): string {
  const flag =
    home === 'machine' ? ' --machine' : home === 'space' ? ` --space ${spaceSlug ?? '<slug>'}` : ''
  return `${PLATFORM_SLUG} machine config set ${key} ${value}${flag}`
}

function getRemedy(key: string): string {
  const homes = configHomes(key) ?? []
  const flags = [
    ...(homes.includes('machine') ? ['--machine'] : []),
    ...(homes.includes('space') ? ['--space'] : []),
  ]
  const selector = homes.includes('user')
    ? flags.length
      ? ` [${flags.join('|')}]`
      : ''
    : ` ${flags.join('|')}`
  return `${PLATFORM_SLUG} machine config get ${key}${selector}`
}

export function configHome(
  key: string,
  requested?: ConfigHome,
  operation: 'get' | 'set' = 'set',
): ConfigHome {
  const homes = acceptedHomes(key)
  const chosen = requested ?? homes[0]!
  if (homes.includes(chosen)) return chosen
  const home = homes[0]!
  const remedy =
    operation === 'get'
      ? `read it with \`${getRemedy(key)}\``
      : `write it with \`${setRemedy(key, home)}\``
  throw configKeyHomeRefusal(key, homeLabel(chosen), homeLabel(home), remedy)
}

export function validateHostedValue(key: string, value: string): void {
  if (key === DISPLAY_TIMEZONE_KEY) {
    if (!isDisplayTimezone(value)) {
      throw displayTimezoneInvalidRefusal(DISPLAY_TIMEZONE_KEY, value)
    }
    return
  }
  if (key.startsWith('autonomy.')) {
    validateAutonomyEntry(key, value)
    return
  }
  if (isSubscriptionPriceKey(key)) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 0) throw subscriptionPriceInvalidRefusal(key)
  }
}
