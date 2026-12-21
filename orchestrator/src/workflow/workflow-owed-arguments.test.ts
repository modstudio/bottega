import { describe, expect, test } from 'bun:test'
import {
  owedStepArguments,
  owedWorkflowArguments,
  releasedArguments,
} from './workflow-owed-arguments.ts'

const definition = {
  arguments: [
    { name: 'key', required: true, description: '' },
    { name: 'worktree', required: true, rebind: true, description: '' },
    { name: 'branch', required: true, description: '' },
  ],
}
const rebound = (name: string, newValue: string) => ({
  event: 'argument-rebound' as const,
  name,
  oldValue: 'x',
  newValue,
  at: 't',
})

describe('owed workflow arguments', () => {
  test('a rebind argument emptied by a release is released until it is bound again', () => {
    expect(releasedArguments([rebound('worktree', '')])).toEqual(['worktree'])
    expect(releasedArguments([rebound('worktree', ''), rebound('worktree', '/new')])).toEqual([])
    expect(releasedArguments([])).toEqual([])
  })

  test('a released argument is dropped when no remaining step names it', () => {
    const missing = [{ name: 'worktree' }, { name: 'branch' }]
    expect(owedWorkflowArguments(missing, ['worktree'], new Set(['branch']))).toEqual([
      { name: 'branch' },
    ])
  })

  test('a remaining step that names the argument keeps it owed', () => {
    const missing = [{ name: 'worktree' }]
    expect(owedWorkflowArguments(missing, ['worktree'], new Set(['worktree']))).toEqual(missing)
  })

  test('an argument no release cleared stays owed', () => {
    const missing = [{ name: 'worktree' }, { name: 'branch' }]
    expect(owedWorkflowArguments(missing, [], new Set())).toEqual(missing)
  })

  test('a released argument the definition does not flag rebind is still released', () => {
    const plain = {
      ...definition,
      arguments: [{ name: 'worktree', required: true, description: '' }],
    }
    const steps = [{ slug: 'a', body: 'A', floor: [] }] as never
    const modes = [{ mode: { slug: 'm', steps: [] }, steps: [{ slug: 'a' }] }] as never
    const owed = (released: string[]) =>
      owedStepArguments({
        definition: { ...plain, title: '', description: '', modes: [] } as never,
        catalogueSteps: steps,
        modes,
        stepSlug: 'a',
        args: {},
        released,
      }).map(({ name }) => name)
    expect(owed(['worktree'])).toEqual([])
    expect(owed([])).toEqual(['worktree'])
  })

  test('owed steps count text from the named step onward, floor and status included', () => {
    const steps = (last: object) =>
      [
        { slug: 'a', body: 'A {{worktree}}', floor: [] },
        { slug: 'b', body: 'B', floor: [] },
        { slug: 'c', body: 'C', floor: [], ...last },
      ] as never
    const modes = [
      { mode: { slug: 'm', steps: [] }, steps: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }] },
    ] as never
    const owed = (stepSlug: string, last: object) =>
      owedStepArguments({
        definition: { ...definition, title: '', description: '', modes: [] } as never,
        catalogueSteps: steps(last),
        modes,
        stepSlug,
        args: { key: 'K', branch: 'b' },
        released: ['worktree'],
      }).map(({ name }) => name)
    expect(owed('a', {})).toEqual(['worktree'])
    expect(owed('b', {})).toEqual([])
    expect(owed('b', { floor: ['{{worktree}}'] })).toEqual(['worktree'])
    expect(owed('b', { expectedStatus: ['x {{worktree}}'] })).toEqual(['worktree'])
  })
})
