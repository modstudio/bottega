import { describe, expect, test } from 'bun:test'
import {
  checkLegBodyLine,
  checkProof,
  finishCheck,
  formatCheckLegBodyLine,
  formatFailingLegTailHeading,
  formatGateFailureDetail,
  formatGateFailureLeg,
  parseCheckExecutionLines,
  parseFailingLegTailHeading,
  parseGateFailureFooterLine,
  UNCHECKED_EXIT_CODE,
  UNCHECKED_LINE_PREFIX,
  uncheckedReasonFromLines,
} from './check-execution.ts'

test('check execution lines retain valid records around malformed and wrong-shaped lines', () => {
  const first = { check: 'lint', wallMs: 12.5, cpuMs: 8, exitCode: 0 }
  const second = {
    check: 'file ceiling',
    category: 'file-length',
    wallMs: 20,
    exitCode: 1,
    remaining: 3,
  }
  expect(
    parseCheckExecutionLines(
      `${JSON.stringify(first)}\nnot json\n${JSON.stringify({ ...first, extra: true })}\n${JSON.stringify(second)}\n`,
    ),
  ).toEqual({ records: [first, second], rejected: 2 })
})

test('check execution lines retain unchecked reasons only with the unchecked exit code', () => {
  const unchecked = {
    check: 'audit',
    wallMs: 3,
    exitCode: UNCHECKED_EXIT_CODE,
    unchecked: 'audit host unavailable',
  }
  const invalid = { ...unchecked, exitCode: 0 }

  expect(
    parseCheckExecutionLines(`${JSON.stringify(unchecked)}\n${JSON.stringify(invalid)}\n`),
  ).toEqual({ records: [unchecked], rejected: 1 })
})

test('unchecked line writer and parser share the exact protocol', () => {
  const reason = 'audit host unavailable'
  expect(uncheckedReasonFromLines([`${UNCHECKED_LINE_PREFIX}${reason}`])).toBe(reason)
})

test('worker-check footer writers and parsers share the exact line grammar', () => {
  expect(
    checkLegBodyLine(formatCheckLegBodyLine('orchestrator', 'typecheck failed'), 'orchestrator'),
  ).toBe('typecheck failed')
  expect(parseFailingLegTailHeading(formatFailingLegTailHeading('orchestrator', 2))).toEqual({
    leg: 'orchestrator',
    exitCode: 2,
  })
  expect(parseGateFailureFooterLine(formatGateFailureLeg('orchestrator'))).toEqual({
    kind: 'leg',
    value: 'orchestrator',
  })
  expect(parseGateFailureFooterLine(formatGateFailureDetail('typecheck failed'))).toEqual({
    kind: 'detail',
    value: 'typecheck failed',
  })
})

test('checkProof proves exit 0, leaves unchecked unproven with its reason, and refutes any other exit', () => {
  expect(checkProof(0)).toEqual({ kind: 'proved' })
  expect(checkProof(UNCHECKED_EXIT_CODE, 'no validator on PATH')).toEqual({
    kind: 'unproven',
    missing: ['no validator on PATH'],
    remedy: 'clear it so the check can read its input: no validator on PATH',
  })
  expect(checkProof(UNCHECKED_EXIT_CODE)).toMatchObject({
    kind: 'unproven',
    missing: ['check could not run'],
  })
  expect(checkProof(1)).toEqual({ kind: 'refuted', obligation: 'check', detail: 'exited 1' })
  expect(checkProof(-1).kind).toBe('refuted')
})

describe('finishCheck', () => {
  const run = (verdict: Parameters<typeof finishCheck>[0]) => {
    const out: string[] = []
    const exits: number[] = []
    const { log, error } = console
    console.log = (line: string) => out.push(line)
    console.error = (line: string) => out.push(line)
    try {
      finishCheck(verdict, (code) => {
        exits.push(code)
      })
    } finally {
      console.log = log
      console.error = error
    }
    return { out, exits }
  }

  test('a proved verdict prints its message and does not exit', () => {
    expect(run({ exit: 0, message: 'ok' })).toEqual({ out: ['ok'], exits: [] })
  })

  test('an unchecked verdict prints the unchecked line and exits 77', () => {
    const { out, exits } = run({ exit: 77, message: 'no input' })
    expect(exits).toEqual([77])
    expect(out).toEqual([`${UNCHECKED_LINE_PREFIX}no input`])
  })

  test('a refuted verdict prints its violations and exits 1', () => {
    expect(run({ exit: 1, message: 'bad' })).toEqual({ out: ['bad'], exits: [1] })
  })
})
