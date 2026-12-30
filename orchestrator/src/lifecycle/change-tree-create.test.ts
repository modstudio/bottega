import { describe, expect, spyOn, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { git, worktreeListPorcelainZ } from '../git/git-environment.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import { addChangeWorktreeUnlocked } from '../worktree/worktree-create.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import {
  type ChangeTreeCreatePorts,
  createChangeTree,
  isGitLockFailure,
} from './change-tree-create.ts'
import {
  archiveLeftover,
  clearChangeTreeRegistration,
  reattachChangeTree,
} from './change-tree-ports.ts'
import { treeIdentity } from './tree-identity.ts'

const change: LifecycleChangeRecord & { taskKey: string } = {
  id: '01990000-0000-7000-8000-000000002908',
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-2908',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: null,
  outcome: null,
  ownerSession: 'session',
  ownerMachine: 'machine',
  leaseUntil: '2026-12-16T02:00:00.000Z',
  epoch: 2,
  createdAt: '2026-12-16T01:00:00.000Z',
  updatedAt: '2026-12-16T01:00:00.000Z',
}
const identity = treeIdentity(change, { path: '/repo', branchTemplate: '{key}-orch-{id}' })
const resource: LifecycleResourceRecord = {
  id: crypto.randomUUID(),
  changeId: change.id,
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: identity.path,
  branch: identity.branch,
  desired: 'present',
  observed: 'unknown',
  observedAt: null,
  epoch: change.epoch,
  undo: null,
  createdAt: change.createdAt,
  updatedAt: change.updatedAt,
}

function fixture(initial: 'absent' | 'present' = 'absent') {
  const events: string[] = []
  let observed = initial === 'present'
  let lockHeld = false
  const ports: ChangeTreeCreatePorts = {
    startProvisioningMeasurement: () => () => {},
    readAttempts: async () =>
      initial === 'present' ? [{ ...attempt('running'), idempotencyKey: 'dead-run' }] : [],
    writeAttempt: async (input) => void events.push(`attempt:${input.attempt}:${input.status}`),
    recordIntent: async () => {
      events.push('intent')
      return resource
    },
    recordObservation: async () => {
      events.push('observe')
      return { ...resource, observed: 'present' }
    },
    resolveBase: async () => {
      events.push('base')
      return { base: 'origin/main' }
    },
    inspect: async () =>
      observed ? { branch: identity.branch, locked: true, lockReason: identity.lockReason } : null,
    withCreateLock: (run) => {
      lockHeld = true
      events.push('lock:start')
      try {
        return run()
      } finally {
        events.push('lock:end')
        lockHeld = false
        events.push('contention')
      }
    },
    add: () => {
      events.push('git')
      observed = true
    },
    observeBranch: () => ({ tip: null, checkedOut: false }),
    deleteBranch: () => {},
    attach: () => {},
    pathExists: () => observed,
    clearMissingRegistration: () => {},
    archiveLeftover: () => {},
    reattach: () => {},
    readChildren: async () => [],
    releaseHolders: async () => [],
    acceptsTreeRemove: () => false,
    terminalOwner: () => null,
    attemptAlive: () => false,
    undo: async () => {},
    removeCreated: () => {},
    relock: () => events.push('relock'),
    provision: async () => void events.push(`provision:${lockHeld}`),
    sleep: async () => {},
  }
  return { events, ports }
}

describe('createChangeTree', () => {
  test.each(['absent', 'present'] as const)(
    'only finishes a successful measurement when the tree was initially %s',
    async (initial) => {
      const { events, ports } = fixture(initial)
      const outcomes: string[] = []
      ports.startProvisioningMeasurement = () => {
        events.push('measurement:start')
        return (outcome) => {
          outcomes.push(outcome)
          events.push('measurement:finish')
        }
      }
      ports.readAttempts = async () => {
        events.push('attempts:read')
        return initial === 'present' ? [attempt('done')] : []
      }

      await createChangeTree({
        change,
        identity,
        session: 'session',
        machine: 'machine',
        existingBranch: initial === 'present',
        ports,
      })

      expect(events.slice(0, 2)).toEqual(['measurement:start', 'attempts:read'])
      expect(outcomes).toEqual(initial === 'absent' ? ['ok'] : [])
      if (initial === 'absent')
        expect(events.slice(-2)).toEqual(['attempt:1:done', 'measurement:finish'])
    },
  )

  test.each(['readAttempts', 'provision'] as const)(
    'records a failed measurement once when %s rejects',
    async (stage) => {
      const { ports } = fixture()
      const outcomes: string[] = []
      const failure = new Error('change tree failed')
      ports.startProvisioningMeasurement = () => (outcome) => void outcomes.push(outcome)
      ports[stage] = async () => {
        throw failure
      }

      await expect(
        createChangeTree({
          change,
          identity,
          session: 'session',
          machine: 'machine',
          existingBranch: false,
          ports,
        }),
      ).rejects.toBe(failure)
      expect(outcomes).toEqual(['failed'])
    },
  )

  test('a throwing recorder preserves the provisioning error and failed attempt', async () => {
    const { ports, events } = fixture()
    const failure = new Error('provision failed')
    const recordingFailure = new Error('recording failed')
    const report = spyOn(console, 'error').mockImplementation(() => {})
    ports.provision = async () => {
      throw failure
    }
    ports.startProvisioningMeasurement = () => () => {
      throw recordingFailure
    }
    try {
      await expect(
        createChangeTree({
          change,
          identity,
          session: 'session',
          machine: 'machine',
          existingBranch: false,
          ports,
        }),
      ).rejects.toBe(failure)
      expect(failure).toMatchObject({ treeCreated: true })
      expect(events.at(-1)).toBe('attempt:1:failed')
      expect(report.mock.calls[0]?.[1]).toBe(recordingFailure)
    } finally {
      report.mockRestore()
    }
  })

  test('recognizes git lock paths in real error messages only', () => {
    expect(
      isGitLockFailure(
        "fatal: cannot lock ref 'refs/heads/probe': Unable to create '/x/.git/refs/heads/probe.lock': File exists.",
      ),
    ).toBe(true)
    expect(isGitLockFailure("fatal: Unable to create '/x/.git/index.lock': File exists.")).toBe(
      true,
    )
    expect(isGitLockFailure("fatal: invalid reference: 'missing'")).toBe(false)
  })

  test('records intent before git and holds the create lock only for git', async () => {
    const { events, ports } = fixture()
    await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    })
    expect(events).toEqual([
      'attempt:1:running',
      'intent',
      'base',
      'lock:start',
      'git',
      'lock:end',
      'contention',
      'provision:false',
      'observe',
      'attempt:1:done',
    ])
  })

  test('re-creation immediately reasserts present intent on a released tree', async () => {
    const { events, ports } = fixture()
    ports.recordIntent = async () => {
      events.push('intent:released')
      return { ...resource, desired: 'released', observed: 'absent' }
    }
    ports.recordObservation = async (input) => {
      events.push(`observe:${input.desired}:${input.observed}`)
      return { ...resource, desired: input.desired ?? 'released', observed: input.observed }
    }
    await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: true,
      ports,
    })
    expect(events.slice(0, 3)).toEqual([
      'attempt:1:running',
      'intent:released',
      'observe:present:absent',
    ])
  })

  test('adopts a matching killed-writer tree without running git', async () => {
    const { events, ports } = fixture('present')
    const result = await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: true,
      ports,
    })
    expect(events).not.toContain('git')
    expect(events).toContain('provision:false')
    expect(result).toEqual({ ...resource, observed: 'present', treeCreated: false })
  })

  test('re-locks an older-epoch tree and provisions it without adding it again', async () => {
    const { events, ports } = fixture('present')
    let reason = identity.lockReason.replace(/e\d+$/, 'e1')
    ports.inspect = async () => ({ branch: identity.branch, locked: true, lockReason: reason })
    ports.relock = () => {
      events.push('relock')
      reason = identity.lockReason
    }
    await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: true,
      ports,
    })
    expect(events).toContain('relock')
    expect(events).not.toContain('git')
  })

  test('uses the next provision attempt and leaves a failed prior attempt untouched', async () => {
    const { events, ports } = fixture()
    ports.readAttempts = async () => [
      {
        id: crypto.randomUUID(),
        changeId: change.id,
        stage: 'provision',
        attempt: 1,
        status: 'failed',
        epoch: 1,
        outputs: null,
        error: 'killed',
        remedy: null,
        idempotencyKey: null,
        waitName: null,
        waitPayload: null,
        startedAt: change.createdAt,
        endedAt: change.updatedAt,
        createdAt: change.createdAt,
        updatedAt: change.updatedAt,
      },
    ]
    await createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    })
    expect(events.filter((event) => event.startsWith('attempt:'))).toEqual([
      'attempt:2:running',
      'attempt:2:done',
    ])
  })

  test.each([
    ['created', 'absent', true],
    ['adopted', 'present', false],
  ] as const)(
    'tags a failed %s tree with its treeCreated fact',
    async (_label, initial, expected) => {
      const { ports } = fixture(initial)
      ports.provision = async () => {
        throw new Error('provision failed')
      }
      try {
        await createChangeTree({
          change,
          identity,
          session: 'session',
          machine: 'machine',
          existingBranch: initial === 'present',
          ports,
        })
        throw new Error('expected createChangeTree to fail')
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error & { treeCreated?: boolean }).treeCreated).toBe(expected)
      }
    },
  )
})

test('a config lock failure after branch creation can retry the add', async () => {
  const { ports: basePorts } = fixture()
  const add = basePorts.add
  let tip: string | null = null
  let fail = true
  const ports = {
    ...basePorts,
    observeBranch: () => ({ tip, checkedOut: false }),
    deleteBranch: (_branch: string, expected: string) => {
      if (tip !== expected) throw new Error('ref moved')
      tip = null
    },
    add: (input: Parameters<typeof add>[0]) => {
      if (tip) throw new Error('a branch named X already exists')
      tip = input.base
      if (fail) {
        fail = false
        throw new Error('could not lock config file .git/config: File exists')
      }
      add(input)
    },
  }
  await expect(
    createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    }),
  ).resolves.toMatchObject({ observed: 'present', treeCreated: true })
})

function attempt(status: LifecycleAttemptRecord['status']): LifecycleAttemptRecord {
  return {
    id: crypto.randomUUID(),
    changeId: change.id,
    stage: 'provision',
    step: null,
    attempt: 1,
    status,
    epoch: change.epoch,
    outputs: {},
    error: null,
    remedy: null,
    idempotencyKey: null,
    waitName: null,
    waitPayload: null,
    startedAt: null,
    endedAt: null,
    createdAt: change.createdAt,
    updatedAt: change.updatedAt,
  }
}

test('adopting a completed tree attributes it without provisioning', async () => {
  const { events, ports: basePorts } = fixture('present')
  const ports = {
    ...basePorts,
    readAttempts: async () => [attempt('done')],
    attach: () => {
      events.push('attach')
    },
    provision: async () => {
      throw new Error('already has databases')
    },
  }
  await expect(
    createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: true,
      ports,
    }),
  ).resolves.toMatchObject({ observed: 'present', treeCreated: false })
  expect(events).toContain('attach')
})

test('failed provisioning undoes children before removing a tree minted by this attempt', async () => {
  const { events, ports: basePorts } = fixture()
  const ports = {
    ...basePorts,
    provision: async () => {
      throw new Error('database setup failed')
    },
    undo: async () => {
      events.push('undo database')
    },
    removeCreated: () => {
      events.push('remove tree and base branch')
    },
  }
  await expect(
    createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    }),
  ).rejects.toThrow('database setup failed')
  expect(events.filter((event) => event.startsWith('undo') || event.startsWith('remove'))).toEqual([
    'undo database',
    'remove tree and base branch',
  ])
})

test('a failed add keeps a branch that moved away from the selected base', async () => {
  const { ports: basePorts } = fixture()
  const branch: { tip: string | null } = { tip: null }
  const ports = {
    ...basePorts,
    observeBranch: () => ({ tip: branch.tip, checkedOut: false }),
    deleteBranch: () => {
      branch.tip = null
    },
    add: () => {
      branch.tip = 'unique-commit'
      throw new Error('could not lock config file .git/config: File exists')
    },
  }
  await expect(
    createChangeTree({
      change,
      identity,
      session: 'session',
      machine: 'machine',
      existingBranch: false,
      ports,
    }),
  ).rejects.toThrow(`kept branch ${identity.branch} at unique-commit`)
  expect(branch.tip).toBe('unique-commit')
})

test.each(['none', 'present', 'absent', 'unknown'] as const)(
  'an adopted tree with a requested release and %s children',
  async (children) => {
    const { events, ports } = fixture('present')
    ports.readAttempts = async () => [attempt('done')]
    ports.recordIntent = async () => ({ ...resource, desired: 'released', observed: 'present' })
    ports.recordObservation = async (input) => {
      events.push(`observe:${input.desired ?? 'unchanged'}`)
      return { ...resource, desired: input.desired ?? 'present', observed: 'present' }
    }
    ports.attach = () => {
      events.push('attach')
    }
    ports.readChildren = async () =>
      children === 'none' ? [] : [{ ...resource, observed: children }]
    const result = createChangeTree({
      change,
      identity,
      ports,
      existingBranch: true,
      session: 'session',
      machine: 'machine',
    })
    if (children === 'absent' || children === 'unknown') {
      await expect(result).rejects.toThrow(`${PLATFORM_SLUG} change reconcile ${change.id}`)
      expect(events).toEqual(['attempt:2:running', 'attempt:2:failed'])
    } else {
      await expect(result).resolves.toMatchObject({ desired: 'present', treeCreated: false })
      expect(events).toEqual([
        'attempt:2:running',
        'observe:present',
        'attach',
        'observe:unchanged',
        'attempt:2:done',
      ])
    }
  },
)

test.each(['cursor', 'live run', 'landing tree'] as const)(
  'a partially released tree reports the remedy for a %s',
  async (holder) => {
    const { ports } = fixture('present')
    ports.readAttempts = async () => [attempt('done')]
    ports.recordIntent = async () => ({ ...resource, desired: 'released', observed: 'present' })
    ports.readChildren = async () => [{ ...resource, observed: 'absent' }]
    ports.releaseHolders = async () =>
      holder === 'live run'
        ? [{ kind: 'live-run', runId: 'run-owner' }]
        : [
            {
              kind: 'cursor-names-tree',
              cursorId: '42',
              workflow: 'ship-task',
              reference: ' --cursor 42 --project fixture',
            },
          ]
    ports.acceptsTreeRemove = () => holder === 'landing tree'
    const message = await createChangeTree({
      change,
      identity,
      ports,
      existingBranch: true,
      session: 'session',
      machine: 'machine',
    }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(message).toContain(`${PLATFORM_SLUG} change reconcile ${change.id}`)
    if (holder === 'live run') {
      expect(message).toContain('run run-owner is live on this tree')
      expect(message).toContain(`${PLATFORM_SLUG} run wait run-owner`)
    } else {
      expect(message).toContain('ship-task workflow cursor 42 names this tree')
      expect(message).toContain(`${PLATFORM_SLUG} workflow next --cursor 42 --project fixture`)
    }
    expect(message.includes(`tree remove ${identity.path}`)).toBe(holder === 'landing tree')
  },
)

async function repositoryFixture(run: (repoRoot: string, base: string) => Promise<void>) {
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'change-tree-recovery-')))
  try {
    git(['init', '-q'], repoRoot)
    git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-qm',
        'initial',
      ],
      repoRoot,
    )
    await run(repoRoot, git(['rev-parse', 'HEAD'], repoRoot))
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
}

test.each(['own', 'foreign'] as const)(
  'setup handles an interrupted removal with its %s lock and relative Git pointers',
  (owner) =>
    repositoryFixture(async (repoRoot, base) => {
      const tree = treeIdentity(change, { path: repoRoot })
      const reason =
        owner === 'own' ? `${PLATFORM_SLUG} ${change.id} e1` : `${PLATFORM_SLUG} other e1`
      git(
        [
          'worktree',
          'add',
          '--relative-paths',
          '--lock',
          '--reason',
          reason,
          '-b',
          tree.branch,
          tree.path,
        ],
        repoRoot,
      )
      const pending = join(repoRoot, '.git', `${PLATFORM_SLUG}-removing`, 'interrupted')
      mkdirSync(dirname(pending))
      renameSync(tree.path, pending)
      const { ports } = fixture()
      ports.resolveBase = async () => ({ base })
      ports.clearMissingRegistration = (identity) => clearChangeTreeRegistration(repoRoot, identity)
      ports.inspect = async () =>
        observedChangeWorktree(worktreeListPorcelainZ(repoRoot), tree.path)
      ports.add = () =>
        addChangeWorktreeUnlocked({ repoRoot, identity: tree, base, existingBranch: true })
      const create = () =>
        createChangeTree({
          change,
          identity: tree,
          ports,
          existingBranch: true,
          session: 'session',
          machine: 'machine',
        })
      if (owner === 'own') {
        await expect(create()).resolves.toMatchObject({ treeCreated: true })
        expect(git(['branch', '--show-current'], tree.path)).toBe(tree.branch)
      } else {
        await expect(create()).rejects.toThrow(reason)
        expect(await ports.inspect(tree.path)).toMatchObject({ locked: true, lockReason: reason })
      }
      expect(readFileSync(join(pending, '.git'), 'utf8')).toMatch(/^gitdir: \.\./)
    }),
)

test.each([false, true])(
  'archives leftovers after claiming and under the create lock (existing=%s)',
  (existingBranch) =>
    repositoryFixture(async (repoRoot, base) => {
      const tree = treeIdentity(change, { path: repoRoot })
      mkdirSync(tree.path, { recursive: true })
      writeFileSync(join(tree.path, 'valuable'), 'original')
      if (existingBranch) git(['branch', tree.branch, base], repoRoot)
      const { events, ports } = fixture()
      let destination = ''
      ports.pathExists = () => true
      ports.resolveBase = async () => {
        events.push('base')
        return { base }
      }
      ports.inspect = async () =>
        observedChangeWorktree(worktreeListPorcelainZ(repoRoot), tree.path)
      ports.archiveLeftover = () => {
        destination = archiveLeftover(
          { projectName: 'fixture', repoRoot, runsDirectory: join(repoRoot, 'runs') },
          tree.path,
        )
        events.push('archive')
      }
      ports.add = () => {
        addChangeWorktreeUnlocked({ repoRoot, identity: tree, base, existingBranch })
        events.push('git')
      }
      await createChangeTree({
        change,
        identity: tree,
        ports,
        existingBranch,
        session: 'session',
        machine: 'machine',
      })
      expect(events.slice(0, 7)).toEqual([
        'attempt:1:running',
        'intent',
        'base',
        'lock:start',
        'archive',
        'git',
        'lock:end',
      ])
      expect(readFileSync(join(destination, 'valuable'), 'utf8')).toBe('original')
      expect(git(['branch', '--show-current'], tree.path)).toBe(tree.branch)
    }),
)

test.each([
  { existingBranch: false, alive: false, error: 'is already claimed' },
  { existingBranch: true, alive: true, error: 'is running for other-run' },
])('another unfinished provision keeps its leftover (%o)', async (scenario) => {
  const { events, ports } = fixture()
  const archived: string[] = []
  ports.pathExists = () => true
  ports.archiveLeftover = (path) => void archived.push(path)
  ports.attemptAlive = () => scenario.alive
  ports.readAttempts = async () => [{ ...attempt('running'), idempotencyKey: 'other-run' }]
  await expect(
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: scenario.existingBranch,
      session: 'session',
      machine: 'machine',
    }),
  ).rejects.toThrow(scenario.error)
  expect(events).toEqual([])
  expect(archived).toEqual([])
})

test('an attempt left running by a dead run does not block an existing branch', async () => {
  const { ports } = fixture()
  const archived: string[] = []
  ports.pathExists = () => true
  ports.archiveLeftover = (path) => void archived.push(path)
  ports.attemptAlive = () => false
  ports.readAttempts = async () => [{ ...attempt('running'), idempotencyKey: 'dead-run' }]
  await createChangeTree({
    change,
    identity,
    ports,
    existingBranch: true,
    session: 'session',
    machine: 'machine',
  })
  expect(archived).toEqual([identity.path])
})

test.each([false, true])(
  'adoption compares detached HEAD to the branch tip (matching=%s)',
  (matching) =>
    repositoryFixture(async (repoRoot, base) => {
      const tree = treeIdentity(change, { path: repoRoot })
      mkdirSync(dirname(tree.path), { recursive: true })
      addChangeWorktreeUnlocked({ repoRoot, identity: tree, base, existingBranch: false })
      git(['switch', '--detach'], tree.path)
      if (!matching)
        git(
          [
            '-c',
            'user.name=Fixture',
            '-c',
            'user.email=fixture@example.invalid',
            'commit',
            '--allow-empty',
            '-qm',
            'detached',
          ],
          tree.path,
        )
      const head = git(['rev-parse', 'HEAD'], tree.path)
      writeFileSync(join(tree.path, 'uncommitted'), 'preserve')
      const { events, ports } = fixture('present')
      ports.inspect = async () =>
        observedChangeWorktree(worktreeListPorcelainZ(repoRoot), tree.path)
      ports.observeBranch = () => ({ tip: base, checkedOut: false })
      ports.readAttempts = async () => [attempt('done')]
      ports.reattach = () => {
        reattachChangeTree(repoRoot, tree)
        events.push('switch')
      }
      const result = createChangeTree({
        change,
        identity: tree,
        ports,
        existingBranch: true,
        session: 'session',
        machine: 'machine',
      })
      if (matching) {
        await result
        expect(events.slice(2, 6)).toEqual(['lock:start', 'switch', 'lock:end', 'contention'])
        expect(git(['branch', '--show-current'], tree.path)).toBe(tree.branch)
        expect(readFileSync(join(tree.path, 'uncommitted'), 'utf8')).toBe('preserve')
      } else {
        const message = await result.then(
          () => '',
          (error: Error) => error.message,
        )
        expect(message).toContain(head)
        expect(message).toContain(base)
        expect(git(['branch', '--show-current'], tree.path)).toBe('')
      }
    }),
)

test('adoption refuses a started release even when all children still read present', async () => {
  const { ports, events } = fixture('present')
  ports.readAttempts = async () => [attempt('done')]
  ports.recordIntent = async () => ({ ...resource, desired: 'released', observed: 'unknown' })
  ports.readChildren = async () => [{ ...resource, observed: 'present' }]
  await expect(
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: true,
      session: 'session',
      machine: 'machine',
    }),
  ).rejects.toThrow('a release already started')
  expect(events).toEqual(['attempt:2:running', 'attempt:2:failed'])
})

test.each([false, true])(
  'a record error after setup runs undo (undo fails=%s)',
  async (undoFails) => {
    const { ports, events } = fixture()
    ports.recordObservation = async ({ observed }) => {
      if (observed === 'present')
        throw new RecordApiRequestError('observation failed', 'server', 500)
      return resource
    }
    ports.undo = async () => {
      events.push('undo')
      if (undoFails) throw new Error('undo interrupted')
    }
    ports.removeCreated = () => void events.push('remove')
    await expect(
      createChangeTree({
        change,
        identity,
        ports,
        existingBranch: false,
        session: 'session',
        machine: 'machine',
      }),
    ).rejects.toThrow('observation failed')
    expect(events).toContain('undo')
    expect(events.includes('remove')).toBe(!undoFails)
    expect(events.includes('attempt:1:failed')).toBe(!undoFails)
  },
)

test('a refused tree claim compensates the running setup and never marks it done', async () => {
  const { ports, events } = fixture()
  const claim = async () => {
    events.push('claim')
    expect(events.at(-2)).toBe('observe')
    throw new Error('tree claim refused')
  }
  ports.undo = async () => void events.push('undo')
  await expect(
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: false,
      session: 'session',
      machine: 'machine',
      claim,
    }),
  ).rejects.toThrow('tree claim refused')
  expect(events.slice(events.indexOf('claim'))).toEqual([
    'claim',
    'undo',
    'observe',
    'lock:start',
    'lock:end',
    'contention',
    'observe',
    'attempt:1:failed',
  ])
})

test('an ambiguous adopted tree identifies the terminal owner close-out command', async () => {
  const { ports } = fixture('present')
  ports.readAttempts = async () => []
  ports.terminalOwner = () => ({ recordId: 'setup-run', job: 'implement' })
  await expect(
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: true,
      session: 'session',
      machine: 'machine',
    }),
  ).rejects.toThrow(`${PLATFORM_SLUG} run close-out setup-run`)
})

test('a failed final absence write settles the attempt and retries setup from scratch', async () => {
  const { ports, events } = fixture()
  let removed = false
  let recorded = resource
  let attempts: LifecycleAttemptRecord[] = []
  const inspect = ports.inspect
  const add = ports.add
  ports.add = (input) => {
    add(input)
    removed = false
  }
  ports.inspect = (path) => (removed ? Promise.resolve(null) : inspect(path))
  ports.recordIntent = async () => recorded
  ports.recordObservation = async (input) => {
    if (input.observed === 'absent') throw new Error('final absence write failed')
    if (input.desired === 'released')
      recorded = { ...recorded, desired: 'released', observed: 'present' }
    else recorded = { ...recorded, desired: 'present', observed: input.observed }
    return recorded
  }
  ports.readAttempts = async () => attempts
  ports.writeAttempt = async (entry) => {
    attempts = [
      { ...attempt(entry.status), attempt: entry.attempt, outputs: entry.outputs ?? null },
    ]
  }
  ports.undo = async () => void events.push('undo')
  ports.removeCreated = () => {
    removed = true
  }
  const create = () =>
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: false,
      session: 'session',
      machine: 'machine',
    })
  const provision = ports.provision
  ports.provision = async () => {
    throw new Error('setup failed')
  }
  await expect(create()).rejects.toThrow('setup failed; final absence write failed')
  expect(removed).toBeTrue()
  expect(attempts[0]?.status).toBe('failed')
  expect(recorded.desired).toBe('released')
  ports.provision = provision
  await expect(create()).resolves.toMatchObject({ treeCreated: true, desired: 'present' })
  expect(events.filter((event) => event === 'undo')).toEqual(['undo'])
})
