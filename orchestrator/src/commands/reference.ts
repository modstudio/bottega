// concern: cli
/** Registers generated reference publication without owning document behavior. */
import type { Command } from 'commander'
import { gitToplevel } from '../../../shared/git.ts'
import type { ReferencePublishResult } from '../doc/reference-publish.ts'
import { log } from './support.ts'

type ReferenceCommandDependencies = {
  cwd(): string
  publish(root: string): Promise<ReferencePublishResult[]>
  toplevel(cwd: string): string | null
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
      const cwd = (dependencies.cwd ?? process.cwd)()
      const root = (dependencies.toplevel ?? gitToplevel)(cwd)
      if (!root) throw new Error(`refusing reference publish: ${cwd} is not inside a git checkout`)
      const publish =
        dependencies.publish ?? (await import('../doc/reference-publish.ts')).publishReferenceDocs
      for (const result of await publish(root))
        log(`${result.slug}: ${result.disposition}`)
    })
}
