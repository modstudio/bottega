import { AsyncLocalStorage } from 'node:async_hooks'
import type { Command } from 'commander'

export type CommandSpace = 'space' | 'owner' | 'none' | 'project-or-space'

export const commandSpaces: Readonly<Record<string, CommandSpace>> = {
  'config get': 'project-or-space',
  'config list': 'project-or-space',
  'config check': 'project-or-space',
  'config run': 'project-or-space',
  'config set': 'space',
  'config delete': 'space',
  'config migrate': 'space',
  'config help': 'none',
  'machine config help': 'none',
  'machine config get': 'none',
  'machine config set': 'none',
  'machine config list': 'none',
  'machine config delete': 'none',
  'machine config machine help': 'none',
  'machine config machine show': 'none',
  'machine config machine credentials': 'space',
  'machine config machine init': 'space',
  'machine config machine register': 'space',
  'machine config machine trust': 'space',
  'machine config machine revoke': 'space',
  'machine config machine approve': 'space',
  'machine config machine join': 'space',
  'machine config machine join status': 'space',
  'machine config machine anchor': 'space',
  'machine config machine recover': 'space',
  'machine approve': 'space',
  'machine join': 'space',
  'machine join status': 'space',
  'machine anchor': 'space',
  'machine recover': 'space',
}

export const commandSpaceOption = {
  flags: '--space <slug|id>',
  description: 'select a record space by slug or id',
}

type SelectableCommandSpace = Exclude<CommandSpace, 'none'>

const invocationSpace = new AsyncLocalStorage<{
  requested?: string
  declaration?: SelectableCommandSpace
}>()

export function withRequestedSpace<T>(
  requested: string | undefined,
  run: () => T,
  declaration?: SelectableCommandSpace,
): T {
  return invocationSpace.run({ requested, declaration }, run)
}

export function requestedSpace(): string | undefined {
  return invocationSpace.getStore()?.requested
}

export function requestedSpaceDeclaration(): SelectableCommandSpace | undefined {
  return invocationSpace.getStore()?.declaration
}

export function addCommandSpaceHelp(command: Command, publicPath: string): void {
  const declaration = commandSpaces[publicPath]
  if (declaration && declaration !== 'none') {
    command.addHelpText(
      'after',
      `\n  ${commandSpaceOption.flags}  ${commandSpaceOption.description}`,
    )
  }
  for (const child of command.commands) addCommandSpaceHelp(child, `${publicPath} ${child.name()}`)
}
