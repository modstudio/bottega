// concern: config-store-presentation
/** The one CLI and MCP presentation for listed config values. */

import type { ConfigType } from '../../../shared/config-store.ts'

type ConfigValuePresentationInput = {
  path: string
  variable: string
  type: ConfigType
  scope: 'user' | 'space'
  projectId: string | null
  mode: string
  environment: string
  plainValue?: string
  hint: string | null
}

export function presentConfigValue(
  row: Pick<
    ConfigValuePresentationInput,
    | 'path'
    | 'variable'
    | 'type'
    | 'scope'
    | 'projectId'
    | 'mode'
    | 'environment'
    | 'plainValue'
    | 'hint'
  >,
): Record<string, unknown> {
  return {
    path: row.path,
    variable: row.variable,
    type: row.type,
    scope: row.scope,
    source: row.scope,
    projectId: row.projectId,
    mode: row.mode,
    environment: row.environment,
    ...(row.plainValue === undefined ? { hint: row.hint } : { value: row.plainValue }),
  }
}
