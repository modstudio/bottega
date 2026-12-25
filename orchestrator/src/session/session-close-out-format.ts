// concern: session close-out presentation
/** Formats one completed session lifecycle report without gathering or changing state. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  formatSessionRunResidueCounts,
  type SessionRunResidueCount,
} from './session-run-residue.ts'

type SessionCloseOutFormatInput = {
  session: string
  dryRun: boolean
  mechanical: string[]
  reported: string[]
  kept: string[]
  parked: string[]
  process: { item: string; reason: string; evidence: string; remedy: string }[]
  warnings: { item: string; detail: string; cleanup: string }[]
  errors: { item: string; detail: string; retry: string }[]
  residueBySandbox?: SessionRunResidueCount[]
  verdict: { clean: boolean; residue: number }
  recommendation: 'clear' | 'brief'
}

export function formatSessionCloseOutReport(report: SessionCloseOutFormatInput): string {
  const lines = [`session close-out ${report.session}${report.dryRun ? ' (dry run)' : ''}`]
  for (const item of report.mechanical) lines.push(`mechanical: ${item}`)
  lines.push(...report.reported)
  for (const item of report.kept) lines.push(`kept: ${item}`)
  for (const item of report.parked) lines.push(`parked: ${item}`)
  for (const item of report.process)
    lines.push(
      `remains: ${item.item}: ${item.reason}; evidence: ${item.evidence}; remedy: ${item.remedy}`,
    )
  for (const warning of report.warnings)
    lines.push(`warning: ${warning.item}: ${warning.detail}; cleanup: ${warning.cleanup}`)
  for (const error of report.errors)
    lines.push(`error: ${error.item}: ${error.detail}; retry: ${error.retry}`)
  lines.push(...formatSessionRunResidueCounts(report.residueBySandbox ?? []))
  if (report.dryRun) {
    lines.push(
      `dry run: would release ${report.mechanical.length} planned action(s); the result is not verified until the real close-out runs (${PLATFORM_SLUG} session close-out)`,
    )
  } else {
    lines.push(
      report.verdict.clean
        ? 'clean: no close-out residue remains'
        : `not clean: ${report.verdict.residue} owned item(s) remain`,
    )
  }
  // A dry run forecasts residue after planned work that has not happened, so it recommends nothing.
  if (!report.dryRun)
    lines.push(
      report.recommendation === 'clear'
        ? 'recommendation: clear the conversation'
        : `recommendation: write a resume brief (${PLATFORM_SLUG} doc set --scope resume ...)`,
    )
  return lines.join('\n')
}
