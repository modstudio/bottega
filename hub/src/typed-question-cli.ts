// concern: typed-question-cli
/** Presents hub-owned typed-question measurements. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { TYPESAFE_CREDENTIAL_SET_COMMAND } from '../../shared/typed-question/client.ts'
import { typedQuestionDays } from '../../shared/typed-question/typed-question-blocks.ts'
import { renderTypedQuestionBlock } from '../../shared/typed-question/typed-question-render.ts'
import { noteClassBacktest } from './note-class-backtest.ts'
import { NOTE_CLASS_FALLBACK_CUTOFF } from './note-class-backtest-fit.ts'
import { selectedProject } from './note-classification-cli.ts'
import { noteDuplicateBacktest } from './note-duplicate-backtest.ts'
import { hubTypedQuestionReport } from './typed-question-report.ts'

type Presentation = { log(value: string): void }
type BacktestOptions = {
  version: string
  question?: string
  against?: string
  seed?: string
  project?: string
  include?: string[]
  json: boolean
}

export function hubTypedQuestionCommand(
  options: { days?: string; json: boolean },
  presentation: Presentation,
): void {
  const days = typedQuestionDays(options.days)
  const report = hubTypedQuestionReport({ days })
  if (!report.length) {
    presentation.log(
      days !== undefined
        ? `no typed-question answers recorded for the last ${days} day(s); run without the filter to see every recorded question`
        : `no typed-question answers recorded — they are recorded when ${PLATFORM_SLUG} note new is run after ${TYPESAFE_CREDENTIAL_SET_COMMAND}`,
    )
    return
  }
  if (options.json) presentation.log(JSON.stringify(report, null, 2))
  else for (const block of report) renderTypedQuestionBlock(block, presentation)
}

export async function hubTypedQuestionBacktestCommand(
  options: BacktestOptions,
  presentation: Presentation,
): Promise<void> {
  const version = Number(options.version)
  if (!Number.isSafeInteger(version) || version < 1)
    throw new Error('--version must be a positive integer')
  const question = options.question ?? 'note_duplicate'
  if (question !== 'note_duplicate' && question !== 'note_class')
    throw new Error('--question must be note_duplicate or note_class')
  if (question === 'note_class') return noteClassBacktestCommand(options, version, presentation)
  if (
    options.against !== undefined ||
    options.seed !== undefined ||
    options.project !== undefined ||
    (options.include?.length ?? 0) > 0
  )
    throw new Error('--against, --seed, --project, and --include require --question note_class')
  const report = await noteDuplicateBacktest(version)
  if (options.json) return presentation.log(JSON.stringify(report, null, 2))
  presentation.log(
    `readable ${report.readable}; unreadable ${report.unreadable}; unanswered ${report.unanswered}`,
  )
  presentation.log(`label sources ${JSON.stringify(report.labelSources)}`)
  presentation.log('tuning threshold sweep')
  for (const row of report.sweep)
    presentation.log(
      `  ${row.threshold.toFixed(2)} precision ${row.precision?.toFixed(2) ?? 'none'} recall ${row.recall?.toFixed(2) ?? 'none'} warnedRate ${row.warnedRate?.toFixed(2) ?? 'none'}`,
    )
  presentation.log(
    `held out at threshold ${report.threshold.toFixed(2)}: precision ${report.heldOut.precision?.toFixed(2) ?? 'none'}; recall ${report.heldOut.recall?.toFixed(2) ?? 'none'}; warnedRate ${report.heldOut.warnedRate?.toFixed(2) ?? 'none'}`,
  )
}

async function noteClassBacktestCommand(
  options: BacktestOptions,
  version: number,
  presentation: Presentation,
): Promise<void> {
  const against = Number(options.against)
  if (!Number.isSafeInteger(against) || against < 1)
    throw new Error('--question note_class requires --against <positive integer>')
  if (options.seed === undefined) throw new Error('--question note_class requires --seed <value>')
  const project = selectedProject(options.project)
  const report = await noteClassBacktest({
    project,
    version,
    against,
    seed: options.seed,
    include: options.include ?? [],
  })
  if (options.json) return presentation.log(JSON.stringify(report, null, 2))
  presentation.log(
    `labels ${report.labels}; unresolved labels ${report.unresolvedLabels}; fit ${report.fit}; held out ${report.heldOut}; unanswered candidate ${report.unanswered.candidate}, incumbent ${report.unanswered.incumbent}`,
  )
  presentation.log(`fitted cutoffs ${JSON.stringify(report.cutoffs)}`)
  if (report.unvalidated.length > 0)
    presentation.log(
      `unvalidated: no fit-half labeled positives: ${report.unvalidated.join(', ')}; each keeps the ${NOTE_CLASS_FALLBACK_CUTOFF} fallback cutoff, and its predictions still count in false positives on true-none and v${against}-class/none agreement`,
    )
  const checks = report.checks
  presentation.log(
    `${checks.overallAccuracy.pass ? 'pass' : 'fail'} overall exact accuracy: candidate ${formatComparison(checks.overallAccuracy.candidate)}, incumbent ${formatComparison(checks.overallAccuracy.incumbent)}`,
  )
  presentation.log(
    `${checks.noneFalsePositiveRate.pass ? 'pass' : 'fail'} false positives on true-none: candidate ${formatComparison(checks.noneFalsePositiveRate.candidate)}, incumbent ${formatComparison(checks.noneFalsePositiveRate.incumbent)}, allowed ${formatRate(checks.noneFalsePositiveRate.allowedRate)}`,
  )
  presentation.log(
    `${checks.incumbentDomainAgreement.pass ? 'pass' : 'fail'} v${against}-class/none agreement: candidate ${formatComparison(checks.incumbentDomainAgreement.candidate)}, incumbent ${formatComparison(checks.incumbentDomainAgreement.incumbent)}`,
  )
  presentation.log(
    `${checks.incumbentClassTruePositives.pass ? 'pass' : 'fail'} v${against} class true positives: ${checks.incumbentClassTruePositives.classes.map((row) => `${row.class} candidate ${row.candidate}, incumbent ${row.incumbent}, allowed loss ${row.allowedLoss}`).join('; ')}`,
  )
  if (report.unbiasedShare === null)
    presentation.log('unbiased share omitted; pass --include with the random sample labels')
  else
    presentation.log(
      `unbiased share ${formatRate(report.unbiasedShare.share)} (${report.unbiasedShare.classified}/${report.unbiasedShare.labeled}); estimated classified ${report.unbiasedShare.estimatedClassified?.toFixed(1) ?? 'none'}/${report.unbiasedShare.actionableNotes}; missing hand labels ${report.unbiasedShare.missing}`,
    )
}

const formatRate = (rate: number | null): string =>
  rate === null ? 'none' : `${(rate * 100).toFixed(1)}%`

const formatComparison = (value: { correct: number; total: number; rate: number | null }): string =>
  `${value.correct}/${value.total} (${formatRate(value.rate)})`
