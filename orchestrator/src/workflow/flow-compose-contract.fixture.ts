// concern: shared compose trial contract for SQLite and the Postgres record API
import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { installRecordApiClient } from '../../test/fixtures/record-api.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { seedDefinitions, setupHosted } from './flow-command-contract.fixture.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'

type Pin = Parameters<typeof seedDefinitions>[1]
const project = 'fixture'
const slug = 'compose-trial'
const session = 'flow-compose-owner'
const destination = { destinationSpaceId: '' }

function defineTwoSteps(d: Database, pin: Pin, space: string | null) {
  seedDefinitions(d, pin)
  d.run('UPDATE workflow SET slug=? WHERE record_id=?', [slug, pin.workflowVersionId])
  d.run("UPDATE step_catalogue SET slug='shared', space_id=? WHERE record_id=?", [
    space,
    pin.catalogueVersionId,
  ])
  d.run('UPDATE workflow SET space_id=? WHERE record_id=?', [space, pin.workflowVersionId])
  const steps = ['first', 'plan-first', 'last'].map((slug) => ({
    slug,
    title: slug,
    body: 'Review the workflow.',
    stage: 'review',
    lifecycle: slug === 'last' ? 'close' : 'plan',
    step: 'record',
    floor: [],
    jobs: [],
    actions: [],
    autonomy: 'auto',
    needs: [],
  }))
  d.run(
    'UPDATE step_catalogue_version SET catalogue_record_id=?, definition=?, space_id=? WHERE record_id=?',
    [pin.catalogueVersionId, JSON.stringify({ steps }), space, pin.catalogueVersionId],
  )
  d.run('UPDATE workflow_version SET definition=?, space_id=? WHERE record_id=?', [
    JSON.stringify({
      title: 'Compose trial',
      description: 'Start and resume a numbered workflow.',
      arguments: [
        { name: 'key', description: 'Task key' },
        { name: 'branch', description: 'Branch', rebind: true },
      ],
      modes: [
        { slug: 'explore', title: 'Explore', steps: ['first', 'last'] },
        { slug: 'feature', title: 'Feature', steps: ['plan-first', 'last'] },
      ],
    }),
    space,
    pin.workflowVersionId,
  ])
  const legacy = newRecordId()
  d.run('INSERT INTO workflow(record_id,slug,space_id,created_at) VALUES (?,?,?,?)', [
    legacy,
    'report',
    space,
    'now',
  ])
  d.run(
    `INSERT INTO workflow_version(record_id,workflow_record_id,n,status,definition,author,reason,created_at,space_id)
     SELECT ?,?,1,status,json_set(definition,'$.modes',json_array(json_extract(definition,'$.modes[1]'))),
       author,reason,created_at,space_id FROM workflow_version WHERE record_id=?`,
    [legacy, legacy, pin.workflowVersionId],
  )
}

function setup(
  record: RecordLifecycleClient,
  projectId: string,
  pin: Pin,
  d: Database,
  local: boolean,
) {
  d.run('UPDATE project SET name=?, stack=?, settings=? WHERE record_id=?', [
    project,
    'bun',
    JSON.stringify({ docs: { protocol: 'orch-docs' } }),
    fixtureProjectRecordId(d),
  ])
  const taskFlowClient = local ? undefined : setupHosted(d, projectId, record, [])
  d.run(
    "UPDATE project SET settings=json_set(settings, '$.flowTrial', json('true')) WHERE name=?",
    [project],
  )
  defineTwoSteps(d, pin, local ? null : 'space-a')
  const taskRecordId = newRecordId()
  const keyFor = (key: string) => `${key}-${taskRecordId}`.toUpperCase()
  const sessionFor = (owner: string) => `${owner}-${taskRecordId}`
  const start = (
    workflow: string,
    args: Record<string, string>,
    { owner = session, client = record, found = Boolean(args.key) } = {},
  ) =>
    composeWorkflowWithCursor(
      workflow,
      project,
      workflow === slug && !args.key ? 'explore' : 'feature',
      args,
      {
        session: sessionFor(owner),
        taskFlowClient,
        taskKey: found ? args.key!.toUpperCase() : undefined,
        taskRecordId: found ? taskRecordId : null,
        lifecycleClient: client,
        lifecycleDestination: destination,
      },
      d,
      {},
      {},
    )
  const compose = (key?: string, owner = session, client = record, typed = key && keyFor(key)) =>
    start(slug, typed ? { key: typed } : {}, { owner, client })
  const next = (cursor: number) =>
    closeCursorResult(
      {
        project,
        workflow: slug,
        mode: 'explore',
        cursor,
        context: { session: sessionFor(session), taskFlowClient },
        action: 'next',
        args: {},
        note: 'Closed the current step.',
      },
      d,
    )
  const setTrial = (enabled: boolean) =>
    d.run("UPDATE project SET settings=json_set(settings, '$.flowTrial', json(?)) WHERE name=?", [
      JSON.stringify(enabled),
      project,
    ])
  const composeWith = (args: Record<string, string>, found = true) =>
    start(slug, { key: keyFor('DEV-3137'), ...args }, { found })
  const report = (args: Record<string, string> = {}) => start('report', args)
  const legacy = (key: string, typed = keyFor(key)) => report({ key: typed })
  return Object.assign(compose, {
    next,
    setTrial,
    keyFor,
    sessionFor,
    composeWith,
    report,
    legacy,
  })
}

function interrupt<T extends keyof RecordLifecycleClient>(
  client: RecordLifecycleClient,
  method: T,
) {
  return {
    ...client,
    [method]: async (...args: never[]) => {
      await Reflect.apply(client[method], client, args)
      throw new Error('interrupted start')
    },
  }
}

export function flowComposeContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: () => Pin,
  expire: (id: string) => void,
  localDatabase?: () => Database,
) {
  const run =
    (check: (compose: ReturnType<typeof setup>, record: RecordLifecycleClient) => Promise<void>) =>
    async () => {
      const d = localDatabase ? localDatabase() : migratedTestDatabase()
      const record = client()
      try {
        await check(setup(record, projectId(), seed(), d, Boolean(localDatabase)), record)
      } finally {
        if (!localDatabase) {
          installRecordApiClient(null)
          d.close()
        }
      }
    }

  test(
    'a plain report opens a legacy cursor beside an open explore flow',
    run(async (compose, record) => {
      const explore = await compose()
      const report = await compose.report()
      expect(report.cursor).toMatchObject({ opened: true })
      expect(report.cursor!.id).not.toBe(explore.cursor!.id)
      const { items } = await record.listLifecycleChanges(
        { projectId: projectId(), number: report.cursor!.id },
        destination,
      )
      const ownerSession = compose.sessionFor(session)
      expect(items.filter((item) => item.ownerSession === ownerSession)).toEqual([])
    }),
  )

  if (localDatabase) localCursorCoexistence(run)
  typedKeyCase(run, projectId)
  composeRefusals(run, projectId)

  test(
    'trial compose opens and reuses explore and task flows',
    run(async (compose) => {
      const explore = await compose()
      expect(explore.cursor).toMatchObject({ n: 1, slug: 'first', opened: true })
      expect((await compose()).cursor).toMatchObject({ id: explore.cursor!.id, opened: false })
      const keyed = await compose('DEV-3137')
      expect('exploreFlow' in keyed && keyed.exploreFlow).toBe(explore.cursor!.id)
      expect(keyed.cursor!.id).not.toBe(explore.cursor!.id)
      expect((await compose('DEV-3137')).cursor).toMatchObject({
        id: keyed.cursor!.id,
        opened: false,
      })
      await expect(compose('DEV-3137', 'rival')).rejects.toThrow(session)
    }),
  )

  test(
    'keyless Explore keeps its number and stage at advance',
    run(async (compose, record) => {
      const result = await compose()
      const number = result.cursor!.id
      expect(await compose.next(number)).toMatchObject({ stepSlug: 'last' })
      const { items } = await record.listLifecycleChanges(
        { projectId: projectId(), number },
        destination,
      )
      expect(items[0]).toMatchObject({ number, taskKey: null, currentStage: 'explore' })
      const steps = await record.listLifecycleAttempts({ changeId: items[0]!.id }, destination)
      expect(steps.items).toMatchObject([
        { step: 'first', stage: 'explore', status: 'done' },
        { step: 'last', stage: 'explore', status: 'running' },
      ])
      expect(await compose.next(number)).toMatchObject({ finished: true })
      const again = await compose()
      expect(again.cursor).toMatchObject({ opened: true })
      expect(again.cursor!.id).not.toBe(number)
    }),
  )

  test.each(['openLifecycleFlow', 'assignLifecycleFlow', 'moveLifecycleFlow'] as const)(
    'trial compose resumes after stopping at %s',
    (method) =>
      run(async (compose, record) => {
        const key = 'DEV-3137'
        // Inspect the saved write immediately, then retry with the same session.
        let number: number | null = null
        const capturing = {
          ...record,
          openLifecycleFlow: async (...args: Parameters<typeof record.openLifecycleFlow>) => {
            const opened = await record.openLifecycleFlow(...args)
            number = opened.number
            if (method === 'openLifecycleFlow') throw new Error('interrupted start')
            return opened
          },
        }
        const faulted = method === 'openLifecycleFlow' ? capturing : interrupt(capturing, method)
        await expect(compose(key, session, faulted)).rejects.toThrow('interrupted start')
        expect(number).not.toBeNull()
        const { items } = await record.listLifecycleChanges(
          { projectId: projectId(), number: number! },
          destination,
        )
        await expire(items[0]!.id)
        expect((await compose(key)).cursor).toMatchObject({ id: number, n: 1 })
      })(),
  )
}

function typedKeyCase(
  run: (
    check: (compose: ReturnType<typeof setup>, record: RecordLifecycleClient) => Promise<void>,
  ) => () => Promise<void>,
  projectId: () => string,
) {
  test(
    'trial compose stores the key the task has when it is typed in another case',
    run(async (compose, record) => {
      const key = compose.keyFor('DEV-3137')
      const typed = () => compose('DEV-3137', session, record, key.toLowerCase())
      const opened = await typed()
      const { items } = await record.listLifecycleChanges(
        { projectId: projectId(), number: opened.cursor!.id },
        destination,
      )
      expect(items[0]).toMatchObject({ taskKey: key })
      expect((await typed()).cursor).toMatchObject({ id: opened.cursor!.id, opened: false })
    }),
  )
}

function composeRefusals(
  run: (
    check: (compose: ReturnType<typeof setup>, record: RecordLifecycleClient) => Promise<void>,
  ) => () => Promise<void>,
  projectId: () => string,
) {
  test(
    'two trial starts leave a single assigned flow',
    run(async (compose, record) => {
      const key = 'DEV-3137'
      const results = await Promise.allSettled([compose(key), compose(key, 'rival')])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(
        (
          await record.listLifecycleChanges(
            { projectId: projectId(), taskKey: compose.keyFor(key), open: true },
            destination,
          )
        ).items,
      ).toHaveLength(1)
    }),
  )

  test(
    'trial compose refuses an unknown task and changed arguments',
    run(async (compose) => {
      await expect(compose.composeWith({}, false)).rejects.toThrow('was not found')
      const opened = await compose.composeWith({})
      expect((await compose.composeWith({})).cursor).toMatchObject({
        id: opened.cursor!.id,
        opened: false,
      })
      await expect(compose.composeWith({ branch: 'second' })).rejects.toThrow(
        'other values for branch',
      )
    }),
  )

  test(
    'starting an open flow again accepts the branch its recorded tree holds',
    run(async (compose, record) => {
      const opened = await compose.composeWith({})
      const { items } = await record.listLifecycleChanges(
        { projectId: projectId(), taskKey: compose.keyFor('DEV-3137'), open: true },
        destination,
      )
      const change = items[0]!
      await record.writeLifecycleResourceIntent(
        change.id,
        {
          epoch: change.epoch,
          session: compose.sessionFor(session),
          machine: 'fixture-machine',
          kind: 'tree',
          path: '/trees/recorded',
          branch: 'recorded',
          desired: 'present',
          observed: 'present',
        },
        destination,
      )
      expect((await compose.composeWith({ branch: 'recorded' })).cursor).toMatchObject({
        id: opened.cursor!.id,
        opened: false,
      })
      await expect(compose.composeWith({ branch: 'second' })).rejects.toThrow(
        'other values for branch',
      )
    }),
  )

  test(
    'taking over an unfinished start fences the start still in progress',
    run(async (compose, record) => {
      const start = { projectId: projectId(), session: compose.sessionFor(session), compose: true }
      const first = await record.openLifecycleFlow({ ...start, machine: 'one' }, destination)
      const second = await record.openLifecycleFlow({ ...start, machine: 'two' }, destination)
      expect(second.id).toBe(first.id)
      await expect(
        record.assignLifecycleFlow(
          {
            id: first.id,
            epoch: first.epoch,
            session: start.session,
            taskKey: compose.keyFor('DEV-3137'),
            kind: 'feature',
          },
          destination,
        ),
      ).rejects.toMatchObject({ status: 409 })
    }),
  )
}

function localCursorCoexistence(
  run: (
    check: (compose: ReturnType<typeof setup>, record: RecordLifecycleClient) => Promise<void>,
  ) => () => Promise<void>,
) {
  test(
    'an open matching legacy cursor wins after opting into trial',
    run(async (compose) => {
      compose.setTrial(false)
      const prior = await compose.legacy('DEV-CURSOR-FIRST')
      expect(prior.cursor).toMatchObject({ opened: true })
      compose.setTrial(true)
      expect((await compose.legacy('DEV-CURSOR-FIRST')).cursor).toMatchObject({
        id: prior.cursor!.id,
        opened: false,
      })
    }),
  )

  test(
    'a cursor stored under a lower-case key is still reused',
    run(async (compose) => {
      compose.setTrial(false)
      const lower = compose.keyFor('DEV-LOWER').toLowerCase()
      const prior = await compose.legacy('DEV-LOWER', lower)
      compose.setTrial(true)
      expect((await compose.legacy('DEV-LOWER', lower)).cursor).toMatchObject({
        id: prior.cursor!.id,
        opened: false,
      })
    }),
  )

  test(
    'a cursor stored under a mixed-case key blocks a flow for the same task',
    run(async (compose) => {
      compose.setTrial(false)
      const key = compose.keyFor('DEV-MIXED')
      const prior = await compose.legacy('DEV-MIXED', key.replace('DEV', 'Dev'))
      compose.setTrial(true)
      await expect(compose('DEV-MIXED')).rejects.toThrow(`cursor ${prior.cursor!.id}`)
    }),
  )

  test(
    'an existing task flow is resumed before implicit keyless cursor adoption',
    run(async (compose) => {
      const prior = await compose('DEV-FLOW-BEFORE-ADOPT')
      compose.setTrial(false)
      await compose.report()
      compose.setTrial(true)
      expect((await compose('DEV-FLOW-BEFORE-ADOPT')).cursor).toMatchObject({
        id: prior.cursor!.id,
        opened: false,
      })
    }),
  )

  test(
    'turning the trial off cannot open a cursor for a task reserved by a flow',
    run(async (compose) => {
      const prior = await compose('DEV-FLOW-FIRST')
      compose.setTrial(false)
      await expect(compose.legacy('DEV-FLOW-FIRST')).rejects.toThrow(
        `open flow ${prior.cursor!.id}`,
      )
      const typed = compose.keyFor('DEV-FLOW-FIRST').toLowerCase()
      await expect(compose.legacy('DEV-FLOW-FIRST', typed)).rejects.toThrow(
        `open flow ${prior.cursor!.id}`,
      )
    }),
  )
}
