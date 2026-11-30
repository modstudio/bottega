import { expect, test } from 'bun:test'
import { runtimeDiskResolutionViolationLines } from './check-runtime-disk-resolution.ts'

test('refuses runtime module resolution in production TypeScript', () => {
  expect(
    runtimeDiskResolutionViolationLines(
      [
        "Bun.resolveSync('one', import.meta.dir)",
        "require.resolve('two')",
        "import.meta.resolve('three')",
      ].join('\n'),
      'orchestrator/src/runtime.ts',
    ),
  ).toEqual([1, 2, 3])
})

test('recognizes line-broken property access', () => {
  expect(
    runtimeDiskResolutionViolationLines(
      "Bun . resolveSync('one')\nrequire . resolve ('two')\nimport . meta . resolve ('three')",
      'shared/runtime.ts',
    ),
  ).toEqual([1, 2, 3])
})

test('ignores tests, test fixtures, scripts, and non-TypeScript callers selected by the scan', () => {
  const source = "Bun.resolveSync('one')"
  expect(runtimeDiskResolutionViolationLines(source, 'hub/src/runtime.test.ts')).toEqual([])
  expect(
    runtimeDiskResolutionViolationLines(source, 'orchestrator/test/fixtures/runtime.ts'),
  ).toEqual([])
  expect(runtimeDiskResolutionViolationLines(source, 'scripts/build-binary.ts')).toEqual([])
})
