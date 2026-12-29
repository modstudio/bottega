// concern: SSH host publication and configuration refresh
/** Applies the SSH lifecycle shared by setup, update and rename. */

import {
  type BestEffortSshPublishOutcome,
  bestEffortPublishCurrentMachineSshHost,
} from './ssh-publish.ts'
import { bestEffortRefreshSshFiles } from './ssh-refresh.ts'

export async function bestEffortPublishAndRefreshSsh(
  retryCommand: string,
  options: {
    sessionPresent?: boolean
    publish?: () => Promise<BestEffortSshPublishOutcome>
  } = {},
): Promise<{ publication: BestEffortSshPublishOutcome; refresh: string | null }> {
  const { sessionPresent, publish } = options
  if (sessionPresent !== false && publish) {
    return { publication: await publish(), refresh: null }
  }
  const publication = await bestEffortPublishCurrentMachineSshHost(retryCommand, {
    sessionPresent,
  })
  const refresh = await bestEffortRefreshSshFiles({ sessionPresent })
  return { publication, refresh }
}
