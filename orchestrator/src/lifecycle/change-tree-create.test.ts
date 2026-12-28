import { describe, expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  type ChangeTreeCreatePorts,
  createChangeTree,
  isGitLockFailure,
} from './change-tree-create.ts'
import { ProvisionClaimTaken } from './change-tree-write-fence.ts'
import { treeIdentity } from './tree-identity.ts'

const change: LifecycleChangeRecord = {
  id: '01990000-0000-7000-8000-000000002908',
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-2908',
  attempt: 1,
  mode: 'default',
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
    pathExists: () => false,
    readChildren: async () => [],
    releaseHolders: async () => [],
    acceptsTreeRemove: () => false,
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
    expect(message.includes(`tree remove "${identity.path}"`)).toBe(holder === 'landing tree')
  },
)

test('fresh dispatch loses the claim when an unregistered folder appears', async () => {
  const { events, ports } = fixture()
  ports.pathExists = () => true
  await expect(
    createChangeTree({
      change,
      identity,
      ports,
      existingBranch: false,
      session: 'session',
      machine: 'machine',
    }),
  ).rejects.toBeInstanceOf(ProvisionClaimTaken)
  expect(events).toEqual([])
})
