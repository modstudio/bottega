import { expect, test } from 'bun:test'
import { CALL_BUDGETS, type CallBudgetName } from '../../../shared/call-budgets.ts'
import { quiesceMachineForSleep, restoreMachineSleepResources } from './machine-sleep-quiesce.ts'

const which: typeof Bun.which = (name) => name
const unit = 'hub-collect.service'

test.each(['unit', 'Compose stack'])('restores a %s whose stop throws', async (resource) => {
  const calls: { operation: string; budget: CallBudgetName }[] = []
  const run = (argv: string[], budget: CallBudgetName) => {
    const operation = argv[2] === 'stop' || argv[2] === 'start' ? argv[2] : argv.at(-1)!
    if (argv[2] === 'list-units') {
      expect(budget).toBe('process-table')
      return resource === 'unit' ? unit : ''
    }
    if (argv[1] === 'ps') {
      expect(budget).toBe('process-table')
      return 'app\t/example'
    }
    calls.push({ operation, budget })
    if (operation === 'stop') throw new Error('stop deadline exceeded')
    return ''
  }
  await expect(quiesceMachineForSleep({ which, run })).rejects.toThrow('stop deadline exceeded')
  expect(calls).toEqual([
    { operation: 'stop', budget: 'service-lifecycle' },
    { operation: 'start', budget: 'service-lifecycle' },
  ])
  expect(CALL_BUDGETS['service-lifecycle'].deadlineMs).toBeGreaterThan(90_000)
})

test('restore attempts all stacks and units and reports all start failures', async () => {
  const calls: string[] = []
  const run = (argv: string[]) => {
    const name = argv[1] === 'compose' ? argv[3]! : argv.at(-1)!
    calls.push(name)
    if (name === 'app' || name === unit) throw new Error(`failed to start ${name}`)
    return ''
  }
  await expect(
    restoreMachineSleepResources(
      {
        userUnits: [unit, 'next.service'],
        composeStacks: ['app', 'other'].map((project) =>
          JSON.stringify({ project, cwd: '/example' }),
        ),
      },
      { which, run },
    ),
  ).rejects.toThrow('failed to start app; Error: failed to start hub-collect.service')
  expect(calls).toEqual(['app', 'other', unit, 'next.service'])
})
