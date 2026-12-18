// concern: board-canary
/** Posts the one ack-required platform notice that measures whether every live session receives board mail. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { projectByName } from '../project/projects.ts'
import { boardMode } from './board-mode.ts'
import { boardPost } from './board-operations.ts'
import { BOARD_CANARY_TOPIC } from './board-reach-canary.ts'

export const BOARD_CANARY_EXPIRY_MS = 15 * 60 * 1000

const CANARY_TITLE = 'Board canary: delivery measurement'
const CANARY_BODY =
  'This notice measures whether board mail reaches your session. It acknowledges itself when your session shows it; no action is needed.'

/** Posts a canary as the platform project to every architect; board reach reports who acknowledged it. */
export async function postBoardCanary(context: Parameters<typeof boardPost>[1] = {}) {
  if (boardMode('shared', context.env ?? process.env) === 'local')
    throw new Error(
      `the board is local to this machine, so a canary would reach no other machine; adopt the hosted board with \`${PLATFORM_SLUG} board adopt\` and retry`,
    )
  const platform = projectByName(PLATFORM_SLUG)
  if (!platform)
    throw new Error(
      `the platform project ${PLATFORM_SLUG} is not registered on this machine, so no canary can be posted as it; register it with \`${PLATFORM_SLUG} project add\` and retry`,
    )
  return await boardPost(
    {
      audience: 'architects:all',
      title: CANARY_TITLE,
      body: CANARY_BODY,
      purpose: 'request',
      topics: ['platform', BOARD_CANARY_TOPIC],
      ackRequired: true,
      expiresMs: BOARD_CANARY_EXPIRY_MS,
      deadlineMs: BOARD_CANARY_EXPIRY_MS,
    },
    { ...context, cwd: platform.path },
  )
}
