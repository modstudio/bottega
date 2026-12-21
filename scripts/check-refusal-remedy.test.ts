import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import {
  accountArgvReachFinding,
  type RefusalRemedyBaseline,
  refusalRemedyFindings,
  refusalRemedyViolations,
} from './check-refusal-remedy.ts'

const emptyBaseline = (): RefusalRemedyBaseline => ({
  rawLiterals: {},
  missingRemedies: {},
  forwardedOutputWithoutRemedy: {},
  commandCases: {},
})

test('fails a fixture that adds a raw cleared-by literal', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': "throw new Error('stopped\\ncleared by: repair it')",
  })
  expect(refusalRemedyViolations(findings, emptyBaseline())).toEqual([
    'orchestrator/src/example.ts:1: new raw cleared-by literal is not allowed',
  ])
})

test('flags interpolated subprocess stderr without a remedy and accepts one with a remedy', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      throw new Error(\`command failed: \${process.stderr}\`)
      throw new Error(\`command failed: \${process.stderr}; cleared by: retry it\`)
    `,
  })
  expect(findings.forwardedOutputWithoutRemedy).toEqual([
    { file: 'orchestrator/src/example.ts', line: 2 },
  ])
  expect(refusalRemedyViolations(findings, emptyBaseline())).toContain(
    'orchestrator/src/example.ts:2: new forwarded subprocess output without a remedy is not allowed',
  )
})

test('requires the raw-literal and missing-remedy baselines to shrink', () => {
  const baseline = emptyBaseline()
  baseline.rawLiterals['shared/old.ts'] = 1
  baseline.missingRemedies['orchestrator/src/old.ts'] = 1
  expect(refusalRemedyViolations(refusalRemedyFindings({}), baseline)).toEqual([
    'shared/old.ts: raw cleared-by literal baseline may only shrink; lower its count from 1 to 0',
    'orchestrator/src/old.ts: shape-built refusal without a remedy baseline may only shrink; lower its count from 1 to 0',
  ])
})

test('requires every command remedy to name one clearing test or exemption', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      function decide() {
        return refusal('example.stopped', 'stopped', { kind: 'command', argv: ['${PLATFORM_SLUG}', 'repair'] })
      }
    `,
  })
  expect(refusalRemedyViolations(findings, emptyBaseline())).toEqual([
    'orchestrator/src/example.ts:4: command remedy orchestrator/src/example.ts#decide needs a clearing test or exemption',
  ])
})

test('resolves aliased and namespace refusal imports without matching a local helper', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal as refusalValue } from '../../shared/refusal.ts'
      import * as refusalShape from '../../shared/refusal.ts'
      refusalValue('example.aliased', 'aliased')
      refusalShape.refusal('example.namespace', 'namespace')
      function refusal() {}
      refusal('example.local', 'local')
    `,
  })
  expect(findings.commandRemedies).toEqual([])
  expect(findings.missingRemedies).toEqual([
    { file: 'orchestrator/src/example.ts', line: 4 },
    { file: 'orchestrator/src/example.ts', line: 5 },
  ])
})

test('counts a coded refusal without a remedy', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.coded', 'stopped')
    `,
  })
  expect(findings.missingRemedies).toEqual([{ file: 'orchestrator/src/example.ts', line: 3 }])
})

test('counts a coded refusal whose remedy is undefined on one path', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.conditional', 'stopped', detached ? undefined : { kind: 'edit', text: 'retry' })
    `,
  })
  expect(findings.missingRemedies).toEqual([{ file: 'orchestrator/src/example.ts', line: 3 }])
})

test('fails a command case whose clearing test file is missing', () => {
  const files = {
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      function decide() {
        return refusal('example.stopped', 'stopped', { kind: 'command', argv: ['${PLATFORM_SLUG}', 'repair'] })
      }
    `,
  }
  const findings = refusalRemedyFindings(files)
  const baseline = emptyBaseline()
  baseline.commandCases['orchestrator/src/example.ts#decide'] = {
    test: 'orchestrator/src/missing.test.ts: remedy clears refusal',
  }
  expect(refusalRemedyViolations(findings, baseline, files)).toEqual([
    'orchestrator/src/example.ts#decide: clearing test file orchestrator/src/missing.test.ts does not exist',
  ])
})

test('requires a command remedy rendered alone through renderRemedyLine to name a clearing test', () => {
  const findings = refusalRemedyFindings({
    'shared/example.ts': `
      import { renderRemedyLine } from './refusal.ts'
      export const EXAMPLE_REMEDY = renderRemedyLine({ kind: 'command', argv: ['${PLATFORM_SLUG}', 'repair'] })
    `,
  })
  expect(refusalRemedyViolations(findings, emptyBaseline())).toEqual([
    'shared/example.ts:3: command remedy shared/example.ts#EXAMPLE_REMEDY needs a clearing test or exemption',
  ])
})

test('refuses an account config set argv without a reach and accepts one with it', () => {
  expect(
    accountArgvReachFinding([PLATFORM_SLUG, 'config', 'set', 'a/token', '--account']),
  ).toContain("add '--reach', 'all'")
  expect(
    accountArgvReachFinding([
      PLATFORM_SLUG,
      'config',
      'set',
      'a/token',
      '--account',
      '--reach',
      'all',
    ]),
  ).toBeNull()
  expect(accountArgvReachFinding([PLATFORM_SLUG, 'config', 'set', 'a', '--space', 's'])).toBeNull()
})

test('judges the argv literal of a command remedy and names its file and line', () => {
  const files = {
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('x.y', 'why', { kind: 'command', argv: [SLUG, 'config', 'set', 'a/token', '--account'] })
    `,
  }
  const findings = refusalRemedyFindings(files)
  const baseline = emptyBaseline()
  baseline.commandCases['orchestrator/src/example.ts#<top-level>'] = { exemption: 'fixture' }
  expect(refusalRemedyViolations(findings, baseline)).toEqual([
    "orchestrator/src/example.ts:3: command remedy `<expression> config set a/token --account` stores in the active space only; add '--reach', 'all' to its argv",
  ])
})
