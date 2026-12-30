import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import { checkCommandProjectSpace } from '../record/record-command-space.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { abandonSelectedWorkflowCursorForClose } from './workflow-cursor.ts'
import { closeCursor } from './workflow-cursor-close.ts'
import {
  type SelectableCursorRow,
  selectWorkflowCursorForClose,
} from './workflow-cursor-selection.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import {
  abandonCursor,
  selectAndNextWorkflowStep as nextWorkflowStep,
} from './workflow-cursor-test.fixture.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import {
  attachedTextReferenceMeetsFloor,
  attachWorkflowText,
  attachWorkflowTextByHandle,
  decideWorkflowTextAttach,
  redactWorkflowTextAttachmentTokens,
  showWorkflowText,
  WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES,
  WORKFLOW_TEXT_CURSOR_MAX_BYTES,
  workflowTextFacts,
  workflowTextIdsToDelete,
  workflowTextLinkState,
} from './workflow-text.ts'
import { promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

const context = { session: 'text-owner' }
const attachmentToken = (prefix = 'attached-text') => [prefix, newRecordId()].join(':')

const database = testDatabaseFixture((d) => {
  seedWorkflows(d)
  d.query(
    'INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?)',
  ).run(
    'fixture',
    process.cwd(),
    'bun',
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
    }),
  )
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      steps: [
        ...current.steps,
        ...['source', 'consumer', 'final'].map((slug) => ({
          slug: `text-${slug}`,
          lifecycle: 'implement',
          title: `Text ${slug}`,
          body: `Text ${slug}.`,
          floor: ['recorded-artifact'],
          jobs: [],
          actions: [],
          stage: 'plan',
          autonomy: 'auto',
          needs: slug === 'consumer' ? ['workflow-text'] : [],
        })),
      ],
    },
    'text attachment fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'publish fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'text-fixture',
    {
      title: 'Text fixture',
      description: 'Exercises workflow text.',
      arguments: [],
      modes: [
        {
          slug: 'default',
          title: 'Default',
          default: true,
          steps: ['text-source', 'text-consumer', 'text-final'],
        },
      ],
    },
    'text attachment fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('text-fixture', workflow.n, 'publish fixture', 'test', d)
})

async function open(d: Database): Promise<number> {
  return (
    await getWorkflowStepWithCursor(
      'text-fixture',
      'fixture',
      'text-source',
      {},
      'default',
      context,
      d,
      {},
    )
  ).cursor
}

const abandon = async (d: Database, cursor: number, reason: string) =>
  await abandonCursor('text-fixture', 'fixture', 'default', {}, reason, context, d, cursor)

const rowCount = (d: Database, cursor: number) =>
  (
    d
      .query<{ count: number }, [number]>(
        `SELECT COUNT(*) AS count FROM workflow_step_text
          WHERE cursor_record_id=(SELECT record_id FROM workflow_cursor WHERE number=?)`,
      )
      .get(cursor) as { count: number }
  ).count

describe('workflow text decisions', () => {
  test('attachment token redaction is case-insensitive', () => {
    const replacement = '[omitted]'
    expect(redactWorkflowTextAttachmentTokens(attachmentToken(), replacement)).toBe(replacement)
    expect(redactWorkflowTextAttachmentTokens(attachmentToken('ATTACHED-TEXT'), replacement)).toBe(
      replacement,
    )
    expect(redactWorkflowTextAttachmentTokens(attachmentToken('Attached-Text'), replacement)).toBe(
      replacement,
    )
  })

  test('attachment token redaction preserves surrounding and Unicode text', () => {
    const replacement = '[omitted]'
    expect(
      redactWorkflowTextAttachmentTokens(`before ${attachmentToken()} after`, replacement),
    ).toBe(`before ${replacement} after`)
    expect(redactWorkflowTextAttachmentTokens(`İİ ${attachmentToken()} end`, replacement)).toBe(
      `İİ ${replacement} end`,
    )
  })

  test('attachment token redaction handles adjacent tokens and leaves other text unchanged', () => {
    const replacement = '[omitted]'
    expect(
      redactWorkflowTextAttachmentTokens(`${attachmentToken()}${attachmentToken()}`, replacement),
    ).toBe(`${replacement}${replacement}`)
    expect(redactWorkflowTextAttachmentTokens('ordinary workflow text', replacement)).toBe(
      'ordinary workflow text',
    )
  })

  test('link state distinguishes linked, keyless, and unresolved stages', () => {
    expect(workflowTextLinkState({ workflow_key: 'DEV-2620', task_record_id: 'task-id' })).toBe(
      'linked',
    )
    expect(workflowTextLinkState({ workflow_key: '', task_record_id: null })).toBe('keyless')
    expect(workflowTextLinkState({ task_record_id: null })).toBe('keyless')
    expect(workflowTextLinkState({ workflow_key: 'DEV-2620', task_record_id: null })).toBe(
      'unresolved',
    )
  })

  test('deletion preserves unresolved texts, removes keyless texts, and removes copied linked texts', () => {
    const rowIds = ['one', 'two', 'three', 'four', 'five', 'six']
    expect(
      workflowTextIdsToDelete({
        linkState: 'unresolved',
        rowIds,
        copiedIds: new Set(),
      }),
    ).toEqual([])
    expect(
      workflowTextIdsToDelete({
        linkState: 'keyless',
        rowIds,
        copiedIds: new Set(),
      }),
    ).toEqual(rowIds)
    expect(
      workflowTextIdsToDelete({
        linkState: 'linked',
        rowIds,
        copiedIds: new Set(['two', 'five']),
      }),
    ).toEqual(['two', 'five'])
  })

  test('attach permission names both measured byte bounds and ownership', async () => {
    expect(
      decideWorkflowTextAttach({
        state: 'running',
        ownerSession: 'owner',
        callerSession: 'other',
        attachmentBytes: 1,
        cursorBytes: 0,
      }),
    ).toMatchObject({
      action: 'refuse',
      message: expect.stringContaining('another session'),
    })
    expect(
      decideWorkflowTextAttach({
        state: 'running',
        ownerSession: 'owner',
        callerSession: 'owner',
        attachmentBytes: WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES + 1,
        cursorBytes: 0,
      }),
    ).toEqual({
      action: 'refuse',
      message:
        `WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES is ${WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES} bytes; ` +
        `the attachment is ${WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES + 1} bytes; shorten the text and attach it again`,
    })
    expect(
      decideWorkflowTextAttach({
        state: 'running',
        ownerSession: 'owner',
        callerSession: 'owner',
        attachmentBytes: 1,
        cursorBytes: WORKFLOW_TEXT_CURSOR_MAX_BYTES,
      }),
    ).toMatchObject({
      action: 'refuse',
      message: expect.stringContaining(
        `the cursor would hold ${WORKFLOW_TEXT_CURSOR_MAX_BYTES + 1} bytes`,
      ),
    })
  })

  test('an attached-text reference is bound to its cursor and exact step', async () => {
    const attachment = {
      id: 'attachment-9',
      cursorId: 'cursor-3',
      stepOrdinal: 2,
      stepSlug: 'research',
      body: 'notes',
    }
    expect(
      attachedTextReferenceMeetsFloor({
        cursorId: 'cursor-3',
        stepOrdinal: 2,
        stepSlug: 'research',
        attachment,
      }),
    ).toBe(true)
    expect(
      attachedTextReferenceMeetsFloor({
        cursorId: 'cursor-4',
        stepOrdinal: 2,
        stepSlug: 'research',
        attachment,
      }),
    ).toBe(false)
    expect(
      attachedTextReferenceMeetsFloor({
        cursorId: 'cursor-3',
        stepOrdinal: 3,
        stepSlug: 'design',
        attachment,
      }),
    ).toBe(false)
  })

  test('facts carry all text only for the declared cursor-local need, ordered by step and id', async () => {
    const rows = [
      {
        id: 'attachment-4',
        cursorId: 'cursor-1',
        stepOrdinal: 2,
        stepSlug: 'decompose',
        body: 'breakdown',
      },
      {
        id: 'attachment-2',
        cursorId: 'cursor-1',
        stepOrdinal: 1,
        stepSlug: 'research',
        body: 'research',
      },
      {
        id: 'attachment-3',
        cursorId: 'cursor-1',
        stepOrdinal: 2,
        stepSlug: 'decompose',
        body: 'constraints',
      },
    ]
    expect(workflowTextFacts([], rows)).toEqual({})
    expect(workflowTextFacts(['workflow-text'], rows)).toEqual({
      workflowText: [
        { stepSlug: 'research', body: 'research' },
        { stepSlug: 'decompose', body: 'constraints' },
        { stepSlug: 'decompose', body: 'breakdown' },
      ],
    })
  })
})

describe('workflow text lifecycle', () => {
  test('keyed attach distinguishes an unknown task in hub from a known task without a cursor', async () => {
    const d = database()
    const identity = {
      project: 'fixture',
      workflow: 'text-fixture',
      mode: 'default',
      key: 'DEV-404',
    }

    await expect(
      attachWorkflowText(
        identity,
        undefined,
        'unknown task body',
        {
          ...context,
          taskRecordId: null,
        },
        d,
      ),
    ).rejects.toThrow('task key DEV-404 names no task in hub')
    await expect(
      attachWorkflowText(
        identity,
        undefined,
        'known task body',
        {
          ...context,
          taskRecordId: 'task-dev-404',
          taskStatusCategory: 'open',
        },
        d,
      ),
    ).rejects.toThrow('workflow has no live cursor; fetch its current step first')
  })

  test('keyed attach without a cursor selects the task open stage', async () => {
    const d = database()
    const cursor = await open(d)
    const stage = d
      .query<{ record_id: string; project_record_id: string }, [number]>(
        'SELECT record_id,project_record_id FROM workflow_cursor WHERE number=?',
      )
      .get(cursor)!
    const flowRecordId = newRecordId()
    d.query(
      `INSERT INTO task_flow
       (record_id,task_record_id,project_record_id,state,open_stage_cursor_record_id,
        created_at,updated_at,revision)
       VALUES (?,'task-dev-2538',?,'open',?,'2026-11-20','2026-11-20',1)`,
    ).run(flowRecordId, stage.project_record_id, stage.record_id)
    d.query(
      `UPDATE workflow_cursor
       SET workflow_key='DEV-2538',args=?,task_record_id='task-dev-2538',task_flow_record_id=?
       WHERE number=?`,
    ).run(JSON.stringify({ key: 'DEV-2538' }), flowRecordId, cursor)

    const reference = await attachWorkflowText(
      {
        project: 'fixture',
        workflow: 'text-fixture',
        mode: 'default',
        key: 'DEV-2538',
      },
      undefined,
      'keyed research body',
      { ...context, taskRecordId: 'task-dev-2538', taskStatusCategory: 'open' },
      d,
    )

    expect(reference).toStartWith('attached-text:')
    expect(
      d
        .query<{ cursor_record_id: string }, []>('SELECT cursor_record_id FROM workflow_step_text')
        .get()?.cursor_record_id,
    ).toBe(stage.record_id)
  })

  test('attach then close meets the floor, injects text, and stores only a marker in the trail', async () => {
    const d = database()
    const cursor = await open(d)
    const reference = await attachWorkflowTextByHandle(
      cursor,
      'research body',
      context,
      d,
      checkCommandProjectSpace,
    )
    expect(
      d.query<{ record_id: string }, []>('SELECT record_id FROM workflow_step_text').get()
        ?.record_id,
    ).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    const rendered = await nextWorkflowStep(
      'text-fixture',
      'fixture',
      'default',
      {},
      'research attached',
      context,
      d,
      { artifacts: [reference] },
      {},
      cursor,
    )
    expect(rendered).toContain('"workflowText"')
    expect(rendered).toContain('research body')
    const closed = (
      d
        .query<{ closed: string }, [number]>('SELECT closed FROM workflow_cursor WHERE number=?')
        .get(cursor) as { closed: string }
    ).closed
    expect(closed).toContain('attached-text')
    expect(closed).not.toContain(reference)
    expect(closed).not.toContain('research body')
  })

  test('closing a workflow-text step deletes every attachment while the cursor stays live', async () => {
    const d = database()
    const cursor = await open(d)
    const source = await attachWorkflowTextByHandle(
      cursor,
      'source',
      context,
      d,
      checkCommandProjectSpace,
    )
    await nextWorkflowStep(
      'text-fixture',
      'fixture',
      'default',
      {},
      'source attached',
      context,
      d,
      { artifacts: [source] },
      {},
      cursor,
    )
    const consumer = await attachWorkflowTextByHandle(
      cursor,
      'consumer copy',
      context,
      d,
      checkCommandProjectSpace,
    )
    await nextWorkflowStep(
      'text-fixture',
      'fixture',
      'default',
      {},
      'task written',
      context,
      d,
      { artifacts: [consumer] },
      {},
      cursor,
    )
    expect(rowCount(d, cursor)).toBe(0)
    expect(
      d
        .query<{ state: string }, [number]>('SELECT state FROM workflow_cursor WHERE number=?')
        .get(cursor)?.state,
    ).toBe('running')
  })

  test('finish and abandon each remove cursor text', async () => {
    const finished = database()
    const finishedCursor = await open(finished)
    for (const note of ['source', 'consumer', 'final']) {
      const reference = await attachWorkflowTextByHandle(
        finishedCursor,
        note,
        context,
        finished,
        checkCommandProjectSpace,
      )
      await nextWorkflowStep(
        'text-fixture',
        'fixture',
        'default',
        {},
        note,
        context,
        finished,
        { artifacts: [reference] },
        {},
        finishedCursor,
      )
    }
    expect(rowCount(finished, finishedCursor)).toBe(0)

    const abandoned = database()
    const abandonedCursor = await open(abandoned)
    const abandonedReference = await attachWorkflowTextByHandle(
      abandonedCursor,
      'discard me',
      context,
      abandoned,
      checkCommandProjectSpace,
    )
    await abandon(abandoned, abandonedCursor, 'no longer needed')
    expect(rowCount(abandoned, abandonedCursor)).toBe(0)
    await expect(showWorkflowText(abandonedReference, abandoned)).rejects.toThrow(
      `${abandonedReference} has no live workflow text or copy link in this machine's store; an id attached on another machine is not readable here.`,
    )
  })

  test('a hosted miss names the record and caller spaces checked by show', async () => {
    const previousRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    installRecordApiClient(createMemoryRecordApiClient())
    try {
      await expect(
        showWorkflowText('attached-text:11111111-1111-4111-8111-111111111111', database()),
      ).rejects.toThrow('has no live workflow text or copy link in the record for your spaces')
    } finally {
      installRecordApiClient(null)
      if (previousRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
      else process.env.BOTTEGA_RECORD_API_URL = previousRecordApiUrl
    }
  })

  test('the service refuses text over either live byte bound', async () => {
    const d = database()
    const cursor = await open(d)
    await expect(
      attachWorkflowTextByHandle(
        cursor,
        'x'.repeat(WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES + 1),
        context,
        d,
        checkCommandProjectSpace,
      ),
    ).rejects.toThrow('WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES')
    await attachWorkflowTextByHandle(
      cursor,
      'x'.repeat(WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES),
      context,
      d,
      checkCommandProjectSpace,
    )
    await attachWorkflowTextByHandle(
      cursor,
      'y'.repeat(WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES),
      context,
      d,
      checkCommandProjectSpace,
    )
    await expect(
      attachWorkflowTextByHandle(cursor, 'z', context, d, checkCommandProjectSpace),
    ).rejects.toThrow('WORKFLOW_TEXT_CURSOR_MAX_BYTES')
  })
})

function linkCursor(d: Database, cursor: number): void {
  d.query('UPDATE workflow_cursor SET task_record_id=? WHERE number=?').run('task-dev-1975', cursor)
}

const copyCount = (d: Database) =>
  d.query<{ count: number }, []>('SELECT COUNT(*) count FROM workflow_text_copy').get()?.count

describe('task-linked workflow text', () => {
  test('closing keeps every attachment in the workflow record and copies none', async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    const references = [
      await attachWorkflowTextByHandle(cursor, 'first', context, d, checkCommandProjectSpace),
      await attachWorkflowTextByHandle(cursor, 'second', context, d, checkCommandProjectSpace),
    ]
    await closeCursor(
      { action: 'abandon', surface: 'cli', cursor, args: {}, context, reason: 'done' },
      d,
    )
    expect(copyCount(d)).toBe(0)
    expect(
      await Promise.all(references.map((reference) => showWorkflowText(reference, d))),
    ).toEqual([
      expect.objectContaining({ kind: 'live', body: 'first' }),
      expect.objectContaining({ kind: 'live', body: 'second' }),
    ])
  })

  test('a copy recorded earlier still redirects once its cursor closes', async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    const reference = await attachWorkflowTextByHandle(
      cursor,
      'copied before',
      context,
      d,
      checkCommandProjectSpace,
    )
    d.query(
      `INSERT INTO workflow_text_copy
         (record_id,workflow_text_record_id,cursor_record_id,task_document_reference,copied_at)
       SELECT ?,record_id,cursor_record_id,'DEV-1975/1',created_at FROM workflow_step_text`,
    ).run(newRecordId())
    await closeCursor(
      { action: 'abandon', surface: 'cli', cursor, args: {}, context, reason: 'done' },
      d,
    )
    expect(rowCount(d, cursor)).toBe(0)
    expect(await showWorkflowText(reference, d)).toMatchObject({
      kind: 'redirect',
      documentReference: 'DEV-1975/1',
    })
  })

  test('a cursor that moved after selection is refused rather than closed from a stale row', async () => {
    const d = database()
    const cursor = await open(d)
    const selected = (await selectWorkflowCursorForClose(
      {},
      cursor,
      context.session,
      d,
    )) as SelectableCursorRow
    d.query("UPDATE workflow_cursor SET ordinal=1,step_slug='text-consumer' WHERE number=?").run(
      cursor,
    )
    await expect(
      abandonSelectedWorkflowCursorForClose(selected, 'stale close', context, d, {}),
    ).rejects.toThrow('changed while it was being closed')
  })
})
