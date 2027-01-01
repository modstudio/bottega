import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { CALLER_ENVIRONMENT_KEY, recordCallerToken } from '../../shared/record-caller.ts'
import { FILED_ISSUE_REPORT_TITLE } from '../../shared/task-shape.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { createHubProgram, run, usesReadOnlyStoreHandle } from './cli-program.ts'
import { createNote } from './note.ts'
import { commentTask, createTask, showTask } from './task.ts'
import { UNATTRIBUTED } from './task-attribution.ts'
import { createTaskDocument, getTaskDocument } from './task-document.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

let parentCaller: string | undefined
let keyStore: string | undefined

beforeEach(() => {
  resetFixtureStore()
  keyStore = process.env.BOTTEGA_KEYSTORE
  process.env.BOTTEGA_KEYSTORE = 'file'
  parentCaller = process.env[CALLER_ENVIRONMENT_KEY]
  delete process.env[CALLER_ENVIRONMENT_KEY]
})

afterEach(() => {
  if (keyStore === undefined) delete process.env.BOTTEGA_KEYSTORE
  else process.env.BOTTEGA_KEYSTORE = keyStore
  if (parentCaller === undefined) delete process.env[CALLER_ENVIRONMENT_KEY]
  else process.env[CALLER_ENVIRONMENT_KEY] = parentCaller
})

test('run scopes real command actions to the public CLI path and restores the parent caller', async () => {
  const observed: string[] = []
  const invocation = { ownerPath: ['lease'], publicPath: ['machine', 'lease'] }
  const first = createHubProgram()
  first.hook('postAction', () => void observed.push(recordCallerToken()))

  expect(await run(first, ['lease', '--json'], invocation)).toBe(0)
  expect(observed).toEqual(['cli:machine/lease'])
  expect(process.env[CALLER_ENVIRONMENT_KEY]).toBeUndefined()

  process.env[CALLER_ENVIRONMENT_KEY] = 'hook:parent'
  const second = createHubProgram()
  second.hook('postAction', () => void observed.push(recordCallerToken()))
  expect(await run(second, ['lease', '--json'], invocation)).toBe(0)
  expect(observed.at(-1)).toBe('cli:machine/lease.hook:parent')
  expect(process.env[CALLER_ENVIRONMENT_KEY]).toBe('hook:parent')
})

test('lease and task queries use a read-only store handle unless show refreshes its tracker', () => {
  expect(usesReadOnlyStoreHandle(['lease', '--json'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['task', 'list'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['task', 'show', 'DEV-1'])).toBeTrue()
  expect(usesReadOnlyStoreHandle(['task', 'show', 'DEV-1', '--fresh'])).toBeFalse()
  expect(usesReadOnlyStoreHandle(['task', 'set', 'DEV-1'])).toBeFalse()
})

test('lease JSON reports a free store through the read-only command', async () => {
  const stdout: string[] = []
  const log = spyOn(console, 'log').mockImplementation((message) => stdout.push(String(message)))
  try {
    expect(await run(createHubProgram(), ['lease', '--json'])).toBe(0)
    expect(JSON.parse(stdout.at(-1) ?? '')).toEqual({
      free: true,
      holder: null,
      since: null,
      age: null,
      until: null,
      watcher: null,
      revision: null,
      expectedCollectors: ['runs', 'transcripts', 'git', 'tasks'],
      skippedCollectors: [
        { project: 'alpha', reason: 'no alpha/mcp/url and alpha/mcp/token in the config store' },
      ],
    })
  } finally {
    log.mockRestore()
  }
})

test('run resets repeat state after parsing fails before an action', async () => {
  const command = createHubProgram()
  expect(await run(command, ['tasks', '--hours', '1', '--unknown'])).toBe(1)
  expect(await run(command, ['tasks', '--hours', '2'])).toBe(0)
})

function command(root: Command, ...path: string[]): Command {
  return path.reduce((parent, name) => {
    const child = parent.commands.find((candidate) => candidate.name() === name)
    if (!child) throw new Error(`missing command ${path.join(' ')}`)
    return child
  }, root)
}

test('collect help lists the local source names accepted by --only', () => {
  const collect = command(createHubProgram(), 'collect')
  expect(collect.options.find(({ long }) => long === '--only')?.flags).toBe(
    '--only <runs|transcripts|git|tasks>',
  )
})

test('Commander binds scalar, repeatable, and presence options without losing targets', async () => {
  const duplicateCases = [
    ['tasks', '--hours', '1', '--hours', '2'],
    ['task', 'list', '--project', 'alpha', '--project', 'beta'],
    ['note', 'new', 'text', '--project', 'alpha', '--project', 'beta'],
    ['report', 'subscribe', '--recipient', 'one', '--recipient', 'two'],
    ['outbox', 'trace', '--row', 'one', '--row', 'two'],
  ]
  for (const argv of duplicateCases) {
    const fresh = createHubProgram()
    await expect(run(fresh, argv)).resolves.toBe(1)
  }

  const notes = createHubProgram()
  const noteList = command(notes, 'note', 'list')
  noteList.parseOptions(['--session', 'one', '--session', 'two'])
  expect(noteList.opts().session).toEqual(['one', 'two'])

  const reports = createHubProgram()
  const subscribe = command(reports, 'report', 'subscribe')
  subscribe.parseOptions(['--member', 'one', '--member', 'two'])
  expect(subscribe.opts().member).toEqual(['one', 'two'])

  const hostedUrl = process.env.BOTTEGA_HOSTED_URL
  delete process.env.BOTTEGA_HOSTED_URL
  try {
    const parent = await createTask({ body: SHAPED, project: 'workshop', title: 'Parent' })
    const child = await createTask({
      body: SHAPED,
      project: 'workshop',
      title: 'Child',
      parent: parent.key,
    })
    expect(await run(createHubProgram(), ['task', 'set', child.key, '--no-parent'])).toBe(0)
    expect((await showTask(child.key)).task.parent_key).toBeNull()
    const document = await createTaskDocument(
      { task: child.key, title: FILED_ISSUE_REPORT_TITLE, role: 'handoff' },
      {},
    )
    const unrole = [
      'task',
      'doc',
      'set',
      document.label,
      '--no-role',
      '--version',
      document.version,
    ]
    expect(await run(createHubProgram(), unrole)).toBe(0)
    expect((await getTaskDocument(document.label, {})).role).toBeNull()
  } finally {
    if (hostedUrl !== undefined) process.env.BOTTEGA_HOSTED_URL = hostedUrl
  }
})

test('note list text searches the notes while --new keeps the filing remedy', async () => {
  const hostedUrl = process.env.BOTTEGA_HOSTED_URL
  delete process.env.BOTTEGA_HOSTED_URL
  const stdout: string[] = []
  const log = spyOn(console, 'log').mockImplementation((message) => stdout.push(String(message)))
  try {
    await createNote({
      text: 'zzz needle-alpha record',
      cwd: '/fixtures/repos/workshop',
      forceNew: true,
    })
    await createNote({ text: 'zzz other record', cwd: '/fixtures/repos/workshop', forceNew: true })
    stdout.length = 0

    expect(await run(createHubProgram(), ['note', 'list', 'needle-alpha'])).toBe(0)
    expect(stdout.some((line) => line.includes('zzz needle-alpha record'))).toBeTrue()
    expect(stdout.some((line) => line.includes('zzz other record'))).toBeFalse()

    stdout.length = 0
    expect(await run(createHubProgram(), ['note', 'list', '--new', 'list'])).toBe(1)
  } finally {
    log.mockRestore()
    if (hostedUrl !== undefined) process.env.BOTTEGA_HOSTED_URL = hostedUrl
  }
})

test('local comment edit and delete do not require --expect', async () => {
  const hostedUrl = process.env.BOTTEGA_HOSTED_URL
  delete process.env.BOTTEGA_HOSTED_URL
  try {
    const task = await createTask({ body: SHAPED, project: 'workshop', title: 'Local comments' })
    const edited = await commentTask(task.key, {}, 'before edit', UNATTRIBUTED)
    const deleted = await commentTask(task.key, {}, 'before delete', UNATTRIBUTED)

    expect(
      await run(createHubProgram(), ['task', 'comment-edit', task.key, edited.id, 'after edit']),
    ).toBe(0)
    expect(await run(createHubProgram(), ['task', 'comment-delete', task.key, deleted.id])).toBe(0)

    const comments = (await showTask(task.key)).comments
    expect(comments.find(({ id }) => id === edited.id)?.body).toBe('after edit')
    expect(comments.some(({ id }) => id === deleted.id)).toBeFalse()
  } finally {
    if (hostedUrl !== undefined) process.env.BOTTEGA_HOSTED_URL = hostedUrl
  }
})

test('a malformed --expect refuses with the task show remedy', async () => {
  const hostedUrl = process.env.BOTTEGA_HOSTED_URL
  delete process.env.BOTTEGA_HOSTED_URL
  const stderr: string[] = []
  const error = spyOn(console, 'error').mockImplementation((message) =>
    stderr.push(String(message)),
  )
  try {
    const task = await createTask({ body: SHAPED, project: 'workshop', title: 'Revision edge' })
    expect(
      await run(createHubProgram(), [
        'task',
        'set',
        task.key,
        '--title',
        'Changed',
        '--expect',
        'abc',
      ]),
    ).toBe(1)
    expect(stderr).toContain(
      `--expect expects a revision number from \`${PLATFORM_SLUG} task show ${task.key}\``,
    )
  } finally {
    error.mockRestore()
    if (hostedUrl !== undefined) process.env.BOTTEGA_HOSTED_URL = hostedUrl
  }
})
