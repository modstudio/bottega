import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import {
  addProject,
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { installTaskShow } from '../../test/fixtures/task-reader.ts'
import { db } from '../database/db.ts'
import type { LifecycleService } from '../lifecycle/lifecycle-service.ts'
import { executeForcedReclaim } from '../lifecycle/reconciler-adapter.ts'
import { machineId } from '../record/machine-identity.ts'
import {
  archiveBranchDisposal,
  type BranchDisposalDependencies,
  composeBranchDisposalRefusal,
  composeContentLandedProofRefusal,
  disposeBranch,
  observeDisposalContentLanded,
  pruneExpiredBranchDisposalArchives,
} from './branch-disposal.ts'
import type { taskBranchContentLanded } from './task-branch.ts'

const hostedChange = (
  projectId: string,
  taskKey: string,
): LifecycleChangeRecord & { taskKey: string } => ({
  id: crypto.randomUUID(),
  projectId,
  taskKey,
  attempt: 1,
  mode: 'implement',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: 'clean',
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: 1,
  createdAt: '2026-12-27T00:00:00.000Z',
  updatedAt: '2026-12-27T00:00:00.000Z',
})

function hostedBranchClient(input: {
  projectId: string
  taskKey: string
  branch: string
  machine: string
  failure?: string
}): NonNullable<BranchDisposalDependencies['client']> {
  const change = hostedChange(input.projectId, input.taskKey)
  const resource: LifecycleResourceRecord = {
    id: crypto.randomUUID(),
    changeId: change.id,
    parentId: null,
    name: null,
    machine: input.machine,
    kind: 'tree',
    path: '/removed/change-tree',
    branch: input.branch,
    desired: 'released',
    observed: 'absent',
    observedAt: '2026-12-27T00:00:00.000Z',
    epoch: 1,
    undo: null,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
  }
  return {
    whoami: async () => {
      throw new Error('destination is injected')
    },
    listLifecycleChanges: async (query) => {
      if (input.failure) throw new Error(input.failure)
      return query.after
        ? { items: [change], nextCursor: null }
        : { items: [], nextCursor: 'next-change' }
    },
    listLifecycleResources: async (query) =>
      query.after
        ? { items: [resource], nextCursor: null }
        : { items: [], nextCursor: 'next-resource' },
  }
}

function installDoneTask(project: string): () => void {
  return installTaskShow({
    key: 'DEV-3027',
    record_id: crypto.randomUUID(),
    project,
    title: null,
    parent_key: null,
    source: 'fixture',
    status: 'Done',
    status_category: 'done',
    last_seen: '2026-12-27T00:00:00.000Z',
    body: null,
    opened_at: null,
  })
}

async function withHostedBranch(
  name: string,
  input: { resourceBranch?: string; resourceMachine?: string; failure?: string },
  inspect: (fixture: {
    repository: string
    project: string
    projectId: string
    branch: string
    tip: string
    dependencies: BranchDisposalDependencies
  }) => Promise<void>,
): Promise<void> {
  const repository = gitRepository(name)
  const project = `${name}-${crypto.randomUUID()}`
  const key = 'DEV-3027'
  const branch = `${key}-${name}`
  const bin = mkdtempSync(join(tmpdir(), `orch-${name}-bin-`))
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  const priorPath = process.env.PATH
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'hosted-branch-disposal-test'
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "[]\\n"\n')
    chmodSync(join(bin, 'gh'), 0o755)
    process.env.PATH = `${bin}:${priorPath ?? ''}`
    git(repository, 'remote', 'add', 'origin', repository)
    git(repository, 'update-ref', 'refs/remotes/origin/main', 'refs/heads/main')
    git(repository, 'checkout', '-b', branch)
    writeFileSync(join(repository, 'state.txt'), `${name}\n`)
    git(repository, 'commit', '-am', `${key} ${name}`)
    const tip = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'checkout', 'main')
    const projectId = addProject(project, repository)
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', keyPrefixes: ['DEV'] }), projectId)
    await inspect({
      repository,
      project,
      projectId,
      branch,
      tip,
      dependencies: {
        client: hostedBranchClient({
          projectId,
          taskKey: key,
          branch: input.resourceBranch ?? branch,
          machine: input.resourceMachine ?? machineId(),
          failure: input.failure,
        }),
        destination: async () => 'space',
      },
    })
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    rmSync(bin, { recursive: true, force: true })
    removeGitRepository(repository)
  }
}

test('change release archives through the migrated branch-disposal store', () => {
  const repository = gitRepository('change-release-archive')
  const project = `change-release-archive-${crypto.randomUUID()}`
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'change-release-test'
    git(repository, 'config', 'user.name', 'Fixture')
    git(repository, 'config', 'user.email', 'fixture@example.com')
    addProject(project, repository)
    const tip = git(repository, 'rev-parse', 'HEAD')
    const result = archiveBranchDisposal({
      projectName: project,
      branch: 'main',
      tip,
      taskKey: 'DEV-2909',
      reason: 'change-release',
      note: 'change tree release',
    })
    expect(git(repository, 'rev-parse', result.archiveRef)).toBe(tip)
    expect(
      db().query('SELECT reason FROM branch_disposal WHERE record_id=?').get(result.recordId),
    ).toEqual({ reason: 'change-release' })
    const reused = archiveBranchDisposal({
      projectName: project,
      branch: 'main',
      tip,
      taskKey: 'DEV-2909',
      reason: 'change-release',
      note: 'change tree release again',
    })
    expect(reused.archiveRef).toBe(result.archiveRef)
    expect(db().query('SELECT count(*) count FROM branch_disposal').get()).toEqual({ count: 1 })
    git(repository, 'update-ref', '-d', result.archiveRef)
    const restored = archiveBranchDisposal({
      projectName: project,
      branch: 'main',
      tip,
      taskKey: 'DEV-2909',
      reason: 'change-release',
      note: 'change tree release after ref loss',
    })
    expect(restored.archiveRef).toBe(result.archiveRef)
    expect(git(repository, 'rev-parse', restored.archiveRef)).toBe(tip)
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    removeGitRepository(repository)
  }
})

test('content-landed disposal proof uses the fetched landing branch, never local trunk', () => {
  const observed: Parameters<typeof taskBranchContentLanded>[0][] = []
  const landed = observeDisposalContentLanded(
    { cwd: '/projects/example', trunk: 'main', branchTip: 'branch-tip' },
    (input) => {
      observed.push(input)
      return true
    },
  )

  expect(landed).toBe(true)
  expect(observed).toEqual([
    { cwd: '/projects/example', trunkTip: 'origin/main', branchTip: 'branch-tip' },
  ])
})

test('content-landed proof refusal names the failed command and fetch remedy', () => {
  expect(
    composeContentLandedProofRefusal({
      projectPath: '/projects/example',
      trunk: 'main',
      detail: 'git rev-parse --verify origin/main^{tree} failed: missing ref',
    }),
  ).toBe(
    'refusing branch disposal: content-landed proof could not run: git rev-parse --verify origin/main^{tree} failed: missing ref\nrefusal: branch.content-landed-proof-failed\ncleared by: git -C /projects/example fetch origin main, then retry',
  )
})

test('open-task refusal identifies the mirrored status and refresh remedy', () => {
  const refusal = composeBranchDisposalRefusal({
    reason: 'open-task',
    project: 'example',
    branch: 'DEV-2061-work',
    taskKey: 'DEV-2061',
    taskStatus: {
      raw: 'In Progress',
      category: 'active',
      lastSeen: '2026-11-02T12:00:00.000Z',
      verified: true,
      detail: 'In Progress',
    },
  })

  expect(refusal).toContain('In Progress')
  expect(refusal).toContain('last changed 2026-11-02T12:00:00.000Z')
  expect(refusal).toContain(
    `${PLATFORM_SLUG} record pull --only tasks, then retry ${PLATFORM_SLUG} tree branch dispose`,
  )
  expect(refusal).toContain('--operator')
})

test('open-task refusal renders an unknown mirror observation time', () => {
  const refusal = composeBranchDisposalRefusal({
    reason: 'open-task',
    project: 'example',
    branch: 'DEV-2061-work',
    taskKey: 'DEV-2061',
    taskStatus: {
      raw: null,
      category: 'active',
      lastSeen: null,
      verified: true,
      detail: 'active',
    },
  })

  expect(refusal).toContain('the task mirror reads active (last changed unknown)')
})

test('open-task refusal identifies a branch without a task key', () => {
  const refusal = composeBranchDisposalRefusal({
    reason: 'open-task',
    project: 'example',
    branch: 'unkeyed-work',
    taskKey: null,
    taskStatus: {
      raw: null,
      category: null,
      lastSeen: null,
      verified: false,
      detail: 'unkeyed',
    },
  })

  expect(refusal).toBe(
    'refusing branch disposal: open-task; the branch carries no task key; cleared by: repeat with --operator after the operator rules that its unique work may be disposed\nrefusal: branch.open-task-unkeyed',
  )
})

test('open-task refusal identifies a failed task status read and its diagnostic command', () => {
  const refusal = composeBranchDisposalRefusal({
    reason: 'open-task',
    project: 'example',
    branch: 'DEV-2061-work',
    taskKey: 'DEV-2061',
    taskStatus: {
      raw: null,
      category: null,
      lastSeen: null,
      verified: false,
      detail: 'unverified (exit 1)',
    },
  })

  expect(refusal).toBe(
    `refusing branch disposal: open-task; the task status could not be read (unverified (exit 1)); cleared by: run ${PLATFORM_SLUG} task show DEV-2061 --project example to see why the read failed; or repeat with --operator after the operator rules that its unique work may be disposed\nrefusal: branch.task-status-unreadable`,
  )
})

test('hosted change tree branch is archived and disposed', async () => {
  await withHostedBranch('change-tree-accepted', {}, async (fixture) => {
    const result = await disposeBranch(
      {
        target: `${fixture.project}:${fixture.branch}`,
        reason: 'throwaway',
        note: 'change clean stage disposal',
        operator: true,
      },
      fixture.dependencies,
    )

    expect(() => git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toThrow()
    expect(git(fixture.repository, 'rev-parse', result.archiveRef)).toBe(fixture.tip)
    expect(
      db().query('SELECT reason FROM branch_disposal WHERE record_id=?').get(result.recordId),
    ).toEqual({ reason: 'throwaway' })
    const cleanTree: LifecycleResourceRecord = {
      id: crypto.randomUUID(),
      changeId: crypto.randomUUID(),
      parentId: null,
      name: null,
      machine: machineId(),
      kind: 'tree',
      path: '/removed/change-tree',
      branch: fixture.branch,
      desired: 'released',
      observed: 'absent',
      observedAt: '2026-12-27T00:00:00.000Z',
      epoch: 1,
      undo: null,
      createdAt: '2026-12-27T00:00:00.000Z',
      updatedAt: '2026-12-27T00:00:00.000Z',
    }
    const cleanService = {
      claims: async () => [],
      resources: async () => [],
      writeResourceObservation: async () => cleanTree,
    } as unknown as LifecycleService
    await expect(
      executeForcedReclaim({
        row: {
          change: { ...hostedChange(fixture.projectId, 'DEV-3027'), outcome: 'done' },
          tree: cleanTree,
          projectName: fixture.project,
          projectPath: fixture.repository,
          landingBranch: 'main',
          destination: { destinationSpaceId: 'space' },
        },
        service: cleanService,
        machine: machineId(),
        ownerSession: 'hosted-branch-disposal-test',
        readTreeHolders: async () => () => [],
      }),
    ).resolves.toBeUndefined()
  })
})

test('disposal reuses a change-release row and its archive ref', async () => {
  await withHostedBranch('change-release-disposal', {}, async (fixture) => {
    const archived = archiveBranchDisposal({
      projectName: fixture.project,
      branch: fixture.branch,
      tip: fixture.tip,
      taskKey: 'DEV-3027',
      reason: 'change-release',
      note: 'change tree release',
    })

    const disposed = await disposeBranch(
      {
        target: `${fixture.project}:${fixture.branch}`,
        reason: 'throwaway',
        note: 'change clean stage disposal',
        operator: true,
      },
      fixture.dependencies,
    )

    expect(() => git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toThrow()
    expect(disposed.recordId).toBe(archived.recordId)
    expect(disposed.archiveRef).toBe(archived.archiveRef)
    expect(git(fixture.repository, 'rev-parse', disposed.archiveRef)).toBe(fixture.tip)
    expect(
      db()
        .query(
          `SELECT count(*) count,record_id recordId,archive_ref archiveRef,reason,note
             FROM branch_disposal
            WHERE project_record_id=? AND branch=? AND tip=?`,
        )
        .get(fixture.projectId, fixture.branch, fixture.tip),
    ).toEqual({
      count: 1,
      recordId: archived.recordId,
      archiveRef: archived.archiveRef,
      reason: 'throwaway',
      note: 'change clean stage disposal',
    })
    expect(
      db()
        .query("SELECT count(*) count FROM outbox WHERE kind='branch_disposal' AND row_id=?")
        .get(archived.recordId),
    ).toEqual({ count: 2 })
  })
})

test('disposal recreates a missing archive ref for a change-release row', async () => {
  await withHostedBranch('change-release-missing-ref', {}, async (fixture) => {
    const archived = archiveBranchDisposal({
      projectName: fixture.project,
      branch: fixture.branch,
      tip: fixture.tip,
      taskKey: 'DEV-3027',
      reason: 'change-release',
      note: 'change tree release',
    })
    git(fixture.repository, 'update-ref', '-d', archived.archiveRef)

    const disposed = await disposeBranch(
      {
        target: `${fixture.project}:${fixture.branch}`,
        reason: 'throwaway',
        note: 'replace missing release archive',
        operator: true,
      },
      fixture.dependencies,
    )

    expect(disposed.recordId).toBe(archived.recordId)
    expect(disposed.archiveRef).toBe(archived.archiveRef)
    expect(git(fixture.repository, 'rev-parse', disposed.archiveRef)).toBe(fixture.tip)
    expect(() => git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toThrow()
  })
})

test('disposal refreshes an expired change-release archive retention window', async () => {
  await withHostedBranch('change-release-expired-archive', {}, async (fixture) => {
    const archived = archiveBranchDisposal({
      projectName: fixture.project,
      branch: fixture.branch,
      tip: fixture.tip,
      taskKey: 'DEV-3027',
      reason: 'change-release',
      note: 'change tree release',
    })
    db()
      .query('UPDATE branch_disposal SET archive_expires_at=? WHERE record_id=?')
      .run('2020-01-01T00:00:00.000Z', archived.recordId)

    const disposed = await disposeBranch(
      {
        target: `${fixture.project}:${fixture.branch}`,
        reason: 'throwaway',
        note: 'refresh archive retention',
        operator: true,
      },
      fixture.dependencies,
    )

    const row = db()
      .query<{ archiveExpiresAt: string }, [string]>(
        'SELECT archive_expires_at archiveExpiresAt FROM branch_disposal WHERE record_id=?',
      )
      .get(archived.recordId)
    expect(row).not.toBeNull()
    expect(Date.parse(row!.archiveExpiresAt)).toBeGreaterThan(Date.now())
    expect(disposed.archiveExpiresAt).toBe(row!.archiveExpiresAt)
    expect(
      pruneExpiredBranchDisposalArchives({
        dryRun: false,
        now: new Date().toISOString(),
        log: () => {},
        error: () => {},
      }),
    ).toEqual({ removed: 0, failed: false })
    expect(git(fixture.repository, 'rev-parse', archived.archiveRef)).toBe(fixture.tip)
  })
})

test('failed settlement preserves an existing change-release row and archive ref', async () => {
  await withHostedBranch('change-release-rollback', {}, async (fixture) => {
    const archived = archiveBranchDisposal({
      projectName: fixture.project,
      branch: fixture.branch,
      tip: fixture.tip,
      taskKey: 'DEV-3027',
      reason: 'change-release',
      note: 'change tree release',
    })
    const original = db()
      .query('SELECT * FROM branch_disposal WHERE record_id=?')
      .get(archived.recordId)

    await expect(
      disposeBranch(
        {
          target: `${fixture.project}:${fixture.branch}`,
          reason: 'throwaway',
          note: 'settlement must complete',
          operator: true,
        },
        {
          ...fixture.dependencies,
          settle: () => {
            throw new Error('settlement failed')
          },
        },
      ),
    ).rejects.toThrow('settlement failed')

    expect(git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toBe(fixture.tip)
    expect(git(fixture.repository, 'rev-parse', archived.archiveRef)).toBe(fixture.tip)
    expect(
      db().query('SELECT * FROM branch_disposal WHERE record_id=?').get(archived.recordId),
    ).toEqual(original)
  })
})

test('failed settlement restores a reused branch after its archive ref disappears', async () => {
  await withHostedBranch('change-release-rollback-missing-ref', {}, async (fixture) => {
    const archived = archiveBranchDisposal({
      projectName: fixture.project,
      branch: fixture.branch,
      tip: fixture.tip,
      taskKey: 'DEV-3027',
      reason: 'change-release',
      note: 'change tree release',
    })

    await expect(
      disposeBranch(
        {
          target: `${fixture.project}:${fixture.branch}`,
          reason: 'throwaway',
          note: 'settlement removes archive',
          operator: true,
        },
        {
          ...fixture.dependencies,
          settle: () => {
            git(fixture.repository, 'update-ref', '-d', archived.archiveRef)
            throw new Error('settlement failed after archive removal')
          },
        },
      ),
    ).rejects.toThrow('settlement failed after archive removal')

    expect(git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toBe(fixture.tip)
  })
})

test('hosted change tree branch for a done task needs no operator override', async () => {
  await withHostedBranch('change-tree-done-task', {}, async (fixture) => {
    const restore = installDoneTask(fixture.project)
    try {
      await expect(
        disposeBranch(
          {
            target: `${fixture.project}:${fixture.branch}`,
            reason: 'throwaway',
            note: 'done task branch disposal',
          },
          fixture.dependencies,
        ),
      ).resolves.toMatchObject({ branch: fixture.branch, tip: fixture.tip })
    } finally {
      restore()
    }
  })
})

test('hosted change tree branch refuses while a live run keeps the branch', async () => {
  await withHostedBranch('change-tree-live-owner', {}, async (fixture) => {
    const runId = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'running',
      projectRecordId: fixture.projectId,
    })
    db().query('UPDATE run SET branch_kept=? WHERE record_id=?').run(fixture.branch, runId)

    await expect(
      disposeBranch(
        {
          target: `${fixture.project}:${fixture.branch}`,
          reason: 'throwaway',
          note: 'live owner must finish',
          operator: true,
        },
        fixture.dependencies,
      ),
    ).rejects.toThrow('live-owner')
    expect(git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toBe(fixture.tip)
  })
})

test('hosted change branch proof requires this machine and exact branch', async () => {
  for (const [name, input] of [
    ['change-tree-other-machine', { resourceMachine: 'another-machine' }],
    ['change-tree-other-branch', { resourceBranch: 'DEV-3027-sibling' }],
  ] as const) {
    await withHostedBranch(name, input, async (fixture) => {
      await expect(
        disposeBranch(
          {
            target: `${fixture.project}:${fixture.branch}`,
            reason: 'throwaway',
            note: 'must remain local',
            operator: true,
          },
          fixture.dependencies,
        ),
      ).rejects.toThrow('not-run-minted')
      expect(git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toBe(fixture.tip)
    })
  }
})

test('hosted change read failure names record doctor as its clearing remedy', async () => {
  await withHostedBranch(
    'change-tree-read-failure',
    { failure: 'record service offline' },
    async (fixture) => {
      await expect(
        disposeBranch(
          {
            target: `${fixture.project}:${fixture.branch}`,
            reason: 'throwaway',
            note: 'cannot prove hosted ownership',
            operator: true,
          },
          fixture.dependencies,
        ),
      ).rejects.toThrow(
        `the hosted change record could not be read (record service offline)\nrefusal: branch.change-record-unreadable\ncleared by: ${PLATFORM_SLUG} record doctor`,
      )
      expect(git(fixture.repository, 'rev-parse', `refs/heads/${fixture.branch}`)).toBe(fixture.tip)
    },
  )
})

test('failed settlement restores the branch and removes every disposal artifact', async () => {
  const repository = gitRepository('disposal-rollback')
  const project = `disposal-rollback-${crypto.randomUUID()}`
  const key = 'DEV-1463'
  const branch = `${key}-rollback`
  const bin = mkdtempSync(join(tmpdir(), 'orch-branch-disposal-bin-'))
  const priorSession = process.env.CLAUDE_CODE_SESSION_ID
  const priorPath = process.env.PATH
  try {
    process.env.CLAUDE_CODE_SESSION_ID = 'branch-disposal-test'
    git(repository, 'config', 'user.name', 'Fixture')
    git(repository, 'config', 'user.email', 'fixture@example.com')
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nprintf "[]\\n"\n')
    chmodSync(join(bin, 'gh'), 0o755)
    process.env.PATH = `${bin}:${priorPath ?? ''}`
    git(repository, 'remote', 'add', 'origin', repository)
    git(repository, 'update-ref', 'refs/remotes/origin/main', 'refs/heads/main')
    git(repository, 'checkout', '-b', branch)
    writeFileSync(join(repository, 'state.txt'), 'unique work\n')
    git(repository, 'commit', '-am', `${key} unique work`)
    const tip = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'checkout', 'main')

    const projectId = addProject(project, repository)
    const runId = addRun({ agent: 'codex', job: 'disposal rollback', repo: project })
    db()
      .query(
        'UPDATE run SET project_record_id=?,launch_key=?,branch=?,minted_branch=? WHERE record_id=?',
      )
      .run(projectId, key, branch, branch, runId)

    await expect(
      disposeBranch(
        {
          target: `${project}:${branch}`,
          reason: 'throwaway',
          note: 'test rollback',
          operator: true,
        },
        {
          settle: () => {
            throw new Error('settlement failed')
          },
          record: () => {
            throw new Error('recording must follow settlement')
          },
        },
      ),
    ).rejects.toThrow('settlement failed')

    expect(git(repository, 'rev-parse', `refs/heads/${branch}`)).toBe(tip)
    expect(git(repository, 'for-each-ref', '--format=%(refname)', 'refs/orch/archive')).toBe('')
    expect(db().query('SELECT count(*) n FROM branch_disposal').get()).toEqual({ n: 0 })
    expect(db().query("SELECT count(*) n FROM outbox WHERE kind='branch_disposal'").get()).toEqual({
      n: 0,
    })
    expect(existsSync(repository)).toBe(true)
  } finally {
    if (priorSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = priorSession
    if (priorPath === undefined) delete process.env.PATH
    else process.env.PATH = priorPath
    rmSync(bin, { recursive: true, force: true })
    removeGitRepository(repository)
  }
})
