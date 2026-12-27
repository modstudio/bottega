import { describe, expect, spyOn, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { addAgent, refreshAgents } from '../agent/agent-registry.ts'
import type { TaskBranchCandidate } from '../branch/task-branch.ts'
import * as taskBranch from '../branch/task-branch.ts'
import * as taskBranchReuse from '../branch/task-branch-reuse.ts'
import * as runtimeConfig from '../config-store/runtime.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import {
  callerCheckoutDecision,
  conflictingLifecycleChangeRefusal,
  decidePreDetachSelection,
  detachSpecWithRoutedSelection,
  dispatchLaunchCwdDecision,
  doCommand,
  resolveCallerCheckoutDecision,
  resolveTaskBranchForDispatch,
  routeConstraints,
  selectBeforeDetach,
  taskBranchLandingBypassWarning,
  transportSelection,
  unknownLifecycleChangeRefusal,
} from './dispatch-cli-service.ts'

test('unknown lifecycle change refusal is cleared by task change inspection', () => {
  const change = newRecordId()
  expect(unknownLifecycleChangeRefusal(change)).toBe(
    `lifecycle change ${change} was not found; cleared by: ${PLATFORM_SLUG} change show <task-key>`,
  )
})

test('conflicting lifecycle change refusal names both ways to clear it', () => {
  const change = newRecordId()
  expect(conflictingLifecycleChangeRefusal(change, 'DEV-3009', 'DEV-3008')).toBe(
    `--change ${change} names task DEV-3009, but --key names task DEV-3008; cleared by: drop --key, or pass --key DEV-3009`,
  )
})

test('an unknown lifecycle change refuses before a run is reserved', async () => {
  const project = `unknown-change-${newRecordId()}`
  const change = newRecordId()
  const before = db().query('SELECT COUNT(*) count FROM run').get() as { count: number }
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: import.meta.dir,
    settings: { space: 'space-a' },
  })
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    getLifecycleChange: async () => {
      throw new RecordApiRequestError('lifecycle change was not found', 'refused', 404)
    },
  })
  const configProject = spyOn(runtimeConfig, 'runtimeConfigProject').mockResolvedValue({
    id: newRecordId(),
    spaceId: 'space-a',
    destinationSpaceId: 'space-a',
  })

  try {
    await expect(
      doCommand(['do', 'understand', '--repo', project, '--change', change, 'Survey this task.'], {
        cwd: () => import.meta.dir,
        error: () => {},
        printRunId: () => {
          throw new Error('unexpected run reservation')
        },
      }),
    ).rejects.toThrow(
      `lifecycle change ${change} was not found; cleared by: ${PLATFORM_SLUG} change show <task-key>`,
    )
    expect(db().query('SELECT COUNT(*) count FROM run').get()).toEqual(before)
  } finally {
    configProject.mockRestore()
    installRecordApiClient(null)
  }
})

test('task branch gate refuses an architect tree, attaches a worker tree, and creates with no tree', async () => {
  const before = db().query('SELECT COUNT(*) count FROM run').get() as { count: number }
  const candidate: TaskBranchCandidate = {
    branch: 'DEV-2405-held',
    tip: 'tip',
    commitCount: 1,
    mergeBase: 'base',
    projectId: 'project-id',
    projectName: 'fixture',
    nominatingRuns: [],
    trunk: 'main',
    worktree: {
      path: '/worktrees/DEV-2405-held',
      branch: 'DEV-2405-held',
      base: 'base',
      repoRoot: '/repo',
    },
    worktreeOwnerJob: 'landing-tree',
  }
  const candidates = spyOn(taskBranch, 'resolveTaskBranchCandidates')
  const compatible = spyOn(taskBranchReuse, 'compatibleTaskBranch')
  const resolve = (value: TaskBranchCandidate) => {
    candidates.mockReturnValue([value])
    compatible.mockReturnValue(value)
    return resolveTaskBranchForDispatch(
      '/not-a-repository',
      'DEV-2405',
      value.branch,
      false,
      () => {},
    )
  }

  try {
    const refusal = await resolve(candidate).catch((error: Error) => error)
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).message).toContain('refusing task branch DEV-2405-held')
    expect((refusal as Error).message).toContain('git -C /worktrees/DEV-2405-held switch --detach')
    expect(db().query('SELECT COUNT(*) count FROM run').get()).toEqual(before)
    await expect(resolve({ ...candidate, worktreeOwnerJob: 'craft' })).resolves.toEqual({
      ...candidate,
      worktreeOwnerJob: 'craft',
    })
    await expect(
      resolve({ ...candidate, worktree: null, worktreeOwnerJob: null }),
    ).resolves.toEqual({ ...candidate, worktree: null, worktreeOwnerJob: null })
  } finally {
    candidates.mockRestore()
    compatible.mockRestore()
  }
})

test('--distinct-from excludes a prior run by its canonical provider-scoped model', async () => {
  const openRouterAgent = 'distinct-openrouter-fixture'
  const directAgent = 'distinct-direct-fixture'
  addAgent(openRouterAgent, {
    harness: 'codex',
    backend: 'vendor',
    model: 'x/y:floor',
    baseUrl: 'https://openrouter.ai/api/v1',
  })
  addAgent(directAgent, {
    harness: 'codex',
    backend: 'vendor',
    model: 'x/y:floor',
  })
  const openRouterRun = addRun({
    agent: openRouterAgent,
    job: 'craft',
    model: 'x/y:floor',
  })
  const directRun = addRun({ agent: directAgent, job: 'craft', model: 'x/y:floor' })

  try {
    await expect(
      routeConstraints(['--distinct-from', `${openRouterRun},${directRun}`]),
    ).resolves.toEqual({
      avoid: [],
      distinctModels: ['x/y', 'x/y:floor'],
    })
  } finally {
    db().query('DELETE FROM run WHERE record_id IN (?,?)').run(openRouterRun, directRun)
    db().query('DELETE FROM agent WHERE name IN (?,?)').run(openRouterAgent, directAgent)
    refreshAgents()
  }
})

test('detached selection waits only after a capacity-only foreground result', () => {
  expect(decidePreDetachSelection({ selection: 'capacity-wait', noWaitCapacity: false })).toBe(
    'detach-then-wait',
  )
  expect(decidePreDetachSelection({ selection: 'capacity-wait', noWaitCapacity: true })).toBe(
    'foreground-refuse',
  )
  expect(decidePreDetachSelection({ selection: 'hard-refusal', noWaitCapacity: false })).toBe(
    'foreground-refuse',
  )
})

test('a routed selection is handed off separately from the caller pin', () => {
  expect(
    detachSpecWithRoutedSelection({}, { agent: 'codex', reason: 'surface route', promptBytes: 64 }),
  ).toEqual({
    routedAgent: { agent: 'codex', reason: 'surface route', promptBytes: 64 },
  })
  expect(
    detachSpecWithRoutedSelection(
      { agent: 'grok' },
      { agent: 'codex', reason: 'route', promptBytes: 64 },
    ),
  ).toEqual({ agent: 'grok' })
})

test('detached selection waits in the coordinator only for a capacity refusal', async () => {
  const original = db().query("SELECT max_concurrent FROM agent WHERE name='codex'").get() as {
    max_concurrent: number
  }
  db().query("UPDATE agent SET max_concurrent=1 WHERE name='codex'").run()
  refreshAgents()
  const occupyingRun = addRun({ agent: 'codex', job: 'craft', status: 'running' })
  const presentation = { cwd: () => process.cwd(), error: () => {} }

  try {
    await expect(
      selectBeforeDetach('craft', 'prompt', { agent: 'codex' }, presentation),
    ).resolves.toBeUndefined()
    await expect(
      selectBeforeDetach('craft', 'prompt', { agent: 'codex', noWaitCapacity: true }, presentation),
    ).rejects.toThrow('agent codex is at capacity (1 running:')
    await expect(
      selectBeforeDetach('craft', 'prompt', { agent: 'not-an-agent' }, presentation),
    ).rejects.toThrow('unknown agent "not-an-agent"')
  } finally {
    db().query('DELETE FROM run WHERE record_id=?').run(occupyingRun)
    db().query("UPDATE agent SET max_concurrent=? WHERE name='codex'").run(original.max_concurrent)
    refreshAgents()
  }
})

test('selectBeforeDetach carries the composed pre-pick prompt size on the routed selection', async () => {
  const text = 'rank me on the raw spec, not the composed pack'
  const jobName = 'craft'
  const presentation = { cwd: () => process.cwd(), error: () => {} }

  const direct = await selectBeforeDetach(
    jobName,
    text,
    { schema: 'anything-craft-reply.json' },
    presentation,
  )
  expect(direct).toBeDefined()
  expect(direct!.promptBytes).toBeGreaterThan(Buffer.byteLength(text))

  const waiting = await selectBeforeDetach(
    jobName,
    text,
    { schema: 'anything-craft-reply.json' },
    presentation,
    true,
  )
  expect(waiting).toBeDefined()
  expect(waiting!.promptBytes).toBe(direct!.promptBytes)
})

test('dispatch transport selection gives an explicit flag precedence over the environment', () => {
  expect(transportSelection('cli', undefined, 'acp')).toEqual({
    transport: 'cli',
    transportExplicit: true,
    transportPinSource: 'explicit',
  })
})

describe('dispatch launch cwd selection', () => {
  test('repo-path mutation: --repo without --cwd launches from the named project', () => {
    expect(
      dispatchLaunchCwdDecision({
        namedProject: { name: 'starship', path: '/projects/starship' },
        cwdWasGiven: false,
        cwd: '/projects/atlas',
        cwdProject: { name: 'atlas' },
      }),
    ).toEqual({ checkoutCwd: '/projects/starship', refusal: null })
  })

  test('project-match mutation: --repo and --cwd in different projects are refused', () => {
    const decision = dispatchLaunchCwdDecision({
      namedProject: { name: 'starship', path: '/projects/starship' },
      cwdWasGiven: true,
      cwd: '/projects/atlas/.claude/worktrees/DEV-1227',
      cwdProject: { name: 'atlas' },
    })

    expect(decision).toEqual({
      refusal:
        '--repo names project starship, but --cwd is inside project atlas; drop one of --repo or --cwd, or point --cwd inside project starship',
    })
  })

  test('worktree-path mutation: --repo accepts --cwd inside the named project', () => {
    for (const cwd of ['/projects/starship', '/projects/starship/.claude/worktrees/STAR-42']) {
      expect(
        dispatchLaunchCwdDecision({
          namedProject: { name: 'starship', path: '/projects/starship' },
          cwdWasGiven: true,
          cwd,
          cwdProject: { name: 'starship' },
        }),
      ).toEqual({ checkoutCwd: cwd, refusal: null })
    }
  })

  test('unregistered-caller mutation: --repo ignores an unregistered caller without --cwd', () => {
    expect(
      dispatchLaunchCwdDecision({
        namedProject: { name: 'starship', path: '/projects/starship' },
        cwdWasGiven: false,
        cwd: '/tmp/outside',
        cwdProject: null,
      }),
    ).toEqual({ checkoutCwd: '/projects/starship', refusal: null })
  })
})

describe('caller checkout resolution', () => {
  const mainCheckoutFacts = {
    repoRoot: '/projects/project',
    registeredProjectPath: '/projects/project',
    linkedWorktree: false,
    borrowedCheckout: false,
  }

  test('same-project-recording mutation: --cwd alone records the --cwd worktree as launch cwd', () => {
    const checked: string[] = []
    const decision = resolveCallerCheckoutDecision(
      {
        shellCwd: '/projects/project',
        explicitCwd: '/projects/project/.claude/worktrees/DEV-1227',
        namedProject: null,
        cwdProject: { name: 'project', path: '/projects/project' },
      },
      (cwd) => {
        checked.push(cwd)
        return mainCheckoutFacts
      },
    )

    expect(checked).toEqual(['/projects/project/.claude/worktrees/DEV-1227'])
    expect(decision).toEqual({
      callerCwd: '/projects/project/.claude/worktrees/DEV-1227',
      launchCwd: '/projects/project/.claude/worktrees/DEV-1227',
      notice: null,
    })
  })

  test('cross-project-recording mutation: --repo alone records the named registered path', () => {
    const checked: string[] = []
    const decision = resolveCallerCheckoutDecision(
      {
        shellCwd: '/projects/atlas',
        explicitCwd: null,
        namedProject: { name: 'starship', path: '/projects/starship' },
        cwdProject: null,
      },
      (cwd) => {
        checked.push(cwd)
        return {
          repoRoot: '/projects/starship',
          registeredProjectPath: '/projects/starship',
          linkedWorktree: false,
          borrowedCheckout: false,
        }
      },
    )

    expect(checked).toEqual(['/projects/starship'])
    expect(decision).toEqual({
      callerCwd: '/projects/starship',
      launchCwd: '/projects/starship',
      notice: null,
    })
  })

  test('durable-recording mutation: --repo with its worktree records the --cwd worktree', () => {
    const decision = resolveCallerCheckoutDecision(
      {
        shellCwd: '/projects/atlas',
        explicitCwd: '/projects/starship/.claude/worktrees/STAR-42',
        namedProject: { name: 'starship', path: '/projects/starship' },
        cwdProject: { name: 'starship', path: '/projects/starship' },
      },
      () => ({
        repoRoot: '/projects/starship',
        registeredProjectPath: '/projects/starship',
        linkedWorktree: true,
        borrowedCheckout: false,
      }),
    )

    expect(decision).toEqual({
      callerCwd: '/projects/starship/.claude/worktrees/STAR-42',
      launchCwd: '/projects/starship/.claude/worktrees/STAR-42',
      notice: null,
    })
  })

  test('implicit-recording mutation: a dispatch with neither flag remains unchanged', () => {
    const decision = resolveCallerCheckoutDecision(
      {
        shellCwd: '/projects/project/packages/app',
        explicitCwd: null,
        namedProject: null,
        cwdProject: null,
      },
      () => mainCheckoutFacts,
    )

    expect(decision).toEqual({
      callerCwd: '/projects/project/packages/app',
      launchCwd: '/projects/project/packages/app',
      notice: null,
    })
  })

  test('shell-cwd mutation: implicit linked worktree resolves to the registered project and warns', () => {
    expect(
      callerCheckoutDecision({
        checkoutCwd: '/project/.claude/worktrees/DEV-780',
        callerChoseCheckout: false,
        repoRoot: '/project',
        registeredProjectPath: '/project',
        linkedWorktree: true,
        borrowedCheckout: false,
      }),
    ).toEqual({
      callerCwd: '/project',
      launchCwd: '/project/.claude/worktrees/DEV-780',
      notice:
        '! dispatched from project tree /project/.claude/worktrees/DEV-780; caller checkout is /project (pass --cwd to choose a tree)',
    })
  })

  test('explicit-cwd mutation: an explicitly selected linked worktree remains selected', () => {
    expect(
      callerCheckoutDecision({
        checkoutCwd: '/project/.claude/worktrees/DEV-780',
        callerChoseCheckout: true,
        repoRoot: '/project',
        registeredProjectPath: '/project',
        linkedWorktree: true,
        borrowedCheckout: false,
      }),
    ).toEqual({
      callerCwd: '/project/.claude/worktrees/DEV-780',
      launchCwd: '/project/.claude/worktrees/DEV-780',
      notice: null,
    })
  })

  test('registration mutation: an implicit cwd in an unregistered repository is unchanged', () => {
    expect(
      callerCheckoutDecision({
        checkoutCwd: '/unregistered',
        callerChoseCheckout: false,
        repoRoot: '/unregistered',
        registeredProjectPath: null,
        linkedWorktree: false,
        borrowedCheckout: false,
      }),
    ).toEqual({
      callerCwd: '/unregistered',
      launchCwd: '/unregistered',
      notice: null,
    })
  })

  test('an implicit borrowed clone resolves to the registered project', () => {
    expect(
      callerCheckoutDecision({
        checkoutCwd: '/project/.claude/worktrees/orch-832',
        callerChoseCheckout: false,
        repoRoot: '/project',
        registeredProjectPath: '/project',
        linkedWorktree: false,
        borrowedCheckout: true,
      }),
    ).toEqual({
      callerCwd: '/project',
      launchCwd: '/project/.claude/worktrees/orch-832',
      notice:
        '! dispatched from project tree /project/.claude/worktrees/orch-832; caller checkout is /project (pass --cwd to choose a tree)',
    })
  })
})

describe('task branch landing bypass warning', () => {
  test('refusal-text mutation: explicit base success does not print a refusal', () => {
    const warning = taskBranchLandingBypassWarning('DEV-750', 'feature/DEV-750', {
      action: 'refuse',
      cause: 'unknown',
      reason: 'targeted listing was truncated',
      branch: 'feature/old-DEV-750',
      tip: 'abc123',
    })

    expect(warning).not.toContain('refusing')
    expect(warning).toContain('used as given')
  })

  test('closed-unmerged mutation: an explicit remedy names the withdrawn pull request', () => {
    const warning = taskBranchLandingBypassWarning('DEV-839', 'main', {
      action: 'refuse',
      cause: 'closed-unmerged',
      pullRequest: 413,
      branch: 'DEV-839-old',
      tip: 'abc123',
    })

    expect(warning).toContain('closed-unmerged pull request #413')
    expect(warning).toContain('explicit --base main is used as given')
  })
})
