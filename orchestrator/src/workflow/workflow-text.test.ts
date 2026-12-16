import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { testDatabaseFixture } from '../database/test-database.fixture.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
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
  WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES,
  WORKFLOW_TEXT_CURSOR_MAX_BYTES,
  workflowTextFacts,
  workflowTextIdsToDelete,
  workflowTextLinkState,
} from './workflow-text.ts'
import {
  closeCursorWithTextCopy,
  copyWorkflowTextForCursor,
  cursorForWorkflowTextCopy,
  showWorkflowText,
  type WorkflowTaskDocument,
  type WorkflowTextDocumentPorts,
  workflowTextCopyReport,
  workflowTextUncopiedReport,
} from './workflow-text-copy.ts'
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
    expect(redactWorkflowTextAttachmentTokens(`before ${attachmentToken()} after`, replacement)).toBe(
      `before ${replacement} after`,
    )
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
    const reference = await attachWorkflowTextByHandle(cursor, 'research body', context, d)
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
    const source = await attachWorkflowTextByHandle(cursor, 'source', context, d)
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
    const consumer = await attachWorkflowTextByHandle(cursor, 'consumer copy', context, d)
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
      const reference = await attachWorkflowTextByHandle(finishedCursor, note, context, finished)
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
    )
    await abandon(abandoned, abandonedCursor, 'no longer needed')
    expect(rowCount(abandoned, abandonedCursor)).toBe(0)
    await expect(showWorkflowText(abandonedReference, abandoned)).rejects.toThrow(
      `${abandonedReference} has no live workflow text or copy link in this machine's store; an id attached on another machine is readable only through its task document.`,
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
      ),
    ).rejects.toThrow('WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES')
    await attachWorkflowTextByHandle(
      cursor,
      'x'.repeat(WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES),
      context,
      d,
    )
    await attachWorkflowTextByHandle(
      cursor,
      'y'.repeat(WORKFLOW_TEXT_ATTACHMENT_MAX_BYTES),
      context,
      d,
    )
    await expect(attachWorkflowTextByHandle(cursor, 'z', context, d)).rejects.toThrow(
      'WORKFLOW_TEXT_CURSOR_MAX_BYTES',
    )
  })
})

const taskReader = async () => ({
  key: 'DEV-1975',
  record_id: 'task-dev-1975',
  project: 'fixture',
})

function linkCursor(d: Database, cursor: number): void {
  d.query('UPDATE workflow_cursor SET task_record_id=? WHERE number=?').run('task-dev-1975', cursor)
}

function documentFake(initial: WorkflowTaskDocument[] = []): {
  ports: WorkflowTextDocumentPorts
  created: { title: string; body: string; reference: string }[]
} {
  const documents = [...initial]
  const created: { title: string; body: string; reference: string }[] = []
  return {
    created,
    ports: {
      async list() {
        return documents
      },
      async create(_task, _project, title, body) {
        const reference = `DEV-1975/${documents.length + 1}`
        documents.push({ reference, title })
        created.push({ title, body, reference })
        return reference
      },
    },
  }
}

describe('task-linked workflow text preservation', () => {
  test('a task kept in its own tracker reports unsupported once and preserves every text', async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    const references = [
      await attachWorkflowTextByHandle(cursor, 'first external text', context, d),
      await attachWorkflowTextByHandle(cursor, 'second external text', context, d),
    ]
    let documentCalls = 0
    const documents: WorkflowTextDocumentPorts = {
      async list() {
        documentCalls += 1
        return []
      },
      async create() {
        documentCalls += 1
        return 'DEV-1975/1'
      },
    }

    const result = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(cursor, d),
      d,
      async () => ({
        key: 'STAR-6294',
        record_id: 'task-dev-1975',
        project: 'fixture',
        source: 'git',
      }),
      documents,
    )
    const expected =
      `task STAR-6294 is kept in its project's own tracker; workflow text copy does not support it, ` +
      `and each text stays readable with ${PLATFORM_SLUG} workflow text show <reference>: ${references.join(', ')}`
    const reports = [workflowTextCopyReport(result), workflowTextUncopiedReport(result)]

    expect(reports).toEqual([expected, expected])
    expect(reports.join('\n')).not.toContain('retry:')
    expect(documentCalls).toBe(0)
    expect(rowCount(d, cursor)).toBe(2)
    expect(
      await Promise.all(references.map((reference) => showWorkflowText(reference, d))),
    ).toEqual([
      expect.objectContaining({ kind: 'live', body: 'first external text' }),
      expect.objectContaining({ kind: 'live', body: 'second external text' }),
    ])
  })

  test("a task whose source is 'local' copies every text normally", async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    await attachWorkflowTextByHandle(cursor, 'first local text', context, d)
    await attachWorkflowTextByHandle(cursor, 'second local text', context, d)
    const fake = documentFake()

    const result = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(cursor, d),
      d,
      async () => ({
        key: 'DEV-1975',
        record_id: 'task-dev-1975',
        project: 'fixture',
        source: 'local',
      }),
      fake.ports,
    )
    const reports = [workflowTextCopyReport(result), workflowTextUncopiedReport(result)]

    expect(fake.created.map((row) => row.body)).toEqual(['first local text', 'second local text'])
    expect(
      d.query<{ count: number }, []>('SELECT COUNT(*) count FROM workflow_text_copy').get()?.count,
    ).toBe(2)
    expect(result.copied).toHaveLength(2)
    expect(result.unsupported).toBeNull()
    expect(
      reports.every((report) => !report.includes('workflow text copy does not support it')),
    ).toBe(true)
  })

  test("a task record from another project is not readable through the cursor's project", async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    await attachWorkflowTextByHandle(cursor, 'project-scoped text', context, d)
    let documentCalls = 0
    const documents: WorkflowTextDocumentPorts = {
      async list() {
        documentCalls += 1
        return []
      },
      async create() {
        documentCalls += 1
        return 'DEV-1975/1'
      },
    }

    const result = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(cursor, d),
      d,
      async () => ({
        key: 'OTHER-1',
        record_id: 'task-dev-1975',
        project: 'another-project',
        source: 'local',
      }),
      documents,
    )
    expect(result.uncopied).toEqual([
      expect.objectContaining({
        reason: 'task record task-dev-1975 is not readable in project fixture',
      }),
    ])
    expect(documentCalls).toBe(0)
  })

  test('the close service copies through a context-only task link and leaves a redirect', async () => {
    const d = database()
    const cursor = await open(d)
    d.query("UPDATE workflow_cursor SET workflow_key='DEV-1975',args=? WHERE number=?").run(
      JSON.stringify({ key: 'DEV-1975' }),
      cursor,
    )
    const reference = await attachWorkflowTextByHandle(cursor, 'context-linked body', context, d)
    const fake = documentFake()
    await closeCursorWithTextCopy(
      {
        action: 'abandon',
        surface: 'cli',
        project: 'fixture',
        workflow: 'text-fixture',
        mode: 'default',
        key: 'DEV-1975',
        cursor,
        args: { key: 'DEV-1975' },
        context: { ...context, taskRecordId: 'task-dev-1975' },
        reason: 'copied before close',
      },
      d,
      taskReader,
      fake.ports,
    )
    expect(fake.created).toHaveLength(1)
    expect(
      d.query<{ count: number }, []>('SELECT COUNT(*) count FROM workflow_text_copy').get()?.count,
    ).toBe(1)
    expect(await showWorkflowText(reference, d)).toMatchObject({
      kind: 'redirect',
      documentReference: 'DEV-1975/1',
    })
  })

  test('an unlinked close deletes its text and never calls the document port', async () => {
    const d = database()
    const cursor = await open(d)
    const reference = await attachWorkflowTextByHandle(cursor, 'not linked', context, d)
    const refusing: WorkflowTextDocumentPorts = {
      list: async () => {
        throw new Error('an unlinked close must not list task documents')
      },
      create: async () => {
        throw new Error('an unlinked close must not create task documents')
      },
    }
    const result = await closeCursorWithTextCopy(
      { action: 'abandon', surface: 'cli', cursor, args: {}, context, reason: 'not linked' },
      d,
      taskReader,
      refusing,
    )
    expect(result).not.toContain('uncopied')
    expect(rowCount(d, cursor)).toBe(0)
    await expect(showWorkflowText(reference, d)).rejects.toThrow(
      "has no live workflow text or copy link in this machine's store",
    )
  })

  test('refused close validation makes no document-port call', async () => {
    let calls = 0
    const documents: WorkflowTextDocumentPorts = {
      async list() {
        calls += 1
        return []
      },
      async create() {
        calls += 1
        return 'DEV-1975/1'
      },
    }
    const nextDb = database()
    const nextCursor = await open(nextDb)
    linkCursor(nextDb, nextCursor)
    await attachWorkflowTextByHandle(nextCursor, 'must not copy', context, nextDb)
    await expect(
      closeCursorWithTextCopy(
        {
          action: 'next',
          project: 'fixture',
          workflow: 'text-fixture',
          mode: 'default',
          cursor: nextCursor,
          args: {},
          context,
        },
        nextDb,
        taskReader,
        documents,
      ),
    ).rejects.toThrow('--note is required')

    const terminalDb = database()
    const terminalCursor = await open(terminalDb)
    linkCursor(terminalDb, terminalCursor)
    await attachWorkflowTextByHandle(terminalCursor, 'terminal text', context, terminalDb)
    await abandon(terminalDb, terminalCursor, 'first close')
    await expect(
      closeCursorWithTextCopy(
        {
          action: 'abandon',
          surface: 'cli',
          cursor: terminalCursor,
          args: {},
          context,
          reason: 'refused repeat',
        },
        terminalDb,
        taskReader,
        documents,
      ),
    ).rejects.toThrow('is abandoned')
    expect(calls).toBe(0)
  })

  test('a cursor that moves during the copy is refused rather than closed from a stale row', async () => {
    const moves = [
      {
        update: "UPDATE workflow_cursor SET ordinal=1,step_slug='text-consumer' WHERE number=?",
        refusal: 'changed while its attached text was copied',
        state: 'running',
      },
      {
        update: "UPDATE workflow_cursor SET state='abandoned' WHERE number=?",
        refusal: 'is abandoned',
        state: 'abandoned',
      },
    ]
    for (const move of moves) {
      const d = database()
      const cursor = await open(d)
      linkCursor(d, cursor)
      await attachWorkflowTextByHandle(cursor, 'copied while another session advances', context, d)
      const fake = documentFake()
      const create = fake.ports.create
      fake.ports.create = async (...args) => {
        d.query(move.update).run(cursor)
        return create(...args)
      }
      await expect(
        closeCursorWithTextCopy(
          {
            action: 'abandon',
            surface: 'cli',
            cursor,
            args: {},
            context,
            reason: 'stale close',
          },
          d,
          taskReader,
          fake.ports,
        ),
      ).rejects.toThrow(move.refusal)
      expect(
        d
          .query<{ state: string }, [number]>('SELECT state FROM workflow_cursor WHERE number=?')
          .get(cursor)?.state,
      ).toBe(move.state)
    }
  })

  test('finish and abandon preserve every attachment as a readable document redirect', async () => {
    for (const terminal of ['finish', 'abandon'] as const) {
      const d = database()
      const cursor = await open(d)
      linkCursor(d, cursor)
      const fake = documentFake()
      const references: string[] = []
      if (terminal === 'finish') {
        for (const note of ['source', 'consumer', 'final']) {
          const reference = await attachWorkflowTextByHandle(
            cursor,
            `${terminal} ${note}`,
            context,
            d,
          )
          references.push(reference)
          await copyWorkflowTextForCursor(
            await cursorForWorkflowTextCopy(cursor, d),
            d,
            taskReader,
            fake.ports,
          )
          await nextWorkflowStep(
            'text-fixture',
            'fixture',
            'default',
            {},
            note,
            context,
            d,
            { artifacts: [reference] },
            {},
            cursor,
          )
        }
      } else {
        references.push(
          await attachWorkflowTextByHandle(cursor, `${terminal} first`, context, d),
          await attachWorkflowTextByHandle(cursor, `${terminal} second`, context, d),
        )
        await copyWorkflowTextForCursor(
          await cursorForWorkflowTextCopy(cursor, d),
          d,
          taskReader,
          fake.ports,
        )
        await abandon(d, cursor, 'done')
      }
      for (const reference of references) {
        const shown = await showWorkflowText(reference, d)
        expect(shown.kind).toBe('redirect')
      }
      expect(fake.created.map((row) => row.body)).toEqual(
        terminal === 'finish'
          ? ['finish source', 'finish consumer', 'finish final']
          : ['abandon first', 'abandon second'],
      )
    }
  })

  test('a failed copy does not block close, and terminal retry copies then deletes the live row', async () => {
    const d = database()
    const cursor = await open(d)
    linkCursor(d, cursor)
    const reference = await attachWorkflowTextByHandle(cursor, 'survives failure', context, d)
    const failing = documentFake()
    failing.ports.create = async () => {
      throw new Error('document service unavailable')
    }
    const failed = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(cursor, d),
      d,
      taskReader,
      failing.ports,
    )
    expect(failed.uncopied).toHaveLength(1)
    await abandon(d, cursor, 'close anyway')
    expect(workflowTextUncopiedReport(failed)).toContain('workflow text copy --cursor')
    expect(await showWorkflowText(reference, d)).toMatchObject({
      kind: 'live',
      body: 'survives failure',
    })

    const retry = documentFake()
    await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(cursor, d),
      d,
      taskReader,
      retry.ports,
    )
    expect(rowCount(d, cursor)).toBe(0)
    expect(await showWorkflowText(reference, d)).toMatchObject({
      kind: 'redirect',
      documentReference: 'DEV-1975/1',
    })
  })

  test('retry reuses only an exact first title token, never a prefix collision', async () => {
    const exactDb = database()
    const exactCursor = await open(exactDb)
    linkCursor(exactDb, exactCursor)
    const exactReference = await attachWorkflowTextByHandle(exactCursor, 'exact', context, exactDb)
    const exactId = exactReference.slice('attached-text:'.length)
    const exact = documentFake([
      { reference: 'DEV-1975/7', title: `attached-text:${exactId} original-step` },
    ])
    const exactResult = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(exactCursor, exactDb),
      exactDb,
      taskReader,
      exact.ports,
    )
    expect(exactResult.copied).toEqual([
      { id: exactId, documentReference: 'DEV-1975/7', reused: true },
    ])
    expect(exact.created).toHaveLength(0)

    const prefixDb = database()
    const prefixCursor = await open(prefixDb)
    linkCursor(prefixDb, prefixCursor)
    const prefixReference = await attachWorkflowTextByHandle(
      prefixCursor,
      'prefix',
      context,
      prefixDb,
    )
    const prefixId = prefixReference.slice('attached-text:'.length)
    const prefix = documentFake([
      { reference: 'DEV-1975/8', title: `attached-text:${prefixId}x collision` },
    ])
    const prefixResult = await copyWorkflowTextForCursor(
      await cursorForWorkflowTextCopy(prefixCursor, prefixDb),
      prefixDb,
      taskReader,
      prefix.ports,
    )
    expect(prefixResult.copied[0]).toMatchObject({ reused: false })
    expect(prefix.created[0]?.title).toBe(`attached-text:${prefixId} text-source`)
  })
})
