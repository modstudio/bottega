import { expect, test } from 'bun:test'
import {
  bunServeTimeoutViolationLines,
  bunServeUnjudgedUses,
  bunServeVerdict,
} from './check-bun-serve-timeout.ts'

test('accepts a Bun server with an explicit idle timeout', () => {
  expect(
    bunServeTimeoutViolationLines(
      'Bun.serve({ idleTimeout: 75, fetch() {} })',
      'hub/src/server.ts',
    ),
  ).toEqual([])
})

test('refuses a Bun server without an explicit idle timeout', () => {
  expect(bunServeTimeoutViolationLines('Bun.serve({ fetch() {} })', 'hub/src/server.ts')).toEqual([
    1,
  ])
})

test('refuses a line-broken Bun server without an explicit idle timeout', () => {
  expect(
    bunServeTimeoutViolationLines('Bun\n  .serve({ fetch() {} })', 'hub/src/server.ts'),
  ).toEqual([1])
})

test('refuses Bun.serve options that cannot be inspected inline', () => {
  expect(
    bunServeTimeoutViolationLines(
      'const options = { fetch() {} }\nBun.serve(options)',
      'hub/src/server.ts',
    ),
  ).toEqual([2])
  expect(bunServeTimeoutViolationLines('Bun.serve()', 'hub/src/server.ts')).toEqual([1])
})

test('refuses a value reference to Bun.serve outside a direct call', () => {
  expect(
    bunServeTimeoutViolationLines(
      'const serve = Bun.serve\nserve({ idleTimeout: 75, fetch() {} })',
      'hub/src/server.ts',
    ),
  ).toEqual([1])
})

test('refuses spread options even when the spread may name idleTimeout', () => {
  expect(
    bunServeTimeoutViolationLines(
      'const options = { idleTimeout: 75 }\nBun.serve({ ...options, fetch() {} })',
      'hub/src/server.ts',
    ),
  ).toEqual([2])
})

test('accepts Bun.serve references in type positions', () => {
  expect(
    bunServeTimeoutViolationLines(
      'type Serve = typeof Bun.serve\ntype Server = ReturnType<typeof Bun.serve>',
      'hub/src/server.ts',
    ),
  ).toEqual([])
})

test('ignores test files', () => {
  expect(
    bunServeTimeoutViolationLines('Bun.serve({ fetch() {} })', 'orchestrator/src/example.test.ts'),
  ).toEqual([])
})

test('ignores test directories and spec files', () => {
  expect(
    bunServeTimeoutViolationLines('Bun.serve({ fetch() {} })', 'orchestrator/src/tests/example.ts'),
  ).toEqual([])
  expect(
    bunServeTimeoutViolationLines('Bun.serve({ fetch() {} })', 'orchestrator/src/example.spec.ts'),
  ).toEqual([])
})

test('judges element access to serve on Bun like property access', () => {
  expect(
    bunServeTimeoutViolationLines("Bun['serve']({ fetch() {} })", 'hub/src/server.ts'),
  ).toEqual([1])
  expect(
    bunServeTimeoutViolationLines(
      "Bun['serve']({ idleTimeout: 75, fetch() {} })",
      'hub/src/server.ts',
    ),
  ).toEqual([])
})

test('reports computed access, an alias or a destructured use of Bun as unjudged, not clean', () => {
  const cases: [string, string][] = [
    ['const name = pick()\nBun[name]({ fetch() {} })', 'computed access on Bun'],
    ['const runtime = Bun\nruntime.serve({ fetch() {} })', 'Bun stored as a value'],
    ['const { serve } = Bun\nserve({ fetch() {} })', 'Bun stored as a value'],
    ["import { serve } from 'bun'\nserve({ fetch() {} })", 'serve imported from bun'],
    ["import * as runtime from 'bun'\nruntime.serve({ fetch() {} })", 'serve imported from bun'],
  ]
  for (const [source, reason] of cases) {
    const uses = bunServeUnjudgedUses(source, 'hub/src/server.ts')
    expect(uses).toHaveLength(1)
    expect(uses[0]?.reason).toContain(reason)
    expect(bunServeTimeoutViolationLines(source, 'hub/src/server.ts')).toEqual([])
  }
})

test('leaves type positions, other Bun members and non-production files judged', () => {
  expect(
    bunServeUnjudgedUses(
      "type Spawn = typeof Bun.spawnSync\nconst file = Bun.file('a')\nimport { $ } from 'bun'",
      'hub/src/server.ts',
    ),
  ).toEqual([])
  expect(bunServeUnjudgedUses('const runtime = Bun', 'hub/src/server.test.ts')).toEqual([])
})

test('exempts Bun passed as an argument, since only a stored value can alias serve', () => {
  expect(
    bunServeUnjudgedUses("spyOn(Bun, 'spawnSync')\ntype T = Bun.Subprocess", 'hub/src/server.ts'),
  ).toEqual([])
})

test('the verdict is unchecked when a Bun use cannot be judged and refuted only by a violation', () => {
  expect(bunServeVerdict([], ['a.ts:3 (stored value)'])).toMatchObject({ exit: 77 })
  expect(bunServeVerdict(['a.ts:1: name idleTimeout'], ['a.ts:3'])).toMatchObject({ exit: 1 })
  expect(bunServeVerdict([], [])).toEqual({ exit: 0, message: 'Bun.serve timeout check passed' })
})
