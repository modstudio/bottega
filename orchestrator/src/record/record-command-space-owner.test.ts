import { expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { register as registerDocs } from '../commands/docs.ts'
import { register as registerLogic } from '../commands/logic.ts'
import { register as registerRecord } from '../commands/record-auth.ts'
import { setRawArgv } from '../commands/support.ts'
import { registerWorkflowCommands } from '../commands/workflow.ts'
import { db, sessionId } from '../database/db.ts'
import * as hubNotes from '../mcp/hub-notes.ts'
import { portCommand } from '../porting/port-commands.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { applyPortCatalogueRow } from '../record/record-cache-port.ts'
import { classAuditCommand } from '../workflow/workflow-class-audit-command.ts'
import { composeWorkflowWithCursor } from '../workflow/workflow-cursor.ts'
import { cursorsCommand } from '../workflow/workflow-cursor-report.ts'
import {
  publishCursorWorkflowFixture,
  workflowCommandPresentation,
} from '../workflow/workflow-store.fixture.ts'
import { workflowTextAttachmentToken } from '../workflow/workflow-text.ts'
import {
  workflowUncoveredCommand,
  workflowUncoveredReport,
} from '../workflow/workflow-uncovered.ts'

test('every owner command refuses a different space before writing or filters its list', async () => {
  const home = 'owner-home'
  const other = 'owner-other'
  const workflow = 'owner-space-flow'
  const space = { [home]: newRecordId(), [other]: newRecordId() }
  const local = db()
  const at = new Date().toISOString()
  publishCursorWorkflowFixture(workflow, [
    { slug: 'default', title: 'Default', default: true, steps: ['verify'] },
  ])
  async function fixture(project: string, slug: keyof typeof space, path: string, key: string) {
    const recordId = newRecordId()
    upsertProject({
      recordId,
      name: project,
      path,
      stack: 'bun',
      settings: {
        space: slug,
        gate: 'bun run check',
        trunk: 'main',
        docs: { protocol: 'orch-docs' },
      },
    })
    const opened = await composeWorkflowWithCursor(
      workflow,
      project,
      'default',
      { key },
      { session: sessionId() },
      undefined,
      {},
      {},
    )
    rememberProjectSpace(local, project, space[slug])
    const cursor = opened.cursor!.id
    const row = local
      .query<{ record_id: string }, [string, number]>(
        'SELECT record_id FROM workflow_cursor WHERE project=? AND number=?',
      )
      .get(project, cursor)!
    applyPortCatalogueRow(local, 'port_ref', {
      id: newRecordId(),
      spaceId: space[slug],
      targetProjectId: recordId,
      taskKey: key,
      note: project,
      createdAt: at,
      updatedAt: at,
      resolvedAt: null,
      deletedAt: null,
      version: 1,
    })
    return { cursor, cursorId: row.record_id, recordId }
  }

  const project = PLATFORM_SLUG
  const source = 'other-project'
  const homeKey = 'HOME-1'
  const otherKey = 'OTHER-1'
  const owned = await fixture(project, home, gitToplevel(process.cwd())!, homeKey)
  const selected = await fixture(source, other, '/fixture/other-project', otherKey)
  local
    .query('UPDATE workflow_cursor SET args=? WHERE record_id=?')
    .run(JSON.stringify({ key: homeKey, change: newRecordId() }), owned.cursorId)
  const textId = newRecordId()
  local
    .query(
      'INSERT INTO workflow_step_text (record_id,cursor_record_id,step_ordinal,step_slug,body,created_at) VALUES (?,?,0,?,?,?)',
    )
    .run(textId, owned.cursorId, 'verify', 'fixture text', at)

  const uncoveredAt = new Date(Date.parse(at) - 1_000).toISOString()
  const insertRun = local.query(`
    INSERT INTO run (number,record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,project_record_id,launch_key)
    VALUES (?,?,?,'codex','implement','fixture',0,'','ok',?,?)
  `)
  insertRun.run(100, newRecordId(), uncoveredAt, owned.recordId, 'HOME-2')
  insertRun.run(101, newRecordId(), uncoveredAt, selected.recordId, 'OTHER-2')

  const output: string[] = []
  const presentation = workflowCommandPresentation(output)
  const print = (value: unknown) => output.push(JSON.stringify(value))
  const shown = () => JSON.parse(output[0]!)
  const cursor = ['--cursor', String(owned.cursor)]
  const owner = ['--project', project]
  const pair = [source, project]
  const task = [homeKey, ...owner]
  const cli = async (path: string, tail: string[]) => {
    const publicPath = path.split(' ')
    const ownerPath =
      path.startsWith('doc port ') || path === 'workflow epic' || path === 'workflow fix-defect'
        ? publicPath.slice(1)
        : publicPath
    const argv = [...ownerPath, ...tail]
    const program = new Command().exitOverride().enablePositionalOptions()
    if (path.startsWith('record ')) registerRecord(program)
    else if (path.startsWith('doc port ')) registerDocs(program)
    else if (argv[0] === 'workflow')
      registerWorkflowCommands(program, presentation, {
        stdinIsTTY: () => false,
        stdinText: async () => 'fixture text',
        probeRunner: async () => {
          throw new Error('unexpected child execution')
        },
      })
    else registerLogic(program)
    setRawArgv(argv)
    await withRequestedSpace(other, () => program.parseAsync(argv, { from: 'user' }))
  }
  const listCases: Record<string, () => Promise<void>> = {
    'workflow cursors': async () => {
      await cursorsCommand(['workflow', 'cursors', '--all', '--json'], print)
      expect(shown()).toMatchObject([{ project: source, workflow_key: otherKey }])
      expect(shown()).toHaveLength(1)
    },
    'workflow class-audit': async () => {
      const cursors = [owned.cursorId, selected.cursorId] as const
      const relabel = local.query(
        'UPDATE workflow_cursor SET workflow_slug=?,closed=? WHERE record_id=?',
      )
      const closed = JSON.stringify([{ slug: 'implement-fix' }])
      for (const id of cursors) relabel.run('fix-defect', closed, id)
      const readNotes = spyOn(hubNotes, 'listHubNotes').mockImplementation(async (p) => {
        expect(p).toBe(source)
        return [{ promoted_task: otherKey }] as Awaited<ReturnType<typeof hubNotes.listHubNotes>>
      })
      try {
        await classAuditCommand(['workflow', 'class-audit', '--since', '2020-01-01'], print)
        expect(shown()).toEqual({
          count: 1,
          cursors: [{ number: selected.cursor, workflow: 'fix-defect', key: otherKey }],
        })
      } finally {
        readNotes.mockRestore()
        for (const id of cursors) relabel.run(workflow, '[]', id)
      }
    },
    'workflow uncovered': async () => {
      await workflowUncoveredCommand({ json: true }, presentation, (input) =>
        workflowUncoveredReport(input, {
          claimList: async (p) => {
            expect(p).toBe(source)
            return { claims: [] }
          },
        }),
      )
      expect(shown().days.flatMap((day: { tasks: unknown[] }) => day.tasks)).toEqual([
        { project: source, key: 'OTHER-2' },
      ])
    },
    'doc port ref list': async () => {
      await portCommand(
        'ref',
        'list',
        ['port', 'ref', 'list'],
        {
          has: (name) => name === 'json',
          flag: () => undefined,
        },
        {
          log: (value) => output.push(String(value)),
          writeStdout: async () => {},
          exitCode: () => {},
        },
      )
      expect(shown()).toMatchObject([{ task_key: otherKey }])
      expect(shown()).toHaveLength(1)
    },
  }
  const refusals: Record<string, string[]> = {
    'workflow abandon': cursor,
    'workflow back': ['plan', ...cursor, '--reason', 'fixture'],
    'workflow attach': cursor,
    'workflow await': [...cursor, '--question', 'Fixture?'],
    'workflow compose': [workflow, ...owner],
    'workflow convert': owner,
    'workflow dispatch': ['implement', ...cursor],
    'workflow epic': [homeKey],
    'workflow exec': ['--', 'true'],
    'workflow fix-defect': [homeKey],
    'workflow handoff': [workflow, ...cursor, ...owner, '--reason', 'fixture'],
    'workflow hydrate': ['--cwd', process.cwd()],
    'workflow import': ['--cwd', process.cwd()],
    'workflow land create': cursor,
    'workflow land merge': ['1', ...cursor],
    'workflow next': [...cursor, '--note', 'fixture'],
    'workflow probe': ['--', 'true'],
    'workflow promote-tree': ['--cwd', process.cwd()],
    'workflow queue': [homeKey, ...owner, '--session', 'fixture'],
    'workflow repin': cursor,
    'workflow rule': [...cursor, '--ruling', 'fixture'],
    'workflow start-child': [...cursor, ...owner],
    'workflow step': cursor,
    'workflow task': task,
    'workflow text show': [workflowTextAttachmentToken(textId)],
    'doc port baseline set': [...pair, 'abc123'],
    'doc port baseline show': pair,
    'doc port ref delete-error': task,
    'doc port ref resolve': task,
    'doc port ref set': [
      ...task,
      '--sources',
      JSON.stringify([{ project: source, commits: [], paths: [], note: 'fixture' }]),
      '--note',
      'fixture',
    ],
    'doc port ref show': task,
    'doc port skip add': [...pair, 'candidate', '--reason', 'fixture'],
    'doc port skip list': pair,
    'record public-doc clear': [home, project],
    'record public-doc designate': [home, project],
    'record space delete': [home, '--confirm', home],
    'record space delete-trial': [home],
    'record space move-project': [project, '--to', other],
    'record space switch': [home, '--short-name', 'fixture', '--display-name', 'Fixture'],
  }
  const paths = Object.keys(commandSpaces).filter(
    (path) => /^(workflow|doc port|record) /.test(path) && commandSpaces[path] === 'owner',
  )
  expect([...Object.keys(refusals), ...Object.keys(listCases)].sort()).toEqual(paths.sort())

  const client = createMemoryRecordApiClient()
  const attempted: string[] = []
  const methods = {
    ...client,
    async whoami() {
      return {
        ...(await client.whoami()),
        activeSpaceId: space[home],
        memberships: [
          { slug: home, space_id: space[home], permission: 'write' as const },
          { slug: other, space_id: space[other], permission: 'write' as const },
        ],
      }
    },
  }
  installRecordApiClient(
    new Proxy(methods, {
      get(target, key: keyof typeof methods) {
        if (key === 'whoami') return target.whoami
        return () => {
          attempted.push(String(key))
          throw new Error(`unexpected hosted call ${String(key)}`)
        }
      },
    }),
  )
  const originalUrl = process.env.BOTTEGA_RECORD_API_URL
  try {
    for (const path of paths) {
      if (path.startsWith('record '))
        process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
      else delete process.env.BOTTEGA_RECORD_API_URL
      const runList = listCases[path]
      output.length = 0
      if (runList) {
        await withRequestedSpace(other, runList)
        continue
      }
      const before = local.serialize()
      await expect(cli(path, refusals[path]!), path).rejects.toThrow(`retry with --space ${home}`)
      expect(attempted, path).toEqual([])
      expect(local.serialize(), path).toEqual(before)
    }
  } finally {
    if (originalUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = originalUrl
    installRecordApiClient(null)
  }
})
