import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  issueHandoffText,
  issueOutcomeDocument,
  storedIssueHandoff,
  writeIssueHandoff,
} from './issue-handoff.ts'

test('the coordinator writes its handoff as the task handoff item', async () => {
  const written: unknown[] = []
  await writeIssueHandoff('DEV-9', 'Issue handback', 'Body', 'run-id', async (input) => {
    written.push(input)
    return {} as never
  })
  expect(written).toEqual([
    {
      task: 'DEV-9',
      id: 'handoff',
      kind: 'handoff',
      source: 'issue coordinator run run-id',
      body: 'Issue handback\n\nBody',
    },
  ])
})

test('an over-limit handoff is cut to the limit and ends with where to read the record', () => {
  const cut = issueHandoffText('DEV-9', 'Title', 'x'.repeat(5000), 'run-id')
  expect(cut).toHaveLength(4000)
  expect(cut.endsWith(`record: ${PLATFORM_SLUG} run result run-id]`)).toBe(true)
  const withoutRun = issueHandoffText('DEV-9', 'Title', 'x'.repeat(5000), null)
  expect(withoutRun.endsWith(`record: ${PLATFORM_SLUG} task show DEV-9]`)).toBe(true)
})

test('the stored handoff is the handoff item of the task, when there is one', async () => {
  const read = (items: Array<{ kind: string; body: string }>) =>
    (async () => ({ items })) as unknown as Parameters<typeof storedIssueHandoff>[1]
  expect(
    await storedIssueHandoff(
      'DEV-9',
      read([
        { kind: 'fact', body: 'other' },
        { kind: 'handoff', body: 'taken over' },
      ]),
    ),
  ).toBe('taken over')
  expect(await storedIssueHandoff('DEV-9', read([]))).toBeNull()
})

test('an over-limit outcome keeps the verdict, the resume line and the open questions', () => {
  const body = issueOutcomeDocument(
    { key: 'DEV-9' },
    {
      outcome: 'fixed',
      cause_location: 'orch-code',
      cause_matched_report: true,
      established_cause: 'c'.repeat(3000),
      reproduction: { command: 'x', base_commit: 'abc', environment: 'worker', seed: null },
      before: 'b'.repeat(3000),
      not_established: 'nothing',
      questions: [{ question: 'Which one?' }],
    },
    {
      verdict: ['Ready to land: no', 'Fix run: run-id'],
      extra: ['g'.repeat(5000)],
      resumeLine: 'Resume with: the resume command',
    },
  )
  const cut = issueHandoffText('DEV-9', 'Title', body, 'run-id')
  expect(cut).toHaveLength(4000)
  for (const kept of ['Ready to land: no', 'Fix run: run-id', 'the resume command', 'Which one?'])
    expect(cut).toContain(kept)
  expect(cut.endsWith(`record: ${PLATFORM_SLUG} run result run-id]`)).toBe(true)
})
