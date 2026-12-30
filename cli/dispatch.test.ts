import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../shared/brand.ts'
import { requestedSpace } from '../shared/command-space.ts'
import { TASK_CLOSED_WITH_RESIDUE_EXIT_CODE } from '../shared/task-close-exit.ts'
import { type BinaryEntries, dispatchBinary, routeHelp } from './dispatch.ts'
import { HAND_PARSED_OWNERS, ROUTES } from './routes.ts'

function entries(calls: string[]): BinaryEntries {
  const call = (owner: string) => async (argv: string[]) => {
    calls.push(`${owner} ${argv.join(' ')}`)
    return 0
  }
  return {
    orch: call('orchestrator:'),
    hub: call('hub:'),
    orchOutbox: async () => [],
    hubOutbox: async () => [],
    hubOutboxSummaryLines: async () => [],
    applyOverrideFlags: async (flags) => {
      calls.push(`applyOverrideFlags ${JSON.stringify(flags)}`)
    },
    runExec: call('runExec'),
    askProxy: call('askProxy'),
    retrievalSearch: async (argv) => {
      calls.push(`retrievalSearch ${argv.join(' ')}`)
    },
    checkAttribution: call('checkAttribution'),
    schemaCheck: call('schemaCheck'),
    rungRunner: call('rungRunner'),
    keylessCursorIdleAdmission: async () => ({ kind: 'allow' }),
  }
}

test('hidden rung runner routes without entering public command help', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(['__rung-runner', '--command', 'true'], entries(calls), () => ''),
  ).toBe(0)
  expect(calls).toEqual(['rungRunner --command true'])
})

test('task new refuses before reaching hub when the session has an idle keyless cursor', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.keylessCursorIdleAdmission = async () => ({
    kind: 'refuse',
    message: 'cursor 970 is idle',
  })
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary(['task', 'new', '--project', 'fixture'], dispatch, () => '')).toBe(
      1,
    )
  } finally {
    console.error = originalError
  }
  expect(errors).toEqual(['cursor 970 is idle'])
  expect(calls).toEqual([])
})

test('task new distinguishes an idle-cursor check failure from a refusal', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.keylessCursorIdleAdmission = async () => ({
    kind: 'failed',
    reason: 'record unavailable',
    remedy: `retry ${PLATFORM_SLUG} task new`,
  })
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary(['task', 'new', '--project', 'fixture'], dispatch, () => '')).toBe(
      1,
    )
  } finally {
    console.error = originalError
  }
  expect(errors).toEqual([
    `could not check idle cursors: record unavailable; retry ${PLATFORM_SLUG} task new`,
  ])
  expect(calls).toEqual([])
})

test('record outbox combines owner-qualified rows and routes qualified actions', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.orchOutbox = async () => [{ id: 7, kind: 'score' }]
  let hubRows: Record<string, unknown>[] = [{ id: 'change-1', table_name: 'task' }]
  dispatch.hubOutbox = async () => {
    const snapshot = hubRows
    hubRows = []
    return snapshot
  }
  dispatch.hubOutboxSummaryLines = async (rows) => [`hub summary rows=${rows.length}`]
  const lines: string[] = []
  const originalLog = console.log
  console.log = (value) => lines.push(String(value))
  try {
    expect(await dispatchBinary(['record', 'outbox', '--json'], dispatch, () => '')).toBe(0)
    expect(JSON.parse(lines[0]!)).toEqual({
      entries: [
        { id: 'orch:7', kind: 'score', owner: 'orch' },
        { id: 'hub:change-1', table_name: 'task', owner: 'hub' },
      ],
      next: null,
    })
    lines.length = 0
    hubRows = [{ id: 'change-1', table_name: 'task' }]
    expect(await dispatchBinary(['record', 'outbox'], dispatch, () => '')).toBe(0)
    expect(lines[0]).toBe('hub summary rows=1')
  } finally {
    console.log = originalLog
  }
  expect(
    await dispatchBinary(['record', 'outbox', 'retry', 'hub:change-1'], dispatch, () => ''),
  ).toBe(0)
  expect(calls).toEqual(['hub: outbox retry change-1'])
})

test('record outbox caps by default, refuses an excessive limit, and pages across owners', async () => {
  const dispatch = entries([])
  const orch = Array.from({ length: 55 }, (_, index) => ({ id: index + 1, kind: 'run' }))
  const hub = ['a', 'b'].map((id) => ({ id, table_name: 'hub_task' }))
  dispatch.orchOutbox = async ({ limit, after }) =>
    orch.filter((row) => row.id > after).slice(0, limit)
  dispatch.hubOutbox = async ({ limit, after }) =>
    hub.filter((row) => after === null || String(row.id) > after).slice(0, limit)
  const lines: string[] = []
  const errors: string[] = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (value) => lines.push(String(value))
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary(['record', 'outbox', '--json'], dispatch, () => '')).toBe(0)
    const first = JSON.parse(lines.pop()!) as {
      entries: Array<{ id: string }>
      next: string
    }
    expect(first.entries).toHaveLength(50)
    expect(first.next).toBe(`${PLATFORM_SLUG} record outbox --after orch:50`)

    expect(
      await dispatchBinary(
        ['record', 'outbox', '--json', '--after', 'orch:50'],
        dispatch,
        () => '',
      ),
    ).toBe(0)
    const second = JSON.parse(lines.pop()!) as {
      entries: Array<{ id: string }>
      next: string | null
    }
    expect(second.entries.map((row) => row.id)).toEqual([
      'orch:51',
      'orch:52',
      'orch:53',
      'orch:54',
      'orch:55',
      'hub:a',
      'hub:b',
    ])
    expect(second.next).toBeNull()

    expect(await dispatchBinary(['record', 'outbox', '--limit', '501'], dispatch, () => '')).toBe(2)
    expect(errors.at(-1)).toContain(`${PLATFORM_SLUG} record outbox --limit 500`)
  } finally {
    console.log = originalLog
    console.error = originalError
  }
})

test('record outbox appends a qualified discard command to an owner remedy', async () => {
  const dispatch = entries([])
  dispatch.hubOutbox = async () => [
    {
      id: 'leftover',
      table_name: 'hub_task',
      remedy: `${PLATFORM_SLUG} task show DEV-1; redo the edit`,
    },
  ]
  const lines: string[] = []
  const originalLog = console.log
  console.log = (value) => lines.push(String(value))
  try {
    expect(await dispatchBinary(['record', 'outbox'], dispatch, () => '')).toBe(0)
  } finally {
    console.log = originalLog
  }
  expect(lines).toContain(
    `remedy: ${PLATFORM_SLUG} task show DEV-1; redo the edit, then ${PLATFORM_SLUG} record outbox discard hub:leftover`,
  )
})

test('record outbox trace reaches the hub owner with its public route', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.hub = async (argv, invocation) => {
    calls.push(
      `${argv.join(' ')} | ${invocation?.ownerPath.join(' ')} -> ${invocation?.publicPath.join(' ')}`,
    )
    return 0
  }
  expect(
    await dispatchBinary(['record', 'outbox', 'trace', '--row', 'entry-1'], dispatch, () => ''),
  ).toBe(0)
  expect(calls).toEqual(['outbox trace --row entry-1 | outbox trace -> record outbox trace'])
})

test('record outbox refuses bare ids and hands every verb to the owning command', async () => {
  const errors: string[] = []
  const calls: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(
      await dispatchBinary(['record', 'outbox', 'retry', '17'], entries(calls), () => ''),
    ).toBe(2)
    await dispatchBinary(['record', 'outbox', 'discard', 'orch:17'], entries(calls), () => '')
    for (const malformed of ['orch:1e2', 'orch:0x10'])
      expect(
        await dispatchBinary(['record', 'outbox', 'retry', malformed], entries(calls), () => ''),
      ).toBe(2)
  } finally {
    console.error = originalError
  }
  expect(errors[0]).toContain(`${PLATFORM_SLUG} record outbox`)
  expect(errors[1]).toContain('decimal row numbers')
  expect(calls).toEqual(['orchestrator: record outbox discard 17'])
})

test('record outbox retry --matching reaches the orchestrator without a row id', async () => {
  const calls: string[] = []
  for (const form of [['--matching', 'parent run'], ['--matching=parent run']])
    expect(
      await dispatchBinary(['record', 'outbox', 'retry', ...form], entries(calls), () => ''),
    ).toBe(0)
  expect(calls).toEqual([
    'orchestrator: record outbox retry --matching parent run',
    'orchestrator: record outbox retry --matching=parent run',
  ])
})

test('record outbox restore-questions reaches the orchestrator without a row id', async () => {
  const calls: string[] = []
  for (const form of [[], ['--dry-run']])
    expect(
      await dispatchBinary(
        ['record', 'outbox', 'restore-questions', ...form],
        entries(calls),
        () => '',
      ),
    ).toBe(0)
  expect(calls).toEqual([
    'orchestrator: record outbox restore-questions',
    'orchestrator: record outbox restore-questions --dry-run',
  ])
})

test.each([
  { label: '-h', rest: ['-h'] },
  { label: 'help', rest: ['help'] },
  { label: 'help retry', rest: ['help', 'retry'] },
])('record outbox $label prints front-door and both owner help', async ({ rest }) => {
  const calls: string[] = []
  const output: string[] = []
  const originalLog = console.log
  console.log = (value) => output.push(String(value))
  try {
    expect(await dispatchBinary(['record', 'outbox', ...rest], entries(calls), () => '')).toBe(0)
  } finally {
    console.log = originalLog
  }
  expect(output.join('\n')).toContain('inspect and retry pending record writes')
  expect(output.join('\n')).toContain('--json')
  expect(output).toContain('\nOwner commands:')
  expect(calls).toEqual(['orchestrator: record outbox --help', 'hub: outbox --help'])
})

test('record outbox qualified help reaches the row owner', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(['record', 'outbox', 'show', 'hub:x', '--help'], entries(calls), () => ''),
  ).toBe(0)
  expect(calls).toEqual(['hub: outbox show x --help'])
})

test('top-level -h prints help', async () => {
  const output: string[] = []
  const originalLog = console.log
  console.log = (value) => output.push(String(value))
  try {
    expect(await dispatchBinary(['-h'], entries([]), () => '')).toBe(0)
  } finally {
    console.log = originalLog
  }
  expect(output.join('\n')).toContain(`usage: ${PLATFORM_SLUG} <group> [command] [arguments]`)
})

test('machine -h prints group help', async () => {
  const calls: string[] = []
  const output: string[] = []
  const originalLog = console.log
  console.log = (value) => output.push(String(value))
  try {
    expect(await dispatchBinary(['machine', '-h'], entries(calls), () => '')).toBe(0)
  } finally {
    console.log = originalLog
  }
  expect(output.join('\n')).toContain(`usage: ${PLATFORM_SLUG} machine <command> [arguments]`)
  expect(output.join('\n')).not.toContain('journal')
  expect(calls).toEqual([])
})

test('machine storage composes both owners into one JSON report', async () => {
  const dispatch = entries([])
  dispatch.orchStorage = async () => ({
    declarations: [
      {
        store: 'orchestrator',
        table: 'run',
        class: 'cache',
        keep: 'window',
        remover: null,
        slice: 'working-set',
      },
    ],
    measurements: [{ store: 'orchestrator', table: 'run', bytes: 4, rows: 1 }],
    missing: [{ store: 'hosted', reason: 'record unavailable' }],
  })
  dispatch.hubStorage = async () => ({
    declarations: [
      {
        store: 'hub',
        table: 'task',
        class: 'cache',
        keep: 'window',
        remover: null,
        slice: 'working-set',
      },
    ],
    measurements: [{ store: 'hub', table: 'task', bytes: 8, rows: 2 }],
  })
  const output: string[] = []
  const original = console.log
  console.log = (value?: unknown) => output.push(String(value))
  try {
    expect(await dispatchBinary(['machine', 'storage', '--json'], dispatch, () => '')).toBe(0)
  } finally {
    console.log = original
  }
  const report = JSON.parse(output[0]!)
  expect(report.tables).toHaveLength(2)
  expect(report.missing).toEqual([{ store: 'hosted', reason: 'record unavailable' }])
})

test('machine storage preserves table measurements when the resource walk fails', async () => {
  const dispatch = entries([])
  dispatch.orchStorage = async () => ({
    declarations: [
      {
        store: 'orchestrator',
        table: 'run',
        class: 'cache',
        keep: 'window',
        remover: null,
        slice: 'working-set',
      },
    ],
    measurements: [{ store: 'orchestrator', table: 'run', bytes: 4, rows: 1 }],
    missing: [],
    resourceError: 'worktree unavailable',
  })
  dispatch.hubStorage = async () => ({ declarations: [], measurements: [] })
  const output: string[] = []
  const original = console.log
  console.log = (value?: unknown) => output.push(String(value))
  try {
    expect(await dispatchBinary(['machine', 'storage', '--json'], dispatch, () => '')).toBe(0)
  } finally {
    console.log = original
  }
  const report = JSON.parse(output[0]!)
  expect(report.tables.map((table: { table: string }) => table.table)).toEqual(['run'])
  expect(report.missing).toEqual([])
  expect(report.resourceError).toBe('worktree unavailable')
})

test('machine storage preserves one owner when the other fails', async () => {
  const dispatch = entries([])
  dispatch.orchStorage = async () => {
    throw new Error('orchestrator locked')
  }
  dispatch.hubStorage = async () => ({
    declarations: [
      {
        store: 'hub',
        table: 'task',
        class: 'cache',
        keep: 'window',
        remover: null,
        slice: 'working-set',
      },
    ],
    measurements: [{ store: 'hub', table: 'task', bytes: 8, rows: 2 }],
  })
  const output: string[] = []
  const original = console.log
  console.log = (value?: unknown) => output.push(String(value))
  try {
    expect(await dispatchBinary(['machine', 'storage', '--json'], dispatch, () => '')).toBe(0)
  } finally {
    console.log = original
  }
  const report = JSON.parse(output[0]!)
  expect(report.tables.map((table: { table: string }) => table.table)).toEqual(['task'])
  expect(report.missing).toEqual([{ store: 'orchestrator', reason: 'orchestrator locked' }])
})

test('machine storage exits non-zero when neither owner can measure', async () => {
  const dispatch = entries([])
  dispatch.orchStorage = async () => {
    throw new Error('orchestrator locked')
  }
  dispatch.hubStorage = async () => {
    throw new Error('hub locked')
  }
  const original = console.log
  console.log = () => {}
  try {
    expect(await dispatchBinary(['machine', 'storage', '--json'], dispatch, () => '')).toBe(1)
  } finally {
    console.log = original
  }
})

test('routes public and composite commands with unchanged remaining arguments', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  expect(await dispatchBinary(['run', 'result', '42', '--json'], dispatch, () => '')).toBe(0)
  expect(await dispatchBinary(['record', 'lease', '--json'], dispatch, () => '')).toBe(0)
  expect(await dispatchBinary(['machine', 'doctor'], dispatch, () => '')).toBe(0)
  expect(calls).toEqual([
    'orchestrator: result 42 --json',
    'hub: lease --json',
    'orchestrator: doctor',
    'hub: doctor',
  ])
})

test('unknown groups fail without entering a concern', async () => {
  const calls: string[] = []
  expect(await dispatchBinary(['unknown'], entries(calls), () => '')).toBe(2)
  expect(calls).toEqual([])
})

test.each(['orch', 'hub'] as const)('does not route a %s leading token', async (legacy) => {
  const calls: string[] = []
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary([legacy, 'jobs'], entries(calls), () => '')).toBe(2)
  } finally {
    console.error = originalError
  }
  expect(calls).toEqual([])
  expect(errors.some((line) => line.includes('unknown command'))).toBe(true)
})

test.each([
  [7, 0, 7],
  [0, 9, 9],
] as const)(
  'machine doctor reports either owner failure and runs both',
  async (orch, hub, result) => {
    const calls: string[] = []
    const dispatch = entries(calls)
    dispatch.orch = async (argv) => {
      calls.push(`orchestrator: ${argv.join(' ')}`)
      return orch
    }
    dispatch.hub = async (argv) => {
      calls.push(`hub: ${argv.join(' ')}`)
      return hub
    }
    expect(await dispatchBinary(['machine', 'doctor'], dispatch, () => '')).toBe(result)
    expect(calls).toEqual(['orchestrator: doctor', 'hub: doctor'])
  },
)

test('composite options reach only the owner that declares them', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['record', 'sync', '--backfill', '--since', '2026-01-01T00:00:00Z'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls).toEqual([
    'orchestrator: sync --backfill',
    'hub: collect --since 2026-01-01T00:00:00Z',
  ])
})

test('project purge forwards its confirmation to every destructive owner part', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['project', 'purge', 'fixture', '--confirm', 'fixture'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls).toEqual([
    'orchestrator: project purge fixture --confirm fixture',
    'hub: project-purge fixture --confirm fixture',
    'orchestrator: project-purge-remove fixture --confirm fixture',
  ])
})

test('task close runs the hub verb alone and passes its exit code through', async () => {
  const calls: string[] = []
  const residue = entries(calls)
  residue.hub = async (argv) => {
    calls.push(`hub: ${argv.join(' ')}`)
    return TASK_CLOSED_WITH_RESIDUE_EXIT_CODE
  }
  expect(
    await dispatchBinary(['task', 'close', 'DEV-2270', '--keep-branches'], residue, () => ''),
  ).toBe(TASK_CLOSED_WITH_RESIDUE_EXIT_CODE)
  expect(calls).toEqual(['hub: task close DEV-2270 --keep-branches'])
})

test('composites fail fast except for doctor and never start collect watch', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.orch = async (argv) => {
    calls.push(`orchestrator: ${argv.join(' ')}`)
    return 7
  }
  expect(await dispatchBinary(['record', 'sync'], dispatch, () => '')).toBe(7)
  expect(calls).toEqual(['orchestrator: sync'])
  expect(await dispatchBinary(['record', 'sync', '--watch'], entries([]), () => '')).toBe(2)
})

test.each(ROUTES.filter((route) => !route.hidden && HAND_PARSED_OWNERS.has(route.owner)))(
  '$command prints help for its hand-parsed route',
  async (route) => {
    const calls: string[] = []
    const output: string[] = []
    const originalLog = console.log
    const originalError = console.error
    console.log = (value) => output.push(String(value))
    console.error = (value) => output.push(String(value))
    try {
      expect(await dispatchBinary([...route.command, '--help'], entries(calls), () => '')).toBe(0)
    } finally {
      console.log = originalLog
      console.error = originalError
    }
    expect(
      output.some((line) =>
        /unknown composite option|must include their owner|working form:/i.test(line),
      ),
    ).toBe(false)
    if (route.owner === 'outbox') {
      expect(calls.some((call) => call.split(' ').includes('--help'))).toBe(true)
    }
  },
)

test.each([
  {
    command: ['project', 'purge'],
    help: `usage: ${PLATFORM_SLUG} project purge <name> --confirm <name>

purge a project from the hosted record and this machine stores

Parts:
  hosted and orchestrator purge: --confirm <value>
  hub purge: --confirm <value>
  register removal: --confirm <value>`,
  },
  {
    command: ['machine', 'migrate'],
    help: `usage: ${PLATFORM_SLUG} machine migrate [options]

migrate the orchestrator and hub stores

Parts:
  orchestrator migrate: --backfill-spec-sha, --dry-run, --journal <value>, --json
  hub migration`,
  },
  {
    command: ['machine', 'doctor'],
    help: `usage: ${PLATFORM_SLUG} machine doctor [options]

inspect orchestrator and hub health

Parts:
  orchestrator doctor: --wake
  hub health`,
  },
  {
    command: ['machine', 'legacy-calls'],
    help: `usage: ${PLATFORM_SLUG} machine legacy-calls [options]

report legacy orchestrator and hub invocations

Options:
  --since <timestamp>  include calls at or after this ISO timestamp
  --json               print the report as JSON`,
  },
])('builds declared help for $command', ({ command, help }) => {
  const route = ROUTES.find(
    (candidate) =>
      candidate.command.length === command.length &&
      candidate.command.every((word, index) => word === command[index]),
  )
  expect(route).toBeDefined()
  expect(routeHelp(route!)).toBe(help)
})

const OVERRIDDEN = '{"override":"pull-request.triage-incomplete","reason":"probe"}'

test('leading override flags in both forms reach the entry once and not the orchestrator verb', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['--override', 'pull-request.triage-incomplete', '--reason=probe', 'pr', '--help'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls[0]).toBe(`applyOverrideFlags ${OVERRIDDEN}`)
  expect(calls.filter((call) => call.startsWith('applyOverrideFlags'))).toHaveLength(1)
  expect(calls.join('\n')).not.toContain('--override')
  expect(calls.join('\n')).not.toContain('--reason')
})

test('leading override flags reach the entry once and not the hub verb', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['--override=pull-request.triage-incomplete', '--reason', 'probe', 'task', 'show', 'K-1'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls).toEqual([`applyOverrideFlags ${OVERRIDDEN}`, 'hub: task show K-1'])
})

test('no leading flag means the entry is never called', async () => {
  const calls: string[] = []
  await dispatchBinary(['task', 'show', 'K-1'], entries(calls), () => '')
  expect(calls.some((call) => call.startsWith('applyOverrideFlags'))).toBe(false)
})

test('a leading flag with no value exits 2 and names the form', async () => {
  const calls: string[] = []
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary(['--override'], entries(calls), () => '')).toBe(2)
  } finally {
    console.error = originalError
  }
  expect(errors.join('\n')).toContain('--override <code> --reason <why> [--ruling <question id>]')
  expect(calls).toEqual([])
})

test('a throw from the override entry exits 1 with its message and reaches no owner', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.applyOverrideFlags = async () => {
    throw new Error('refusing --override nope: unknown code')
  }
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(
      await dispatchBinary(
        ['--override', 'nope', '--reason', 'x', 'task', 'show', 'K'],
        dispatch,
        () => '',
      ),
    ).toBe(1)
  } finally {
    console.error = originalError
  }
  expect(errors).toEqual(['refusing --override nope: unknown code'])
  expect(calls).toEqual([])
})

test('leading override flags with no command refuse and install nothing', async () => {
  const errors: string[] = []
  const calls: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(
      await dispatchBinary(
        ['--override', 'pull-request.triage-incomplete', '--reason', 'why'],
        entries(calls),
        () => '',
      ),
    ).toBe(2)
  } finally {
    console.error = originalError
  }
  expect(errors[0]).toContain('cli.override-flags-without-command')
  expect(errors[0]).toContain(`${PLATFORM_SLUG} --override <code> --reason <why>`)
  expect(calls).toEqual([])
})

test('config dispatch preserves child arguments without a space selection', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['config', 'run', '--path', 'fixture/token', '--', 'program', '--space', 'child'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls).toEqual(['orchestrator: config run --path fixture/token -- program --space child'])
})

test.each([
  { args: ['--space', 'fixture', 'machine', 'approve', 'code'] },
  { args: ['machine', 'approve', 'code', '--space', 'fixture'] },
  { args: ['--space=fixture', 'machine', 'approve', 'code'] },
  { args: ['machine', 'config', 'machine', 'approve', '--space=fixture', 'code'] },
])('entry selects a space across command spellings and positions %j', async ({ args }) => {
  const selected: (string | undefined)[] = []
  const dispatch = entries([])
  dispatch.orch = async (argv) => {
    expect(argv).toEqual(['machine-config', 'machine', 'approve', 'code'])
    selected.push(requestedSpace())
    return 0
  }
  expect(await dispatchBinary([...args], dispatch, () => '')).toBe(0)
  expect(selected).toEqual(['fixture'])
  expect(requestedSpace()).toBeUndefined()
})

test('the entry forwards retired credential commands with the typed space stripped', async () => {
  const dispatch = entries([])
  const received: string[] = []
  dispatch.orch = async (argv) => {
    received.push(...argv)
    expect(argv).toEqual(['credential', 'list'])
    expect(requestedSpace()).toBe('non-active')
    return 1
  }
  expect(
    await dispatchBinary(['credential', 'list', '--space=non-active'], dispatch, () => ''),
  ).toBe(1)
  expect(received).toEqual(['credential', 'list'])
})

test('task document alias receives the entry space and strips the option', async () => {
  const dispatch = entries([])
  dispatch.hub = async (argv) => {
    expect(argv).toEqual(['task', 'document', 'show', 'DEV-1/1'])
    expect(requestedSpace()).toBe('fixture')
    return 0
  }
  expect(
    await dispatchBinary(
      ['task', 'document', 'show', 'DEV-1/1', '--space=fixture'],
      dispatch,
      () => '',
    ),
  ).toBe(0)
})

test('worker entry receives the stripped arguments and typed space', async () => {
  const calls: string[] = []
  const dispatch = entries(calls)
  dispatch.workerRecordRead = async (argv, requested) => {
    expect(argv).toEqual(['workflow', 'text', 'show', 'attached-text:id', '--json'])
    expect(requested).toBe('fixture')
    return 1
  }
  expect(
    await dispatchBinary(
      ['--space', 'fixture', 'workflow', 'text', 'show', 'attached-text:id', '--json'],
      dispatch,
      () => '',
    ),
  ).toBe(1)
  expect(calls).toEqual([])
})

test.each([
  { argv: ['--space', 'fixture', 'doc', 'list'] },
  { argv: ['doc', 'list', '--space', 'fixture'] },
  { argv: ['doc', 'list', '--space', 'fixture', '--help'] },
])('entry installs the space for doc list $argv', async ({ argv }) => {
  const words: string[] = [...argv]
  const dispatch = entries([])
  dispatch.orch = async (args) => {
    expect(args).toEqual(['doc', 'list', ...(words.includes('--help') ? ['--help'] : [])])
    expect(requestedSpace()).toBe('fixture')
    return 0
  }
  expect(await dispatchBinary(words, dispatch, () => '')).toBe(0)
})

test.each([
  [['config', 'get', 'name', '--space'], 'requires a value'],
  [['config', 'get', 'name', '--space', '--json'], 'requires a value'],
  [['--space=a', 'config', 'get', 'name', '--space=b'], 'repeated'],
  [['machine', 'config', 'machine', 'show', '--space=a'], 'uses no space'],
  [['workflow', 'cursor', 'identity-map', '--space=a'], 'uses no space'],
  [['task', 'push', '--space=a'], 'uses no space'],
  [['tree', 'refresh', '--space=a'], 'tree refresh uses no space'],
  [['run', 'identity-map', '--space=a'], 'run identity-map uses no space'],
  [['run', 'link-tasks', '--space=a'], 'run link-tasks uses no space'],
  [['run', 'spawns', '--space=a'], 'run spawns uses no space'],
  [['run', 'state', '--space=a'], 'run state uses no space'],
  [['score', 'recalibrate', '--space=a'], 'score recalibrate uses no space'],
])('entry refuses malformed or inapplicable space selections %j', async (argv, message) => {
  const calls: string[] = []
  const errors: string[] = []
  const originalError = console.error
  console.error = (value) => errors.push(String(value))
  try {
    expect(await dispatchBinary(argv, entries(calls), () => '')).toBe(2)
    expect(errors.join('\n')).toContain(message)
    expect(calls).toEqual([])
  } finally {
    console.error = originalError
  }
})

test('a public migration dry run never invokes hub migration', async () => {
  const calls: string[] = []
  expect(
    await dispatchBinary(
      ['machine', 'migrate', '--dry-run', '--json', '--journal', 'candidate.json'],
      entries(calls),
      () => '',
    ),
  ).toBe(0)
  expect(calls).toEqual(['orchestrator: migrate --dry-run --json --journal candidate.json'])
})
