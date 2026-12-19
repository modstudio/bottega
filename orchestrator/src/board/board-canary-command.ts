// concern: board-canary-command
/** Validates the board canary CLI edge and delegates to its posting service. */

import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { postBoardCanary } from './board-canary.ts'

export function registerBoardCanaryCommand(board: Command): void {
  board
    .command('canary')
    .description('post a canary that measures whether board mail reaches every live session')
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      `\nPosts one acknowledgement-required platform notice to all architects, expiring in 15 minutes, and prints its message id. A session's hook acknowledges it when it shows the notice; a socket relay write does not count. Use it to check delivery after a board or relay change, then read \`${PLATFORM_SLUG} board reach\`: its Canary section lists each session as reached with seconds, or not reached with one cause (no-presence-row, relay-off, held-by-receiver, no-watcher, idle, awaiting-step, unknown). It refuses when the platform project is not registered on this machine (run \`${PLATFORM_SLUG} project list\`, then register it) and when the hosted board cannot be reached (run \`${PLATFORM_SLUG} record doctor\` and retry).\n\nExample:\n  ${PLATFORM_SLUG} board canary`,
    )
    .action(async () => {
      console.log(JSON.stringify(await postBoardCanary()))
    })
}
