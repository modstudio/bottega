// concern: config-store-all-provider-check
/** Enumerates and checks every reachable config row without applying precedence. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigProject,
  type ConfigValueOpener,
  type ListedConfig,
  type SelectedConfig,
  openSelectedConfigValue,
} from '../../../shared/config-store-read.ts'
import type {
  ConfigCheckResult,
  ConfigCheckTransport,
  ConfigCheckDeclaration,
} from './provider-check.ts'
import { declaredConfigCheck, runDeclaredConfigCheck } from './provider-check.ts'

export type AllConfigCheckScope = {
  project: string | null
  load(): Promise<ConfigProject>
}

export type AllConfigCheckSpace = { id: string; slug: string }

export type AllConfigCheckRow = ConfigCheckResult & {
  id: string
  space: string
  project: string | null
  scope: ListedConfig['scope']
  mode: string
  environment: string
  deleteCommand?: string
}

export type AllConfigCheckUnreachable = {
  status: 'not-reachable'
  project: string | null
  reason: string
}

export type AllConfigCheckReport = {
  rows: AllConfigCheckRow[]
  unreachable: AllConfigCheckUnreachable[]
}

type ListedRow = { row: ListedConfig; project: string | null }

const NOT_CHECKED_CREDENTIAL_TYPES = new Set([
  'url',
  'username',
  'email',
  'text',
  'integer',
  'boolean',
  'connection-url',
  'password',
])

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

export function configDeleteCommand(input: {
  row: Pick<ListedConfig, 'path' | 'scope' | 'mode' | 'ownerSpaceId'>
  project: string | null
  space: string
  personalSpaceId: string | null
}): string {
  const argv = [PLATFORM_SLUG, 'config', 'delete', input.row.path]
  if (input.project) argv.push('--project', input.project)
  else if (input.row.ownerSpaceId === input.personalSpaceId) argv.push('--account')
  else argv.push('--space', input.space)
  if (input.row.scope === 'space') argv.push('--shared')
  if (input.row.mode !== 'default') argv.push('--mode', input.row.mode)
  return argv.join(' ')
}

function sameAddressSibling(
  listed: readonly ListedRow[],
  selected: ListedConfig,
  declaration: ConfigCheckDeclaration,
): ListedConfig | null {
  if (!('siblingPath' in declaration)) return null
  return (
    listed.find(
      ({ row }) =>
        row.ownerSpaceId === selected.ownerSpaceId &&
        row.path === declaration.siblingPath &&
        row.scope === selected.scope &&
        row.projectId === selected.projectId &&
        row.mode === selected.mode &&
        row.environment === selected.environment,
    )?.row ?? null
  )
}

async function checkListedRow(input: {
  listed: readonly ListedRow[]
  item: ListedRow
  spaces: ReadonlyMap<string, string>
  personalSpaceId: string | null
  load(row: ListedConfig): Promise<SelectedConfig>
  open: ConfigValueOpener
  transport: ConfigCheckTransport
}): Promise<AllConfigCheckRow> {
  const { row } = input.item
  const space = input.spaces.get(row.ownerSpaceId) ?? row.ownerSpaceId
  const common = {
    id: row.id,
    path: row.path,
    space,
    project: input.item.project,
    scope: row.scope,
    mode: row.mode,
    environment: row.environment,
  }
  if (NOT_CHECKED_CREDENTIAL_TYPES.has(row.type))
    return {
      ...common,
      status: 'unchecked',
      reason: 'not a checked credential type',
    }
  const declaration = declaredConfigCheck(row.path)
  if (!declaration)
    return { ...common, status: 'unchecked', reason: 'no check is declared' }
  let value: string
  let siblingUrl: string | undefined
  try {
    value = await openSelectedConfigValue(await input.load(row), input.open)
    const sibling = sameAddressSibling(input.listed, row, declaration)
    if ('siblingPath' in declaration) {
      if (!sibling)
        return {
          ...common,
          status: 'unchecked',
          reason: `same-address sibling ${declaration.siblingPath} is missing`,
        }
      siblingUrl = await openSelectedConfigValue(await input.load(sibling), input.open)
    }
  } catch (error) {
    return { ...common, status: 'unchecked', reason: reason(error) }
  }
  const checked = await runDeclaredConfigCheck({
    path: row.path,
    value,
    siblingUrl,
    transport: input.transport,
  })
  const result: AllConfigCheckRow = { ...common, ...checked }
  if (result.status === 'refused')
    result.deleteCommand = configDeleteCommand({
      row,
      project: input.item.project,
      space,
      personalSpaceId: input.personalSpaceId,
    })
  return result
}

async function mapConcurrent<T, R>(
  values: readonly T[],
  concurrency: number,
  map: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (next < values.length) {
        const index = next
        next += 1
        results[index] = await map(values[index]!)
      }
    }),
  )
  return results
}

export async function checkAllConfigRows(input: {
  scopes: readonly AllConfigCheckScope[]
  spaces: readonly AllConfigCheckSpace[]
  personalSpaceId: string | null
  list(project: ConfigProject): Promise<ListedConfig[]>
  load(row: ListedConfig): Promise<SelectedConfig>
  open: ConfigValueOpener
  transport: ConfigCheckTransport
}): Promise<AllConfigCheckReport> {
  const listed = new Map<string, ListedRow>()
  const unreachable: AllConfigCheckUnreachable[] = []
  await Promise.all(
    input.scopes.map(async (scope) => {
      try {
        for (const row of await input.list(await scope.load()))
          if (!listed.has(row.id))
            listed.set(row.id, {
              row,
              project: row.projectId === null ? null : scope.project,
            })
      } catch (error) {
        unreachable.push({
          status: 'not-reachable',
          project: scope.project,
          reason: reason(error),
        })
      }
    }),
  )
  const items = [...listed.values()]
  const spaces = new Map(input.spaces.map((space) => [space.id, space.slug]))
  return {
    rows: await mapConcurrent(items, 8, (item) =>
      checkListedRow({
        listed: items,
        item,
        spaces,
        personalSpaceId: input.personalSpaceId,
        load: input.load,
        open: input.open,
        transport: input.transport,
      }),
    ),
    unreachable,
  }
}
