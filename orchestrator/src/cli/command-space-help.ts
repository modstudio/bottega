import type { Command } from 'commander'
import {
  commandSpaceOption,
  commandSpaces,
  commandsRequiringSpace,
  requestedSpace,
} from '../../../shared/command-space.ts'

export function addCommandSpaceHelp(command: Command, publicPath: string): void {
  const declaration = commandSpaces[publicPath]
  const required = commandsRequiringSpace.has(publicPath)
  if (required)
    command.hook('preAction', () => {
      if (requestedSpace() === undefined)
        command.error("error: required option '--space <slug>' not specified", {
          code: 'commander.missingMandatoryOptionValue',
        })
    })
  if (declaration && declaration !== 'none') {
    command.addHelpText(
      'after',
      `\n  ${commandSpaceOption.flags}  ${commandSpaceOption.description}${required ? ' (required)' : ''}`,
    )
  }
  for (const child of command.commands) addCommandSpaceHelp(child, `${publicPath} ${child.name()}`)
}
