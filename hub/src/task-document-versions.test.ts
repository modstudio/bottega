import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { createTask } from './task.ts'
import { createTaskDocument, getTaskDocument, updateTaskDocument } from './task-document.ts'
import { TASK_DOCUMENT_VERSION_PAGE } from './task-document-revision.ts'
import { getTaskDocumentVersion, listTaskDocumentVersions } from './task-document-versions.ts'
import { printTaskDocumentVersions } from './task-print.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const author = async () => 'Ada'

async function document(role: 'plan' | 'research', title: string) {
  const task = await createTask({ body: SHAPED, project: 'beta', title: 'Versioned documents' })
  return createTaskDocument({ task: task.key, title, body: 'first', role }, {})
}

describe('previous versions of a local document', () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL

  beforeAll(() => {
    delete process.env.BOTTEGA_HOSTED_URL
  })
  beforeEach(resetFixtureStore)
  afterAll(() => {
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
  })

  test('a revised plan keeps the replaced text, readable by its token and listed', async () => {
    const plan = await document('plan', 'Plan')
    await updateTaskDocument(
      plan.label,
      { body: 'second', expectedVersion: plan.version },
      { author },
    )

    const { previous } = await getTaskDocumentVersion(plan.label, plan.version)
    expect(previous).toMatchObject({ body: 'first', title: 'Plan', author: 'Ada' })

    const { versions } = await listTaskDocumentVersions(plan.label)
    const printed = spyOn(console, 'log').mockImplementation(() => {})
    printTaskDocumentVersions(plan.label, { versions, nextCursor: null })
    expect(printed.mock.calls).toEqual([[`${plan.version}  ${previous.replacedAt}  Ada  Plan`]])
    printed.mockRestore()

    await expect(getTaskDocumentVersion(plan.label, 'unknown')).rejects.toThrow(
      `task doc versions ${plan.label}`,
    )
  })

  test('a stale or versionless title change is refused and keeps nothing', async () => {
    const plan = await document('plan', 'Plan')
    await expect(
      updateTaskDocument(plan.label, { title: 'Plan', expectedVersion: 'stale' }, { author }),
    ).rejects.toThrow('changed since version stale')
    await expect(updateTaskDocument(plan.label, { title: 'Plan' }, { author })).rejects.toThrow(
      'requires --version',
    )
    expect((await getTaskDocument(plan.label)).version).toBe(plan.version)
    expect((await listTaskDocumentVersions(plan.label)).versions).toEqual([])
  })

  test('a Research document keeps no history', async () => {
    const research = await document('research', 'Research')
    await updateTaskDocument(
      research.label,
      { body: 'second', expectedVersion: research.version },
      { author },
    )
    expect((await listTaskDocumentVersions(research.label)).versions).toEqual([])
  })
})

describe('paging through previous versions of a local document', () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL

  beforeAll(() => {
    delete process.env.BOTTEGA_HOSTED_URL
    resetFixtureStore()
  })
  afterAll(() => {
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
  })

  test('the cursor continues with the older versions and repeats none', async () => {
    const plan = await document('plan', 'Plan')
    let version = plan.version
    for (let turn = 0; turn <= TASK_DOCUMENT_VERSION_PAGE; turn++) {
      const written = await updateTaskDocument(
        plan.label,
        { body: `revision ${turn}`, expectedVersion: version },
        { author },
      )
      version = written.version
    }

    const first = await listTaskDocumentVersions(plan.label)
    const rest = await listTaskDocumentVersions(plan.label, { cursor: first.nextCursor! })
    const tokens = [...first.versions, ...rest.versions].map((kept) => kept.version)
    expect(first.versions).toHaveLength(TASK_DOCUMENT_VERSION_PAGE)
    expect(rest.versions.map((kept) => kept.body)).toEqual(['first'])
    expect(rest.nextCursor).toBeNull()
    expect(new Set(tokens).size).toBe(TASK_DOCUMENT_VERSION_PAGE + 1)
  })
})
