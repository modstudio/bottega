import { expect, test } from 'bun:test'
import { handBuiltRefusals, handBuiltRefusalViolations } from './check-hand-built-refusals.ts'

const file = (body: string, path = 'orchestrator/src/example.ts') => ({
  [path]: `import { refusal, renderRefusal } from '../../shared/refusal.ts'\n${body}`,
})

test('counts a hand-built refusal and names its file and line', () => {
  const found = handBuiltRefusals(file("throw new Error('refusing to do x: y')"))
  expect(found).toEqual([{ file: 'orchestrator/src/example.ts', line: 2 }])
})

test('counts template, multi-line and substituted refusals', () => {
  const found = handBuiltRefusals(
    file(
      [
        `throw new Error(\`refusing \${noun}: y\`)`,
        'throw new Error(',
        '  `refusing x`,',
        ')',
        'throw new Error(`refusing`)',
      ].join('\n'),
    ),
  )
  expect(found).toHaveLength(3)
})

test('counts a one-line and a multi-line concatenated refusal', () => {
  const found = handBuiltRefusals(
    file(
      [
        "throw new Error('refusing x: ' + detail)",
        'throw new Error(',
        "  'refusing y: ' +",
        '    detail +',
        "    ' cleared by: edit z',",
        ')',
      ].join('\n'),
    ),
  )
  expect(found).toHaveLength(2)
})

test('passes refusals built with refusal() and ordinary errors', () => {
  const found = handBuiltRefusals(
    file(
      [
        "throw new Error(renderRefusal(refusal('area.condition', 'refusing x', { kind: 'edit', text: 'edit y' })))",
        "throw new Error('could not read the file')",
        'throw new Error(message)',
      ].join('\n'),
    ),
  )
  expect(found).toEqual([])
})

test('counts "refusing" anywhere in the message by word, and not inside a longer word', () => {
  const found = handBuiltRefusals(
    file(
      [
        "throw new Error('doc has no revision; refusing canon')",
        'throw new Error(`worktree ${root} is recorded twice; refusing to refresh`)',
        "throw new Error('a ' + 'refusing' + ' b')",
        "throw new Error('the unrefusing party')",
        "throw new Error('refusings are fine')",
      ].join('\n'),
    ),
  )
  expect(found.map(({ line }) => line)).toEqual([2, 3, 4])
})

test('skips test and declaration files', () => {
  expect(
    handBuiltRefusals(file("throw new Error('refusing x')", 'orchestrator/src/example.test.ts')),
  ).toEqual([])
})

test('fails a rise, and a fall the baseline does not record, and passes an equal count', () => {
  const one = [{ file: 'a.ts', line: 1 }]
  expect(handBuiltRefusalViolations(one, { count: 0 })[0]).toContain('baseline allows 0')
  expect(handBuiltRefusalViolations([], { count: 1 })[0]).toContain('lower "count"')
  expect(handBuiltRefusalViolations(one, { count: 1 })).toEqual([])
})

test('counts a refusal whose message is a conditional', () => {
  const found = handBuiltRefusals(
    file(
      "throw new Error(flag ? 'x is missing; refusing to run' : 'y is missing; refusing to run')",
    ),
  )
  expect(found).toHaveLength(1)
})
