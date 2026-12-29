import type { Command } from 'commander'
import { commandSpaceOption, commandSpaces } from '../../../shared/command-space.ts'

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
