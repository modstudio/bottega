import { describe, expect, test } from 'bun:test'
import {
  owedStepArguments,
  owedWorkflowArguments,
  releasedRebindArguments,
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
    expect(releasedRebindArguments([rebound('worktree', '')])).toEqual(['worktree'])
    expect(releasedRebindArguments([rebound('worktree', ''), rebound('worktree', '/new')])).toEqual(
      [],
    )
    expect(releasedRebindArguments([])).toEqual([])
  })

  test('a released rebind argument is dropped when no remaining step names it', () => {
    const missing = [{ name: 'worktree' }, { name: 'branch' }]
    expect(owedWorkflowArguments(definition, missing, ['worktree'], ['Run {{branch}}'])).toEqual([
      { name: 'branch' },
    ])
  })

  test('a remaining step that names the argument keeps it owed', () => {
    const missing = [{ name: 'worktree' }]
    expect(owedWorkflowArguments(definition, missing, ['worktree'], ['cd {{worktree}}'])).toEqual(
      missing,
    )
  })

  test('an argument no release cleared stays owed', () => {
    const missing = [{ name: 'worktree' }, { name: 'branch' }]
    expect(owedWorkflowArguments(definition, missing, [], [])).toEqual(missing)
    expect(owedWorkflowArguments(definition, [{ name: 'branch' }], ['branch'], [])).toEqual([
      { name: 'branch' },
    ])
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
