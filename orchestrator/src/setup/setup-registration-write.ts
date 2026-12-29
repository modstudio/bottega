// concern: setup-registration-write
/** Guards persisted configuration from naming an ephemeral linked worktree. */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { PLATFORM_NAME } from '../../../shared/brand.ts'
import { installRoot } from '../../../shared/install-root.ts'

export function linkedWorktreeWriteRefusal(
  subject: string,
  root: string,
  linked: boolean,
  mainCheckout: string | null,
): string | null {
  if (!linked) return null
  const main = mainCheckout ?? 'the main checkout'
  return `refusing to write ${PLATFORM_NAME} ${subject} from linked worktree ${root}; run this command from the main checkout ${main}`
}

function linkedWorktreeMain(root: string): string | null {
  const dotGit = join(root, '.git')
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return null
  const pointer = readFileSync(dotGit, 'utf8')
  const gitDir = resolve(root, pointer.trim().replace(/^gitdir:\s*/, ''))
  return dirname(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()))
}

/** Refuse persisted configuration which would name an ephemeral linked worktree. */
export function assertPersistedWriteAllowed(subject: string, root = installRoot()): void {
  const main = linkedWorktreeMain(root)
  const refusal = linkedWorktreeWriteRefusal(subject, root, main !== null, main)
  if (refusal) throw new Error(refusal)
}
