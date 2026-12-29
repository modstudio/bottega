// concern: SSH host publication and configuration refresh
/** Applies the SSH lifecycle shared by setup, update and rename. */

import {
  type BestEffortSshPublishOutcome,
  bestEffortPublishCurrentMachineSshHost,
} from './ssh-publish.ts'
import { bestEffortRefreshSshFiles } from './ssh-refresh.ts'

/**
 * Publish, then refresh. A caller that supplies its own publisher replaces the whole step, so the
 * files of this machine are refreshed only when that caller also supplies the refresh.
 */
export async function bestEffortPublishAndRefreshSsh(
  retryCommand: string,
  options: {
    sessionPresent?: boolean
    publish?: () => Promise<BestEffortSshPublishOutcome>
    refresh?: typeof bestEffortRefreshSshFiles
  } = {},
): Promise<{ publication: BestEffortSshPublishOutcome; refresh: string | null }> {
  const { sessionPresent, publish } = options
  if (sessionPresent !== false && publish) {
    const publication = await publish()
    return { publication, refresh: (await options.refresh?.({ sessionPresent })) ?? null }
  }
  const publication = await bestEffortPublishCurrentMachineSshHost(retryCommand, {
    sessionPresent,
  })
  const refresh = await (options.refresh ?? bestEffortRefreshSshFiles)({ sessionPresent })
  return { publication, refresh }
}
