// concern: cli
/** Registers the override report adapter. Must not own its behavior. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { log } from './support.ts'

export function register(program: Command): void {
  const family = program
    .command('override')
    .description('inspect the record of recorded overrides (landing overrides today)')
    .allowExcessArguments(false)
  family
    .command('report')
    .description('count recorded overrides by refusal code, type and disposition')
    .option('--json', 'write the report as JSON')
    .addHelpText(
      'after',
      `\nUse it to see which recorded overrides are passed most often and how each pass was judged. ` +
        `It covers landing overrides today; other override paths join the record in later slices.\n` +
        `It only reads; it refuses nothing. Example: ${PLATFORM_SLUG} override report --json`,
    )
    .allowExcessArguments(false)
    .action(async (options: { json?: boolean }) => {
      const [{ db }, report] = await Promise.all([
        import('../database/db.ts'),
        import('../refusal-override/refusal-override-report.ts'),
      ])
      const result = report.refusalOverrideReport(db())
      log(
        options.json ? JSON.stringify(result, null, 2) : report.renderRefusalOverrideReport(result),
      )
    })
}
