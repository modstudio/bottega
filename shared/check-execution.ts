import { z } from 'zod'
import { PLATFORM_SLUG } from './brand.ts'
import type { Proof } from './proof.ts'

export const CHECK_EXECUTION_FILE_ENV = `${PLATFORM_SLUG.toUpperCase()}_CHECK_EXECUTION_FILE`
export const UNIT_TEST_CHECK_CATEGORY = 'unit-tests'
export const UNCHECKED_EXIT_CODE = 77
export const UNCHECKED_LINE_PREFIX = 'unchecked: '
const FAILING_LEG_TAIL_MARKER = 'failing leg tail (exit '
export const GATE_FAILURES_MARKER = 'gate failures:'

export function formatCheckLegBodyLine(leg: string, line: string): string {
  return `[${leg}] ${line}`
}

export function checkLegBodyLine(line: string, leg: string): string | null {
  const prefix = formatCheckLegBodyLine(leg, '')
  return line.startsWith(prefix) ? line.slice(prefix.length) : null
}

export function formatFailingLegTailHeading(leg: string, exitCode: number): string {
  return `[${leg}] ${FAILING_LEG_TAIL_MARKER}${exitCode})`
}

export function parseFailingLegTailHeading(line: string): { leg: string; exitCode: number } | null {
  const separator = `] ${FAILING_LEG_TAIL_MARKER}`
  const separatorAt = line.indexOf(separator)
  if (!line.startsWith('[') || separatorAt <= 1 || !line.endsWith(')')) return null
  const exitText = line.slice(separatorAt + separator.length, -1)
  if (!/^-?\d+$/.test(exitText)) return null
  const exitCode = Number(exitText)
  return { leg: line.slice(1, separatorAt), exitCode }
}

export function formatGateFailureLeg(leg: string): string {
  return leg
}

export function formatGateFailureDetail(detail: string): string {
  return `  ${detail}`
}

export function parseGateFailureFooterLine(
  line: string,
): { kind: 'detail' | 'leg'; value: string } | null {
  if (line.startsWith(formatGateFailureDetail(''))) {
    return { kind: 'detail', value: line.slice(formatGateFailureDetail('').length) }
  }
  if (line.length > 0 && formatGateFailureLeg(line) === line) return { kind: 'leg', value: line }
  return null
}

export function exitUnchecked(reason: string): never {
  console.log(`${UNCHECKED_LINE_PREFIX}${reason}`)
  process.exit(UNCHECKED_EXIT_CODE)
}

/** What a check concluded: 0 proved, 1 refuted with its violations, 77 could not read its input. */
export type CheckVerdict = { exit: 0 | 1 | 77; message: string }

/** Print a verdict and leave through its exit code, so a check's main only gathers input and calls this. */
export function finishCheck(
  verdict: CheckVerdict,
  exit: (code: number) => void = process.exit,
): void {
  if (verdict.exit === UNCHECKED_EXIT_CODE) {
    console.log(`${UNCHECKED_LINE_PREFIX}${verdict.message}`)
    exit(UNCHECKED_EXIT_CODE)
    return
  }
  if (verdict.exit === 1) {
    console.error(verdict.message)
    exit(1)
    return
  }
  console.log(verdict.message)
}

/** The one reading of a check's exit: 0 is proved, 77 is unproven, anything else is refuted. */
export function checkProof(exitCode: number, reason?: string): Proof {
  if (exitCode === 0) return { kind: 'proved' }
  if (exitCode === UNCHECKED_EXIT_CODE) {
    const missing = reason ?? 'check could not run'
    return {
      kind: 'unproven',
      missing: [missing],
      remedy: `clear it so the check can read its input: ${missing}`,
    }
  }
  return { kind: 'refuted', obligation: 'check', detail: `exited ${exitCode}` }
}

export function uncheckedReasonFromLines(lines: readonly string[]): string | undefined {
  return lines
    .filter((line) => line.startsWith(UNCHECKED_LINE_PREFIX))
    .map((line) => line.slice(UNCHECKED_LINE_PREFIX.length).trim())
    .find((reason) => reason.length > 0)
}

const CheckExecutionRecordSchema = z
  .object({
    check: z.string().min(1),
    category: z.string().min(1).optional(),
    wallMs: z.number().finite().nonnegative(),
    cpuMs: z.number().finite().nonnegative().optional(),
    exitCode: z.number().int(),
    unchecked: z.string().min(1).optional(),
    remaining: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((record) => record.unchecked === undefined || record.exitCode === UNCHECKED_EXIT_CODE, {
    message: `unchecked records must use exit code ${UNCHECKED_EXIT_CODE}`,
  })

export type CheckExecutionRecord = z.infer<typeof CheckExecutionRecordSchema>

export function parseCheckExecutionLines(text: string): {
  records: CheckExecutionRecord[]
  rejected: number
} {
  const records: CheckExecutionRecord[] = []
  let rejected = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      rejected += 1
      continue
    }
    const parsed = CheckExecutionRecordSchema.safeParse(value)
    if (parsed.success) records.push(parsed.data)
    else rejected += 1
  }
  return { records, rejected }
}
