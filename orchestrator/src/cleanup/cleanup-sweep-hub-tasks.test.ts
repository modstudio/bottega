import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { listLocalContextHolders, setLocalContextItem } from '../doc/context-item-store-sqlite.ts'
import { upsertProject } from '../project/projects.ts'
import { clearTaskContextIfSweepStops, sweepHubTasks } from './cleanup-sweep-hub-tasks.ts'

const stop = async () => {
  throw new Error('git refused the repository')
}

describe('clearTaskContextIfSweepStops', () => {
  test('clears after a sweep that stops early and still fails with its error', async () => {
    let clears = 0
    await expect(
      clearTaskContextIfSweepStops(
        stop,
        async () => clears++,
        () => {},
      ),
    ).rejects.toThrow('git refused the repository')
    expect(clears).toBe(1)
  })

  test('adds no clear to a sweep that finishes', async () => {
    let clears = 0
    await clearTaskContextIfSweepStops(
      async () => {},
      async () => clears++,
      () => {},
    )
    expect(clears).toBe(0)
  })

  test('a failing clear is reported and does not replace the sweep error', async () => {
    const reports: string[] = []
    await expect(
      clearTaskContextIfSweepStops(
        stop,
        async () => {
          throw new Error('record unreachable')
        },
        (message) => reports.push(message),
      ),
    ).rejects.toThrow('git refused the repository')
    expect(reports).toEqual(['task context unavailable: record unreachable'])
  })
})

describe('sweepHubTasks', () => {
  test('keeps a ruling on a finished task and clears its other items', async () => {
    const project = `sweep-rulings-${newRecordId()}`
    upsertProject({ recordId: newRecordId(), name: project, path: `/w/${project}`, settings: {} })
    const taskId = newRecordId()
    for (const kind of ['ruling', 'fact'] as const)
      setLocalContextItem({
        holder: `task:${taskId}`,
        slug: kind,
        kind,
        body: `A ${kind}.`,
        source: 'chat 2026-11-13',
        questionNumber: null,
        target: null,
      })
    const lines: string[] = []

    await sweepHubTasks(
      false,
      async (name) =>
        name === project
          ? [{ record_id: taskId, key: 'DEV-1', project, status_category: 'dropped' }]
          : [],
      null,
      {
        log: (line) => lines.push(String(line)),
        error: (line) => lines.push(String(line)),
        setExitCode: () => {},
        keptBranchLine: () => '',
      },
    )

    const holder = listLocalContextHolders('task').find((group) => group.holderId === taskId)
    expect(holder?.items.map((item) => item.kind)).toEqual(['ruling'])
    expect(lines.join('\n')).toContain('removed 1 items')
  })
})
