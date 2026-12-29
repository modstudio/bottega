import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { closeBoundStage } from './workflow-stage-exit-close.ts'

type CloseInput = Parameters<typeof closeBoundStage>[0]

async function close(
  step: Partial<CloseInput['currentStep']>,
  options: Pick<CloseInput, 'outcome' | 'requireRuling'> = { requireRuling: false },
) {
  const database = new Database(':memory:')
  try {
    return await closeBoundStage({
      database,
      row: {
        args: JSON.stringify({ change: 'change-1' }),
        project: 'project',
        record_id: 'cursor-1',
        ordinal: 9,
        step_slug: step.slug ?? 'write',
        workflow_key: 'plan-task',
        task_record_id: null,
      },
      currentStep: {
        slug: 'write',
        title: 'Write',
        body: '',
        lifecycle: 'plan',
        floor: ['recorded-artifact'],
        autonomy: 'ask',
        resolvedAutonomy: { value: 'ask' },
        actions: [],
        jobs: [],
        needs: [],
        ...step,
      },
      nextStep: null,
      evidence: { artifacts: ['exec:1'] },
      arguments: {},
      ports: {
        read: async () => ({ met: true, description: 'Task closed', remedy: 'Close the task' }),
      },
      ...options,
    })
  } finally {
    database.close()
  }
}

test('write accepts an artifact on a signoff step with a recorded-artifact floor', async () => {
  expect(await close({ step: 'signoff' })).toMatchObject({ outputs: ['exec:1'] })
})

test('close-task accepts a met close fact on a tracker-transition floor with operatorRuling', async () => {
  const result = await close({
    slug: 'close-task',
    lifecycle: 'close',
    floor: ['tracker-transition'],
    operatorRuling: true,
  })
  expect(result).toMatchObject({ outputs: ['exec:1'] })
})

test('acceptance closes with an artifact when ruling is the second alternative', async () => {
  const result = await close({
    slug: 'acceptance',
    lifecycle: 'review',
    floor: ['recorded-artifact', 'ruling'],
    operatorRuling: true,
  })
  expect(result).toMatchObject({ outputs: ['exec:1'] })
})

test('dedupe closes with an artifact when ruling is the first alternative', async () => {
  const result = await close({
    slug: 'dedupe',
    step: 'research',
    floor: ['ruling', 'recorded-artifact'],
  })
  expect(result).toMatchObject({ outputs: ['exec:1'] })
})

for (const operatorRuling of [false, true]) {
  test(`signoff requires an answered ruling on a ruling floor with operatorRuling=${operatorRuling}`, async () => {
    await expect(close({ step: 'signoff', floor: ['ruling'], operatorRuling })).rejects.toThrow(
      'no answered ruling',
    )
  })
}

test('a ruling outcome requires an answered ruling even with an artifact', async () => {
  await expect(
    close({ rulingOutcomes: ['retry'] }, { outcome: 'retry', requireRuling: false }),
  ).rejects.toThrow('no answered ruling')
})

test('the re-entry bound requires an answered ruling even with an artifact', async () => {
  await expect(close({}, { requireRuling: true })).rejects.toThrow('no answered ruling')
})
