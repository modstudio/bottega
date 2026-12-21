import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import {
  accountArgvReachFinding,
  type RefusalRemedyBaseline,
  refusalRemedyFindings,
  refusalRemedyVerdict,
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
  ).toContain('add `--reach all`')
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
    'orchestrator/src/example.ts:3: config set --account stores in the active space only; add `--reach all` (argv: `--reach`, `all`) to the remedy',
  ])
})

test('reports a remedy it cannot resolve to an inline kind object as unreadable, never as no command', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.call', 'stopped', remedyFor(input))
      refusal('example.template', 'stopped', \`run \${tool} repair\`)
      refusal('example.kind', 'stopped', { kind: pick() })
      refusal('example.list', 'stopped', [{ kind: 'edit', text: 'a' }, ...others])
      refusal('example.inline', 'stopped', { kind: 'edit', text: 'retry' })
    `,
  })
  expect(findings.unreadableRemedies.map(({ line }) => line)).toEqual([3, 4, 5, 6])
  expect(findings.commandRemedies).toEqual([])
})

test('accepts a forwarded parameter remedy, since it is checked where it is produced', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      function decide(remedy: Remedy) { return refusal('example.forwarded', 'stopped', remedy) }
      function outer() { return refusal('example.free', 'stopped', remedy) }
    `,
  })
  expect(findings.unreadableRemedies.map(({ line }) => line)).toEqual([4])
})

test('accepts a helper or const only when its scanned definition is an inline kind object', () => {
  const findings = refusalRemedyFindings({
    'shared/remedies.ts': `
      export const editRemedy = (text: string) => ({ kind: 'edit' as const, text })
      export const REPAIR = { kind: 'command', argv: ['${PLATFORM_SLUG}', 'repair'] } as const
      export function pick(flag: boolean) {
        return flag ? { kind: 'edit', text: 'a' } : { kind: 'command', argv: ['${PLATFORM_SLUG}', 'b'] }
      }
      export const dynamic = (value: Remedy) => lookup(value)
    `,
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      import { REPAIR, dynamic, editRemedy, pick } from '../../shared/remedies.ts'
      refusal('example.helper', 'stopped', editRemedy('retry'))
      refusal('example.const', 'stopped', REPAIR)
      refusal('example.branches', 'stopped', pick(true))
      refusal('example.dynamic', 'stopped', dynamic(value))
      refusal('example.unscanned', 'stopped', unscannedRemedy())
    `,
  })
  expect(findings.commandRemedies.map(({ line }) => line)).toEqual([5, 6])
  expect(findings.unreadableRemedies.map(({ line }) => line)).toEqual([7, 8])
})

test('reads a map callback that returns inline kind objects', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.map', 'stopped', items.map((item) => ({ kind: 'command', argv: [item] })))
      refusal('example.mapped-unreadable', 'stopped', items.map((item) => remedyOf(item)))
    `,
  })
  expect(findings.commandRemedies.map(({ line }) => line)).toEqual([3])
  expect(findings.unreadableRemedies.map(({ line }) => line)).toEqual([4])
})

test('reads an array literal of inline kind objects element by element', () => {
  const findings = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.valid', 'stopped', [{ kind: 'edit', text: 'a' }, { kind: 'command', argv: ['${PLATFORM_SLUG}', 'repair'] }])
      refusal('example.edits', 'stopped', [{ kind: 'edit', text: 'a' }, { kind: 'edit', text: 'b' }])
      refusal('example.unreadable', 'stopped', [{ kind: 'edit', text: 'a' }, \`b\`])
    `,
  })
  expect(findings.commandRemedies.map(({ line }) => line)).toEqual([3])
  expect(findings.unreadableRemedies).toEqual([{ file: 'orchestrator/src/example.ts', line: 5 }])
})

test('a same-named helper in an unrelated module does not change another site verdict', () => {
  const site = {
    'hub/src/one.ts':
      "export const remedy = { kind: 'command', argv: ['" +
      PLATFORM_SLUG +
      "', 'repair'] } as const",
    'hub/src/collision-site.ts': `
      import { refusal } from '../../shared/refusal.ts'
      import { remedy } from './one.ts'
      refusal('example.collision', 'stopped', remedy)
    `,
  }
  const alone = refusalRemedyFindings(site)
  const withCollision = refusalRemedyFindings({
    ...site,
    'hub/src/two.ts': "export const remedy = { kind: 'edit', text: 'fix it' } as const",
  })

  expect(alone.commandRemedies).toHaveLength(1)
  expect(withCollision.commandRemedies).toEqual(alone.commandRemedies)
  expect(withCollision.unreadableRemedies).toEqual([])
})

test('a helper name with no resolvable import is unreadable at its own site only', () => {
  const findings = refusalRemedyFindings({
    'hub/src/one.ts': "export const remedy = { kind: 'edit', text: 'fix it' } as const",
    'hub/src/lost.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.lost', 'stopped', remedy)
    `,
    'hub/src/found.ts': `
      import { refusal } from '../../shared/refusal.ts'
      import { remedy } from './one.ts'
      refusal('example.found', 'stopped', remedy)
    `,
  })

  expect(findings.unreadableRemedies).toEqual([{ file: 'hub/src/lost.ts', line: 3 }])
})

test('reads a remedy obtained from the refusal pass port as an edit remedy', () => {
  const findings = refusalRemedyFindings({
    'hub/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      import { refusalPass } from './refusal-pass-port.ts'
      refusal('example.pass', 'stopped', refusalPass().remedy('example.pass'))
    `,
    'hub/src/other.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.other', 'stopped', somewhere().remedy('example.other'))
    `,
  })

  expect(findings.unreadableRemedies).toEqual([{ file: 'hub/src/other.ts', line: 3 }])
  expect(findings.commandRemedies).toEqual([])
})

test('the verdict is unchecked when a remedy cannot be read and refuted by a violation', () => {
  const unreadable = refusalRemedyFindings({
    'orchestrator/src/example.ts': `
      import { refusal } from '../../shared/refusal.ts'
      refusal('example.unreadable', 'stopped', lookup(code))
    `,
  })
  const clean = refusalRemedyFindings({})

  expect(refusalRemedyVerdict(unreadable, [])).toMatchObject({ exit: 77 })
  expect(refusalRemedyVerdict(unreadable, ['a violation'])).toMatchObject({ exit: 1 })
  expect(refusalRemedyVerdict(clean, []).exit).toBe(0)
})
