import type { Command } from 'commander'
import { checkedRunIdentifier } from '../run/run-command-space.ts'
import { typedBoardClaimList } from './board-claim-space-list.ts'
import {
  boardCommandSpace,
  checkBoardClaimCommandSpace,
  checkBoardClaimProjectSpace,
} from './board-command-space.ts'
import {
  boardClaimList,
  boardClaimRelease,
  boardClaimReleaseTask,
  boardClaimRenew,
  boardClaimTake,
} from './board-operations.ts'

export function registerBoardClaimCommands(
  board: Command,
  parseDuration: (value: string) => number,
): void {
  const claim = board.command('claim').description('manage claims on shared work')
  claim
    .command('take <subject>')
    .description(
      'claim a path or resource; task claims follow workflow compose and renew with workflow next',
    )
    .option('--for <duration>', 'set how long the claim remains live')
    .option('--run <id>', 'associate the claim with this run')
    .option('--note <text>', 'record context for the claim')
    .option('--project <name>', 'claim the subject in this project')
    .option('--force', 'supersede a conflicting live claim')
    .action(async (subject, options) => {
      await checkBoardClaimProjectSpace(options.project)
      console.log(
        JSON.stringify(
          await boardClaimTake({
            subject,
            durationMs: options.for ? parseDuration(options.for) : undefined,
            runId: options.run === undefined ? undefined : await checkedRunIdentifier(options.run),
            note: options.note,
            project: options.project,
            force: Boolean(options.force),
          }),
        ),
      )
    })
  claim
    .command('renew <id>')
    .description('extend a live claim')
    .action(async (id) => {
      await checkBoardClaimCommandSpace(String(id))
      console.log(JSON.stringify(await boardClaimRenew(String(id))))
    })
  claim
    .command('release <id>')
    .description('release a path or resource claim; workflow abandon releases a task claim')
    .action(async (id) => {
      await checkBoardClaimCommandSpace(String(id))
      console.log(JSON.stringify(await boardClaimRelease(String(id))))
    })
  claim
    .command('list')
    .description('list board claims')
    .option('--project <name>', 'limit claims to this project')
    .option('--all', 'include claims that are not live')
    .action(async (options) => {
      if (options.project) await checkBoardClaimProjectSpace(options.project)
      const space = await boardCommandSpace()
      const all = Boolean(options.all)
      const result = space
        ? await typedBoardClaimList(space, options.project, all)
        : await boardClaimList(options.project, all)
      console.log(JSON.stringify(result))
    })
  claim
    .command('release-task <key>')
    .description('repair a task claim after its cursor has closed')
    .requiredOption('--project <name>', 'name the task project')
    .option('--json', 'write the released claims as JSON')
    .action(async (key, options) => {
      await checkBoardClaimProjectSpace(options.project)
      console.log(JSON.stringify(await boardClaimReleaseTask(key, options.project)))
    })
}
