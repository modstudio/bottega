// concern: database command adapters
/** Registers machine database verbs without owning their decisions. */

import type { Command } from 'commander'
import { addRemovedFlags, refuseRemovedFlags } from './removed-flags.ts'

export function registerDatabaseCommands(
  program: Command,
  presentation: { log(value: string): void },
): void {
  program
    .command('gate-facts')
    .description('write the branch-stable facts consumed by machine-dependent gate legs')
    .requiredOption('--out <path>', 'write the gate-facts JSON to this path')
    .allowExcessArguments(false)
    .action(async (options) => (await import('../gate/gate-facts.ts')).writeGateFacts(options.out))
  program
    .command('update [version]')
    .description('update the installed release, or update a checkout from its landing branch')
    .allowExcessArguments(false)
    .action(async (version?: string) =>
      (await import('../database/machine-update.ts')).machineUpdateCommand(
        presentation,
        {},
        version,
      ),
    )
  program
    .command('post-update <path-kind> [checkout-path] [branch] [before-pull]', { hidden: true })
    .allowExcessArguments(false)
    .action(
      async (
        pathKind: string,
        checkoutPath: string | undefined,
        branch: string | undefined,
        beforePull: string | undefined,
      ) => {
        const postUpdate = await import('../database/post-update-steps.ts')
        if (pathKind === 'distribution') {
          if (checkoutPath || branch || beforePull) {
            throw new Error('machine post-update distribution takes no checkout arguments')
          }
          return postUpdate.postUpdateCommand(presentation, { path: 'distribution' })
        }
        if (pathKind !== 'checkout') {
          throw new Error('machine post-update path must be checkout or distribution')
        }
        if (!checkoutPath || !branch || !beforePull) {
          throw new Error(
            'machine post-update checkout requires checkout path, branch and pre-pull commit',
          )
        }
        return postUpdate.postUpdateCommand(presentation, {
          path: 'checkout',
          checkout: checkoutPath,
          branch,
          beforePull,
        })
      },
    )
  addRemovedFlags(
    program
      .command('migrate')
      .description('apply pending orchestrator store migrations')
      .option(
        '--dry-run',
        'report pending drop counts for the orchestrator store without applying migrations',
      )
      .option('--journal <path>', 'read a different checkout journal with --dry-run')
      .option('--json', 'emit the dry-run report as JSON')
      .option('--backfill-spec-sha', 'backfill missing run specification hashes'),
    'machine migrate',
  )
    .allowExcessArguments(false)
    .action(async (options) => {
      refuseRemovedFlags(options, 'machine migrate')
      return (await import('../database/database-commands.ts')).migrateCommand(
        presentation,
        undefined,
        { dryRun: options.dryRun, journal: options.journal, json: options.json },
      )
    })
  program
    .command('reconcile <id>')
    .description('reconcile a completed run with its saved artifacts')
    .allowExcessArguments(false)
    .action(async (id) => {
      const [commands, database, identifier] = await Promise.all([
        import('../database/database-commands.ts'),
        import('../database/db.ts'),
        import('../run/run-command-space.ts'),
      ])
      return commands.reconcileCommand(
        await identifier.checkedRunIdentifier(id, database.db()),
        presentation,
      )
    })
}
