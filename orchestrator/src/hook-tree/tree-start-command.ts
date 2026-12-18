// concern: tree service CLI grammar

import type { Command } from 'commander'
import { treeStartCommand } from './tree-commands.ts'

export function registerTreeStartCommand(tree: Command, log: (value: string) => void): void {
  tree
    .command('start [path]')
    .description("start this tree's declared services on demand")
    .option(
      '--service <name>',
      'start only this declared service',
      (name, names: string[]) => [...names, name],
      [],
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
