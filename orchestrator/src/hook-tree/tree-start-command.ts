// concern: tree service CLI grammar

import { type Command, Option } from 'commander'
import { repeatable } from '../../../shared/cli-repeat-guard.ts'
import { treeStartCommand } from './tree-commands.ts'

export function registerTreeStartCommand(tree: Command, log: (value: string) => void): void {
  tree
    .command('start [path]')
    .description("start this tree's declared services on demand")
    .addOption(
      repeatable(
        new Option('--service <name>', 'start only this declared service')
          .argParser((name, names: string[]) => [...names, name])
          .default([]),
      ),
    )
    .allowExcessArguments(false)
    .action((path, options) =>
      treeStartCommand(
        path ?? process.cwd(),
        options.service.length ? options.service : undefined,
        {
          log,
        },
      ),
    )
}
