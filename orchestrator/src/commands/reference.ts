// concern: cli
/** Registers generated reference publication without owning document behavior. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { gitToplevel } from '../../../shared/git.ts'
import type { ReferencePublishResult } from '../doc/reference-publish.ts'
import { checkCommandProjectSpace, explicitCommandSpace } from '../record/record-command-space.ts'
import { log } from './support.ts'

type ReferenceCommandDependencies = {
  publish(root: string): Promise<ReferencePublishResult[]>
}

export function register(
  program: Command,
  dependencies: Partial<ReferenceCommandDependencies> = {},
): void {
  program
    .command('reference')
    .description('manage generated reference documents')
    .command('publish')
    .description('publish tracked generated command-reference pages')
    .action(async () => {
      await checkCommandProjectSpace(PLATFORM_SLUG)
      const cwd = process.cwd()
      const root = gitToplevel(cwd)
      if (!root)
        throw new Error(
          `${PLATFORM_SLUG} doc reference publish: could not resolve the checkout top level for ${cwd}; run ${PLATFORM_SLUG} doc reference publish from inside the checkout`,
        )
      const results = dependencies.publish
        ? await dependencies.publish(root)
        : await (await import('../doc/reference-publish.ts')).publishReferenceDocs(
            root,
            undefined,
            await explicitCommandSpace(),
          )
      for (const result of results) log(`${result.slug}: ${result.disposition}`)
    })
}
