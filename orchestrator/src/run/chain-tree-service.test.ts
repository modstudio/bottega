import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { missingCommitFixture } from '../../test/fixtures/missing-commit.ts'
import {
  addProject,
  git as fixtureGit,
  gitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { trackedTestResidue } from '../../test/residue.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { db, nowIso } from '../database/db.ts'
import { realpathOrSpelled } from '../git/checkout-identity.ts'
import { branchOf, git } from '../git/git-environment.ts'
import * as projectLock from '../project/project-lock.ts'
import { projectByName, upsertProject } from '../project/projects.ts'
import {
  continuationChainTree,
  cursorTreeAttachment,
  type PreparedChainTree,
  prepareChainTreeAttachment,
  relationToTip,
} from './chain-tree-service.ts'

test('a missing object cannot be reported as a diverged chain tree', () => {
  const fixture = missingCommitFixture('chain-tree-lineage-')
  try {
    expect(() => relationToTip(fixture.repo, fixture.head, fixture.missing)).toThrow(
      /git merge-base --is-ancestor[\s\S]*git fetch --all --prune/,
    )
  } finally {
    fixture.cleanup()
  }
})

import { cursorTreeAttribution } from './cursor-tree-adapter.ts'
import { claimRun } from './run-claim.ts'
import { runProjectAttribution } from './run-project-attribution.ts'
import { resolveWritingRetryWorkspace } from './run-retry-workspace.ts'

const trackResidue = trackedTestResidue()
const priorEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  priorEnv.CLAUDE_CODE_SESSION_ID = process.env.CLAUDE_CODE_SESSION_ID
  priorEnv.BOTTEGA_DEPTH = process.env.BOTTEGA_DEPTH
  priorEnv.BOTTEGA_EXEC_PATH = process.env.BOTTEGA_EXEC_PATH
  process.env.CLAUDE_CODE_SESSION_ID = 'chain-tree-service-test'
  delete process.env.BOTTEGA_DEPTH
  process.env.BOTTEGA_EXEC_PATH = '/usr/bin/true'
})
afterEach(() => {
  for (const [name, value] of Object.entries(priorEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

async function claimContinuationTree(input: {
  root: string
  turn: number
  projectName: string
  projectId: string
  callerCwd: string
  prepared: PreparedChainTree
}) {
  const reserved = addRun({
    agent: '(pending)',
    job: 'implement',
    status: 'running',
    session: 'chain-tree-service-test',
    repo: input.projectName,
    projectRecordId: input.projectId,
  })
  const prompt = 'continue in the selected tree'
  const claimed = await claimRun({
    opts: {
      job: 'implement',
      reserveId: reserved,
      transport: 'cli',
      resume: {
        kind: 'continue',
        parent: input.root,
        agent: 'codex',
        turn: input.turn,
        sessionId: null,
        worktree: input.prepared.worktree,
        recordedWorktreeOwnerRunId: input.prepared.ownerRunId,
      },
    },
    runsDir: dir,
    stamp: `chain-tree-claim-${reserved}`,
    name: 'codex',
    generatedSchema: null,
    originalPrompt: prompt,
    prompt,
    callerCwd: input.callerCwd,
    seed: undefined,
    writesJob: true,
    repoJob: true,
    runProjectName: input.projectName,
    ...runProjectAttribution(input.projectName),
    reason: 'test',
    vendorSession: 'vendor-session',
    pack: null,
    mcpRequest: undefined,
    transportName: 'cli',
    a: AGENTS.codex!,
    mcpConnection: null,
    mcpMode: null,
    declaredDeliverables: [],
    timeoutMinutes: undefined,
    timeoutMs: 60_000,
    forbidsRepo: false,
    reviewTarget: null,
    implicitReview: { branch: null, findings: false },
    coverageBase: null,
    readOnlyBase: null,
    deferredCwdMcpPlan: [],
    usingMcp: false,
    startedByUserId: null,
    replySchemaName: 'WORKER_SCHEMA',
    carriedContext: { questionIds: [], attachmentWarnings: [] },
    endpointKeySource: 'project',
    assertDispatchAllowed: () => {},
  })
  trackResidue(join(dir, claimed.claim.id))
  return claimed.claim.id
}

test('continue attaches an earlier detached chain tree and records it on the new turn', async () => {
  const repository = trackResidue(join(dir, `chain-tree-repo-${newRecordId()}`))
  const earlierTree = trackResidue(join(dir, `chain-tree-held-${newRecordId()}`))
  const missingLatestTree = join(dir, `chain-tree-gone-${newRecordId()}`)
  const branch = 'DEV-2644-chain-tree'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', earlierTree, branch], repository)
  const tip = git(['rev-parse', 'HEAD'], earlierTree)
  git(['switch', '--detach'], earlierTree)

  const projectId = newRecordId()
  upsertProject({ recordId: projectId, name: 'chain-tree-fixture', path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    session: 'chain-tree-service-test',
    repo: 'chain-tree-fixture',
    projectRecordId: projectId,
  })
  const latest = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    parent: root,
    turn: 2,
    session: 'chain-tree-service-test',
    repo: 'chain-tree-fixture',
    projectRecordId: projectId,
  })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(earlierTree, earlierTree, branch, tip, root)
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(missingLatestTree, missingLatestTree, branch, tip, latest)

  const prepared = prepareChainTreeAttachment({
    rootId: root,
    projectPath: repository,
    branch,
    branchTip: tip,
    retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
  })!
  const childId = await claimContinuationTree({
    root,
    turn: 3,
    projectName: 'chain-tree-fixture',
    projectId,
    callerCwd: earlierTree,
    prepared,
  })
  const child = db()
    .query('SELECT cwd,worktree,branch,base_commit FROM run WHERE record_id=?')
    .get(childId)

  expect(branchOf(earlierTree)).toBe(branch)
  expect(child).toMatchObject({
    cwd: earlierTree,
    worktree: earlierTree,
    branch,
    base_commit: tip,
  })
})

test('an older tree on the branch wins over a newer dirty detached chain tree', () => {
  const repository = trackResidue(join(dir, `chain-tree-order-repo-${newRecordId()}`))
  const olderTree = trackResidue(join(dir, `chain-tree-order-older-${newRecordId()}`))
  const newerTree = trackResidue(join(dir, `chain-tree-order-newer-${newRecordId()}`))
  const branch = 'DEV-2644-chain-tree-order'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', olderTree, branch], repository)
  git(['worktree', 'add', '-q', '--detach', newerTree, branch], repository)
  writeFileSync(join(newerTree, 'dirty.txt'), 'uncommitted\n')
  const tip = git(['rev-parse', 'HEAD'], olderTree)
  const projectId = newRecordId()
  const projectName = `chain-tree-order-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    repo: projectName,
    projectRecordId: projectId,
  })
  const latest = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    parent: root,
    turn: 2,
    repo: projectName,
    projectRecordId: projectId,
  })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git' WHERE record_id=?`,
    )
    .run(olderTree, olderTree, branch, tip, root)
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git' WHERE record_id=?`,
    )
    .run(newerTree, newerTree, branch, tip, latest)

  const prepared = prepareChainTreeAttachment({
    rootId: root,
    projectPath: repository,
    branch,
    branchTip: tip,
    retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
  })

  expect(prepared).toMatchObject({ ownerRunId: root, worktree: { path: olderTree, branch } })
  expect(branchOf(olderTree)).toBe(branch)
  expect(branchOf(newerTree)).toBeNull()
})

test('a tree outside the chain holding the branch blocks a detached chain tree', () => {
  const repository = trackResidue(join(dir, `chain-tree-outside-repo-${newRecordId()}`))
  const chainTree = trackResidue(join(dir, `chain-tree-outside-chain-${newRecordId()}`))
  const outsideTree = trackResidue(join(dir, `chain-tree-outside-holder-${newRecordId()}`))
  const branch = 'DEV-2644-outside-holder'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', outsideTree, branch], repository)
  git(['worktree', 'add', '-q', '--detach', chainTree, branch], repository)
  const tip = git(['rev-parse', 'HEAD'], chainTree)
  const root = addRun({ agent: 'codex', job: 'implement', status: 'failed' })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git' WHERE record_id=?`,
    )
    .run(chainTree, chainTree, branch, tip, root)

  expect(() =>
    prepareChainTreeAttachment({
      rootId: root,
      projectPath: repository,
      branch,
      branchTip: tip,
      retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
    }),
  ).toThrow(`release branch ${branch} from ${realpathOrSpelled(outsideTree)}`)
  expect(branchOf(chainTree)).toBeNull()
  expect(branchOf(outsideTree)).toBe(branch)
})

test('a later continue reuses and records the clean cursor tree from an earlier turn', async () => {
  const repository = trackResidue(join(dir, `cursor-tree-repo-${newRecordId()}`))
  const cursorTree = trackResidue(join(dir, `cursor-tree-held-${newRecordId()}`))
  const branch = 'DEV-2577-cursor-tree'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  writeFileSync(join(repository, '.gitignore'), '.orch-run\n')
  git(['add', 'tracked.txt', '.gitignore'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', cursorTree, branch], repository)
  const tip = git(['rev-parse', 'HEAD'], cursorTree)
  const projectId = newRecordId()
  const projectName = `cursor-tree-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const landingRun = addRun({ agent: 'harness', job: 'land', status: 'ok' })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    repo: projectName,
    projectRecordId: projectId,
  })
  writeFileSync(join(cursorTree, '.orch-run'), `${landingRun}\n${repository}\nsource: git\n`)
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(cursorTree, cursorTree, branch, tip, root)

  const attachment = cursorTreeAttachment({
    rootId: root,
    projectPath: repository,
    branch,
    branchTip: tip,
    cursorWorktree: cursorTree,
    cursorTreeAttribution,
    retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
  })

  expect(attachment).toMatchObject({
    plan: { action: 'attach-cursor-tree', branch, path: realpathOrSpelled(cursorTree) },
    tree: {
      ownerRunId: landingRun,
      worktree: { path: realpathOrSpelled(cursorTree), branch, base: tip, source: 'git' },
    },
  })
  const childId = await claimContinuationTree({
    root,
    turn: 2,
    projectName,
    projectId,
    callerCwd: repository,
    prepared: attachment!.tree,
  })
  expect(
    db()
      .query('SELECT cwd,worktree,branch,worktree_source FROM run WHERE record_id=?')
      .get(childId),
  ).toEqual({
    cwd: realpathOrSpelled(cursorTree),
    worktree: realpathOrSpelled(cursorTree),
    branch,
    worktree_source: 'git',
  })
})

test('a dirty cursor tree holding the branch is not attached', () => {
  const repository = trackResidue(join(dir, `dirty-cursor-tree-repo-${newRecordId()}`))
  const cursorTree = trackResidue(join(dir, `dirty-cursor-tree-held-${newRecordId()}`))
  const branch = 'DEV-2577-dirty-cursor-tree'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  writeFileSync(join(repository, '.gitignore'), '.orch-run\n')
  git(['add', 'tracked.txt', '.gitignore'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', cursorTree, branch], repository)
  const landingRun = addRun({ agent: 'harness', job: 'land', status: 'ok' })
  const root = addRun({ agent: 'codex', job: 'implement', status: 'failed' })
  writeFileSync(join(cursorTree, '.orch-run'), `${landingRun}\n${repository}\nsource: worktree\n`)
  writeFileSync(join(cursorTree, 'dirty.txt'), 'uncommitted\n')
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(cursorTree, cursorTree, branch, git(['rev-parse', 'HEAD'], cursorTree), root)

  expect(
    cursorTreeAttachment({
      rootId: root,
      projectPath: repository,
      branch,
      branchTip: git(['rev-parse', 'HEAD'], cursorTree),
      cursorWorktree: cursorTree,
      cursorTreeAttribution,
      retryCommand: `${PLATFORM_SLUG} run continue dirty-root`,
    }),
  ).toBeNull()
})

test('cursor attachment refuses when the selected tree becomes dirty before the locked recheck', () => {
  const repository = trackResidue(join(dir, `cursor-tree-race-repo-${newRecordId()}`))
  const cursorTree = trackResidue(join(dir, `cursor-tree-race-held-${newRecordId()}`))
  const branch = 'DEV-2577-cursor-tree-race'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  writeFileSync(join(repository, '.gitignore'), '.orch-run\n')
  git(['add', 'tracked.txt', '.gitignore'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', cursorTree, branch], repository)
  const root = addRun({ agent: 'codex', job: 'implement', status: 'failed' })
  const landingRun = addRun({ agent: 'harness', job: 'land', status: 'ok' })
  writeFileSync(join(cursorTree, '.orch-run'), `${landingRun}\n${repository}\nsource: git\n`)
  const originalLease = projectLock.withWorktreeLease
  const lease = spyOn(projectLock, 'withWorktreeLease').mockImplementation(((
    repoRoot,
    worktreePath,
    identity,
    action,
    timeoutMs,
  ) => {
    writeFileSync(join(cursorTree, 'dirty-after-selection.txt'), 'uncommitted\n')
    return originalLease(repoRoot, worktreePath, identity, action, timeoutMs)
  }) as typeof projectLock.withWorktreeLease)

  try {
    expect(() =>
      cursorTreeAttachment({
        rootId: root,
        projectPath: repository,
        branch,
        branchTip: git(['rev-parse', 'HEAD'], cursorTree),
        cursorWorktree: cursorTree,
        cursorTreeAttribution,
        retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
      }),
    ).toThrow(
      `run ${root} cursor tree selection changed while attachment waited; ` +
        `then retry ${PLATFORM_SLUG} run continue ${root}`,
    )
  } finally {
    lease.mockRestore()
  }
})

test("the latest turn's dirty tree on the branch remains attachable", () => {
  const repository = trackResidue(join(dir, `chain-tree-dirty-repo-${newRecordId()}`))
  const tree = trackResidue(join(dir, `chain-tree-dirty-held-${newRecordId()}`))
  const branch = 'DEV-2644-dirty-tree'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', tree, branch], repository)
  writeFileSync(join(tree, 'dirty.txt'), 'uncommitted\n')
  const tip = git(['rev-parse', 'HEAD'], tree)
  const root = addRun({ agent: 'codex', job: 'implement', status: 'failed' })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(tree, tree, branch, tip, root)

  const prepared = prepareChainTreeAttachment({
    rootId: root,
    projectPath: repository,
    branch,
    branchTip: tip,
    retryCommand: `${PLATFORM_SLUG} run continue ${root}`,
  })

  expect(prepared).toMatchObject({ ownerRunId: root, worktree: { path: tree, branch } })
})

test('retry refuses a live latest turn on its own recorded tree', async () => {
  const repository = trackResidue(join(dir, `chain-tree-live-retry-repo-${newRecordId()}`))
  const tree = trackResidue(join(dir, `chain-tree-live-retry-held-${newRecordId()}`))
  const branch = 'DEV-2644-live-retry'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', tree, branch], repository)
  const tip = git(['rev-parse', 'HEAD'], tree)

  const projectId = newRecordId()
  const projectName = `chain-tree-live-retry-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'running',
    session: 'chain-tree-service-test',
    repo: projectName,
    projectRecordId: projectId,
  })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git',pid=?
        WHERE record_id=?`,
    )
    .run(tree, tree, branch, tip, process.pid, root)

  await expect(
    resolveWritingRetryWorkspace({
      id: root,
      rootId: root,
      job: 'implement',
      launchKey: 'DEV-2644',
      repo: projectName,
      projectId,
      branchKept: branch,
      branchKeptTip: tip,
      strandedRecordOnly: false,
    }),
  ).rejects.toThrow(
    `run ${root} still has a live owner on worktree ${tree}; ` +
      `wait for or stop it, then retry ${PLATFORM_SLUG} run retry ${root}`,
  )
})
test("retry records the live branch tip as an attached tree's base", async () => {
  const repository = trackResidue(join(dir, `chain-tree-retry-base-repo-${newRecordId()}`))
  const tree = trackResidue(join(dir, `chain-tree-retry-base-held-${newRecordId()}`))
  const branch = 'DEV-2644-retry-base'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  const recordedBase = git(['rev-parse', 'HEAD'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', tree, branch], repository)
  writeFileSync(join(tree, 'tracked.txt'), 'advanced\n')
  git(['commit', '-qam', 'advance branch'], tree)
  const liveTip = git(['rev-parse', 'HEAD'], tree)

  const projectId = newRecordId()
  const projectName = `chain-tree-retry-base-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    session: 'chain-tree-service-test',
    repo: projectName,
    projectRecordId: projectId,
  })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git'
        WHERE record_id=?`,
    )
    .run(tree, tree, branch, recordedBase, root)

  const workspace = await resolveWritingRetryWorkspace({
    id: root,
    rootId: root,
    job: 'implement',
    launchKey: 'DEV-2644',
    repo: projectName,
    projectId,
    branchKept: branch,
    branchKeptTip: recordedBase,
    strandedRecordOnly: false,
  })

  expect(workspace.worktree).toMatchObject({ path: tree, base: liveTip })
})

test('a non-writing continuation does not switch a detached chain tree', async () => {
  const repository = trackResidue(join(dir, `chain-tree-reader-repo-${newRecordId()}`))
  const tree = trackResidue(join(dir, `chain-tree-reader-held-${newRecordId()}`))
  const branch = 'DEV-2644-reader'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  git(['worktree', 'add', '-q', tree, branch], repository)
  const tip = git(['rev-parse', 'HEAD'], tree)
  git(['switch', '--detach'], tree)

  const projectId = newRecordId()
  const projectName = `chain-tree-reader-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'file-question',
    status: 'failed',
    session: 'chain-tree-service-test',
    repo: projectName,
    projectRecordId: projectId,
  })
  db()
    .query('UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=? WHERE record_id=?')
    .run(tree, tree, branch, tip, root)

  const result = await continuationChainTree({
    rootId: root,
    rootBranch: branch,
    rootBranchTip: tip,
    latest: { record_id: root, branch },
    project: projectByName(projectName),
    writesRepo: false,
  })

  expect(result.attachedTree).toBeNull()
  expect(branchOf(tree)).toBeNull()
})

test('a writing continuation refuses leaked database state before recreating a missing tree', async () => {
  const repository = trackResidue(join(dir, `chain-tree-missing-repo-${newRecordId()}`))
  const missingTree = join(dir, `chain-tree-missing-${newRecordId()}`)
  const branch = 'DEV-2644-missing-tree'
  mkdirSync(repository)
  git(['init', '-b', 'main'], repository)
  git(['config', 'user.email', 'fixture@example.test'], repository)
  git(['config', 'user.name', 'Fixture'], repository)
  writeFileSync(join(repository, 'tracked.txt'), 'base\n')
  git(['add', 'tracked.txt'], repository)
  git(['commit', '-qm', 'base'], repository)
  git(['branch', branch], repository)
  const tip = git(['rev-parse', branch], repository)
  const projectId = newRecordId()
  const projectName = `chain-tree-missing-${newRecordId()}`
  upsertProject({ recordId: projectId, name: projectName, path: repository })
  const root = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'failed',
    repo: projectName,
    projectRecordId: projectId,
  })
  db()
    .query(
      `UPDATE run SET cwd=?,worktree=?,branch=?,base_commit=?,worktree_source='git' WHERE record_id=?`,
    )
    .run(missingTree, missingTree, branch, tip, root)
  db()
    .query(
      `INSERT INTO resource_claim
     (record_id,root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at)
     VALUES (?,?,?,'database','postgres:stopal_orch_3','retained',?)`,
    )
    .run(newRecordId(), root, root, nowIso())

  await expect(
    continuationChainTree({
      rootId: root,
      rootBranch: branch,
      rootBranchTip: tip,
      latest: { record_id: root, branch },
      project: projectByName(projectName),
      writesRepo: true,
    }),
  ).rejects.toThrow(
    `cannot recreate its missing tree because it still holds database stopal_orch_3 ` +
      `(owning turn ${root}, resource_claim state retained)`,
  )
})

test.each(['recipe', 'create and recipe', 'create'] as const)(
  'continue and retry handle a pushed branch with lifecycle %s',
  async (lifecycle) => {
    const repository = trackResidue(gitRepository('chain-resume-origin'))
    const origin = trackResidue(mkdtempSync(join(tmpdir(), 'chain-resume-remote-')))
    const branch = 'DEV-3073-chain'
    const recorded = git(['rev-parse', 'HEAD'], repository)
    fixtureGit(repository, 'commit', '--allow-empty', '-qm', 'advance')
    const pushed = git(['rev-parse', 'HEAD'], repository)
    fixtureGit(repository, 'clone', '--bare', '--shared', repository, origin)
    fixtureGit(origin, 'branch', branch, pushed)
    fixtureGit(repository, 'remote', 'add', 'origin', origin)
    const projectName = `chain-resume-${newRecordId()}`
    const projectId = addProject(projectName, repository)
    const root = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'failed',
      repo: projectName,
      projectRecordId: projectId,
    })
    db()
      .query('UPDATE run SET cwd=?,branch=?,branch_kept_tip=? WHERE record_id=?')
      .run(repository, branch, recorded, root)
    const worktree = {
      ...(lifecycle !== 'recipe' ? { create: 'true' } : {}),
      ...(lifecycle !== 'create' ? { recipe: {} } : {}),
    }
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', worktree }), projectId)
    const retry = () =>
      resolveWritingRetryWorkspace({
        id: root,
        rootId: root,
        job: 'implement',
        launchKey: 'DEV-3073',
        repo: projectName,
        projectId,
        branchKept: branch,
        branchKeptTip: recorded,
        strandedRecordOnly: false,
      })
    if (lifecycle === 'recipe') {
      expect((await retry()).treePlan).toMatchObject({ action: 'recreate-on-branch', tip: pushed })
    } else {
      const refs = git(['show-ref'], repository)
      await expect(retry()).rejects.toThrow(
        'its command-template lifecycle cannot open an existing branch',
      )
      expect(git(['show-ref'], repository)).toBe(refs)
    }
    const result = await continuationChainTree({
      rootId: root,
      rootBranch: branch,
      rootBranchTip: recorded,
      latest: { record_id: root, branch },
      project: projectByName(projectName),
      writesRepo: true,
    })
    expect(result.plan).toMatchObject({
      action: lifecycle === 'recipe' ? 'recreate-on-branch' : 'recreate-then-restore',
      tip: pushed,
    })
  },
)

test.each(['recorded', 'pushed'] as const)(
  'retry accepts the %s branch recovery command',
  async (choice) => {
    const repository = trackResidue(gitRepository('retry-diverged'))
    const origin = trackResidue(mkdtempSync(join(tmpdir(), 'retry-diverged-remote-')))
    const branch = 'DEV-3073-retry'
    const common = git(['rev-parse', 'HEAD'], repository)
    fixtureGit(
      repository,
      '-c',
      'alias.fixture=!GIT_COMMITTER_DATE=2003-01-01T00:00:00Z git commit --allow-empty -qm recorded',
      'fixture',
    )
    const recorded = git(['rev-parse', 'HEAD'], repository)
    git(['reset', '--hard', common], repository)
    fixtureGit(
      repository,
      '-c',
      'alias.fixture=!GIT_COMMITTER_DATE=2002-01-01T00:00:00Z git commit --allow-empty -qm pushed',
      'fixture',
    )
    const pushed = git(['rev-parse', 'HEAD'], repository)
    fixtureGit(repository, 'clone', '--bare', '--shared', repository, origin)
    fixtureGit(origin, 'branch', branch, pushed)
    fixtureGit(repository, 'remote', 'add', 'origin', origin)
    const projectName = `retry-diverged-${newRecordId()}`
    const projectId = addProject(projectName, repository)
    const root = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'failed',
      repo: projectName,
      projectRecordId: projectId,
    })
    const resolve = () =>
      resolveWritingRetryWorkspace({
        id: root,
        rootId: root,
        job: 'implement',
        launchKey: 'DEV-3073',
        repo: projectName,
        projectId,
        branchKept: branch,
        branchKeptTip: recorded,
        strandedRecordOnly: false,
      })
    const expected = choice === 'recorded' ? recorded : pushed
    await expect(resolve()).rejects.toThrow(`git branch ${branch} ${expected}`)
    git(['branch', branch, expected], repository)
    expect((await resolve()).commit).toBe(expected)
  },
)
