// concern: config name routing
/** Purely distinguishes registered setting keys from typed value paths. */

import { parseConfigPath } from '../../../shared/config-store.ts'
import {
  type ConfigHome,
  DISPLAY_TIMEZONE_KEY,
  MACHINE_CONFIG,
} from '../../../shared/machine-config.ts'
import * as configEntryPolicy from './config-entry-policy.ts'

export type ConfigNameRoute =
  | { kind: 'setting'; key: string; home: ConfigHome }
  | { kind: 'value'; path: string }

export type ConfigRouteFlags = {
  machine?: boolean
  space?: boolean
}

const SETTING_GRAMMAR = [
  ...Object.keys(MACHINE_CONFIG),
  'autonomy.*',
  DISPLAY_TIMEZONE_KEY,
  'subscription.<harness>.monthly_usd',
].join(', ')

function invalidName(name: string, pathProblem?: string): Error {
  const pathGrammar =
    pathProblem ?? 'config path must have two or three lower-case slug segments separated by /'
  return new Error(
    `config path ${name} is invalid: ${pathGrammar}; alternatively use a registered setting key (${SETTING_GRAMMAR})`,
  )
}

export function routeConfigName(name: string, flags: ConfigRouteFlags = {}): ConfigNameRoute {
  if (flags.machine && flags.space)
    throw new Error('--machine and --space are mutually exclusive for configuration settings')

  if (name.includes('/')) {
    if (flags.machine) throw new Error('--machine accepts setting keys, not value paths')
    try {
      parseConfigPath(name)
    } catch (error) {
      throw invalidName(name, error instanceof Error ? error.message : String(error))
    }
    return { kind: 'value', path: name }
  }

  const requested: ConfigHome | undefined = flags.machine
    ? 'machine'
    : flags.space
      ? 'space'
      : undefined
  const home = configEntryPolicy.configHome(name, requested)
  return { kind: 'setting', key: name, home }
}
