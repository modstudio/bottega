// concern: cli
/** Registers the override report, check and grant adapters. Must not own their behavior. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { renderGrantForm, renderOverrideEntry } from '../../../shared/override-vocabulary.ts'
import { log } from './support.ts'

const GRANT_PLACEHOLDERS = renderGrantForm({
  bin: PLATFORM_SLUG,
  code: '<code>',
  subjectKind: '<kind>',
  subjectId: '<id>',
})

export function register(program: Command): void {
  const family = program
    .command('override')
    .description('inspect and prepare recorded overrides')
    .addHelpText(
      'after',
      `\nAn agent bypass states how the refusal was judged with ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: '<code>', disposition: 'optional', followedBy: 'before the command' })}; the default is accepted. ` +
        `The first bypass of a code judged false-positive or disproportionate files one note for it and each later one adds a sighting to that note. ` +
        `An accepted bypass and any user override file no note, and a user override ignores --disposition. A note that cannot be filed prints one line naming the remedy and never undoes the pass.`,
    )
    .allowExcessArguments(false)
  family
    .command('report')
    .description('count recorded overrides by refusal code, actor (user or agent) and disposition')
    .option('--json', 'write the report as JSON')
    .option(
      '--wrong',
      'count only passes judged false-positive or disproportionate, ranked by count',
    )
    .option(
      '--since <duration>',
      'count only overrides recorded within this window, such as 7d, 24h or 30m',
    )
    .addHelpText(
      'after',
      `\nUse it to see which recorded overrides are passed most often and how each pass was judged. ` +
        `--since takes a positive whole number with a unit (7d, 24h, 30m); a duration that does not parse is refused, and the refusal names those forms. The JSON carries the window. ` +
        `--wrong keeps only passes judged false-positive or disproportionate and ranks them by count, so the refusals agents call wrong come first; without it the output is unchanged. ` +
        `It covers landing overrides today; other override paths join the record in later slices.\n` +
        `It reads the record and writes nothing. Example: ${PLATFORM_SLUG} override report --wrong --since 7d --json`,
    )
    .allowExcessArguments(false)
    .action(async (options: { json?: boolean; since?: string; wrong?: boolean }) => {
      const [{ db }, report, { parseBoardDuration }] = await Promise.all([
        import('../database/db.ts'),
        import('../refusal-override/refusal-override-report.ts'),
        import('../../../shared/board-duration.ts'),
      ])
      let resolved: ReturnType<typeof report.refusalOverrideWindow> | undefined
      if (options.since !== undefined) {
        let durationMs: number
        try {
          durationMs = parseBoardDuration(options.since)
        } catch {
          throw new Error(
            `--since ${JSON.stringify(options.since)} is not a duration; use a positive whole number with a unit such as 7d, 24h or 30m, as in \`${PLATFORM_SLUG} override report --since 7d\``,
          )
        }
        resolved = report.refusalOverrideWindow(options.since, durationMs, Date.now())
      }
      if (resolved && 'refusal' in resolved) throw new Error(resolved.refusal)
      const result = report.refusalOverrideReport(db(), resolved?.window, {
        wrongOnly: options.wrong,
      })
      log(
        options.json ? JSON.stringify(result, null, 2) : report.renderRefusalOverrideReport(result),
      )
    })
  registerCheck(family)
  registerGrant(family)
}

function registerCheck(family: Command): void {
  family
    .command('check')
    .description('say whether an unspent override passes a hook refusal for a subject')
    .requiredOption('--code <code>', 'the hook refusal code, such as hook.main-checkout-guard')
    .requiredOption('--subject-kind <kind>', 'the kind of subject the hook refused on')
    .requiredOption('--subject-id <id>', 'the id of that subject')
    .option('--consume', 'spend the oldest matching row so it admits exactly one refusal')
    .addHelpText(
      'after',
      `\nA hook calls it only when it is about to refuse. It exits 0 and prints the row id when an ` +
        `unspent override exists for the code and subject. Otherwise it exits 1 with one line and, without --consume, a second line holding the grant form that passes the refusal once. ` +
        `--consume marks the row spent in the same call. It refuses nothing else and never reaches the network.\n` +
        `A refused check is cleared by ${GRANT_PLACEHOLDERS}, which a check run without --consume also prints.\n` +
        `Example: ${PLATFORM_SLUG} override check --code hook.main-checkout-guard --subject-kind checkout --subject-id /repo --consume`,
    )
    .allowExcessArguments(false)
    .action(
      async (options: {
        code: string
        subjectKind: string
        subjectId: string
        consume?: boolean
      }) => {
        const [{ db, writableDb }, spend] = await Promise.all([
          import('../database/db.ts'),
          import('../refusal-override/refusal-override-spend.ts'),
        ])
        const lookup = {
          code: options.code,
          subjectKind: options.subjectKind,
          subjectId: options.subjectId,
        }
        const recordId = options.consume
          ? spend.spendRefusalOverride(writableDb(), lookup)
          : spend.findUnspentRefusalOverride(db(), lookup)
        if (recordId === null) {
          log(
            `no unspent override of ${options.code} for ${options.subjectKind}:${options.subjectId}`,
          )
          // A check that only looks also says how to pass the refusal, for a caller that echoes it.
          if (!options.consume)
            log(
              renderGrantForm({
                bin: PLATFORM_SLUG,
                code: options.code,
                subjectKind: options.subjectKind,
                subjectId: options.subjectId,
              }),
            )
          process.exitCode = 1
          return
        }
        log(recordId)
      },
    )
}

function registerGrant(family: Command): void {
  family
    .command('grant')
    .description('record one pass of a passable refusal for one subject through the override entry')
    .requiredOption(
      '--code <code>',
      'the passable refusal code, such as hook.main-checkout-guard or doc.word-limit',
    )
    .requiredOption(
      '--subject-kind <kind>',
      'the kind of subject the refusal names, as its remedy prints it',
    )
    .requiredOption('--subject-id <id>', 'the id of that subject, as its remedy prints it')
    .addHelpText(
      'after',
      `\nUse it when a refusal reached a caller with no command line (a hook or an MCP tool) and the refusal does not apply: put the entry flags before the verb, ` +
        `and the next refusal of that code for that subject passes once, whoever retries it. A code whose Override rule is ask needs --ruling <question id>; one whose rule is deny cannot be passed.\n` +
        `It refuses a code that is not a passable refusal, a code whose pass rides the verb that raises it (pull-request.triage-incomplete: pass it with --override on pr create or pr merge), ` +
        `and a call without ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: '<code>', followedBy: 'before it' })}, whose refusal names that form.\n` +
        `Example: ${renderOverrideEntry({ bin: PLATFORM_SLUG, code: 'hook.main-checkout-guard', reason: '"release from main"', followedBy: 'override grant' })} ` +
        `--code hook.main-checkout-guard --subject-kind checkout --subject-id /repo`,
    )
    .allowExcessArguments(false)
    .action(async (options: { code: string; subjectKind: string; subjectId: string }) => {
      const [grant, { renderRefusal }] = await Promise.all([
        import('../refusal-override/refusal-override-grant.ts'),
        import('../../../shared/refusal.ts'),
      ])
      const result = grant.grantHookOverride(options)
      if (!result.granted) throw new Error(renderRefusal(result.refusal))
      log(`granted one pass of ${options.code} for ${options.subjectKind}:${options.subjectId}`)
    })
}
