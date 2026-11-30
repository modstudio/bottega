import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { BranchPruneKeptReason } from '../branch/branch-state.ts'
import { db } from '../database/db.ts'
import type { HookTreeRemovalResult } from '../hook-tree/tree.ts'
import { runArtifactsDir, runScratchDir } from '../run/run-artifacts.ts'
import {
  formatShipCleanup,
  type ShipCleanupDependencies,
  type ShipCleanupReport,
  shipCleanup,
} from './ship-cleanup.ts'

const observeOpenTask: ShipCleanupDependencies['observeTaskStatus'] = async () => ({
  raw: 'in progress',
  category: 'moving',
  lastSeen: null,
  verified: true,
  detail: 'in progress',
})

test('ship cleanup output names each released tree and where to deploy from', async () => {
  const report: ShipCleanupReport = {
    project: 'ship-fixture',
    branch: 'DEV-1836-c1',
    landingBranch: 'main',
    mainCheckoutPath: '/projects/ship-fixture',
    freed: { artifacts: 0, scratch: 0, worktrees: 10 },
    removed: {
      artifacts: [],
      scratch: [],
      worktrees: ['/trees/released'],
      branches: [],
    },
    absentWorktrees: [],
    clearedCursorClaims: [
      `open workflow cursor 1207 (ship-task, ${PLATFORM_SLUG}) worktree claim was cleared`,
    ],
    reclaimed: { processes: [], compose: [] },
    gone: [],
    kept: [],
    errors: [],
    verdict: { clean: true, residue: [] },
  }

  const output = formatShipCleanup(report)
  expect(output).toContain('released tree: /trees/released')
  expect(output).toContain(
    `open workflow cursor 1207 (ship-task, ${PLATFORM_SLUG}) worktree claim was cleared`,
  )
  expect(output).toContain(
    `deploy from: the landing branch main — pull it in the main checkout /projects/ship-fixture, or run ${PLATFORM_SLUG} tree create --name deploy-main --base origin/main`,
  )
  const outputWithoutDeclaredTrunk = formatShipCleanup({ ...report, landingBranch: null })
  expect(outputWithoutDeclaredTrunk).toContain(
    'deploy from: the merged landing branch — the register declares none (settings.trunk); pull it in the main checkout /projects/ship-fixture once it is declared',
  )
  expect(outputWithoutDeclaredTrunk).not.toContain('undefined')
  expect(
    formatShipCleanup({
      ...report,
      removed: { ...report.removed, worktrees: [] },
    }),
  ).not.toContain('deploy from:')
})

test('ship cleanup output names an absent tree without a deploy-from instruction', async () => {
  const report: ShipCleanupReport = {
    project: 'ship-fixture',
    branch: 'DEV-1836-c1',
    landingBranch: 'main',
    mainCheckoutPath: '/projects/ship-fixture',
    freed: { artifacts: 0, scratch: 0, worktrees: 0 },
    removed: { artifacts: [], scratch: [], worktrees: [], branches: [] },
    absentWorktrees: ['/trees/absent'],
    reclaimed: { processes: [], compose: [] },
    gone: [],
    kept: [],
    errors: [],
    verdict: { clean: true, residue: [] },
  }

  const output = formatShipCleanup(report)
  expect(output).toContain('already absent tree: /trees/absent')
  expect(output).not.toContain('deploy from:')
})

test('ship cleanup reports a caller-group process hold as informational', () => {
  const report: ShipCleanupReport = {
    project: 'ship-fixture',
    branch: 'DEV-1565-c1',
    landingBranch: 'main',
    mainCheckoutPath: '/projects/ship-fixture',
    freed: { artifacts: 0, scratch: 0, worktrees: 0 },
    removed: { artifacts: [], scratch: [], worktrees: [], branches: [] },
    absentWorktrees: [],
    reclaimed: { processes: [], compose: [] },
    gone: [],
    kept: [
      {
        item: 'run 42 worktree',
        reason: 'process cwd hold',
        reasonKind: 'cleanup-failure',
        owner: 'caller-process-group',
        callerGroupHolderPids: [101, 102],
      },
    ],
    errors: [],
    verdict: { clean: true, residue: [] },
  }

  expect(formatShipCleanup(report)).toContain(
    `information: kept run 42 worktree: tree is kept, held only by this command's own processes (pids 101, 102), and ${PLATFORM_SLUG} machine sweep releases it`,
  )
})

function addProject(): string {
  const recordId = newRecordId()
  db()
    .query('INSERT INTO project (record_id,name,path,stack,settings) VALUES (?,?,?,?,?)')
    .run(recordId, 'ship-fixture', '/fixture', 'bun', JSON.stringify({ trunk: 'main' }))
  return recordId
}

function addLanding(project: string): void {
  db()
    .query(
      `INSERT INTO branch_landing_record
       (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      newRecordId(),
      'ship-fixture',
      project,
      'DEV-1392-c3',
      'tip',
      1392,
      'merge',
      '2026-10-18T01:00:00Z',
      '2026-10-18T01:00:01Z',
    )
}

function addRun(
  project: string,
  input: {
    job?: string
    status?: string
    branch?: string | null
    mintedBranch?: string | null
    key?: string | null
    parent?: string | null
    worktree?: string | null
    judged?: boolean
    failureKind?: string | null
    startedAt?: string
  } = {},
): string {
  const row = db()
    .query(
      `INSERT INTO run
        (record_id,number,started_at,agent,job,project_record_id,prompt_sha,prompt_bytes,prompt_head,status,
         branch,minted_branch,launch_key,parent_run_record_id,worktree,failure_kind)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),?,?,?,?,?,1,'prompt',?,?,?,?,?,?,?) RETURNING record_id AS id`,
    )
    .get(
      newRecordId(),
      input.startedAt ?? '2026-10-18T00:00:00Z',
      'codex',
      input.job ?? 'implement',
      project,
      'sha',
      input.status ?? 'ok',
      input.branch === undefined ? 'DEV-1392-c3' : input.branch,
      input.mintedBranch ?? null,
      input.key === undefined ? 'DEV-1392' : input.key,
      input.parent ?? null,
      input.worktree ?? null,
      input.failureKind ?? null,
    ) as { id: string }
  if (input.judged) {
    db()
      .query(
        `INSERT INTO score (record_id,run_record_id,delivery,quality,fidelity,scored_at)
         VALUES (?,?,'full','right','faithful','2026-10-18T01:00:00Z')`,
      )
      .run(newRecordId(), row.id)
  }
  return row.id
}

test('ship cleanup gathers branch facts and applies only the pure decision', async () => {
  const project = addProject()
  addLanding(project)
  const root = addRun(project, {
    branch: 'DEV-1392-c2',
    judged: true,
    worktree: '/trees/root',
  })
  const turn = addRun(project, { parent: root })
  const lens = addRun(project, { job: 'review-lens', judged: true, worktree: '/trees/lens' })
  const unscored = addRun(project, {
    worktree: '/trees/unscored',
    failureKind: 'unevidenced',
  })
  const unservedRoot = addRun(project, {
    worktree: '/trees/unserved-root',
    failureKind: 'truncated',
  })
  const unservedTurn = addRun(project, {
    parent: unservedRoot,
    worktree: '/trees/unserved-root',
    failureKind: 'billing',
  })
  const live = addRun(project, { status: 'running', worktree: '/trees/live' })
  const sibling = addRun(project, {
    branch: 'DEV-1392-c2',
    judged: true,
    worktree: '/trees/sibling',
  })
  const keyless = addRun(project, { key: null, judged: true, worktree: '/trees/keyless' })
  const landing = addRun(project, {
    job: 'landing-tree',
    judged: true,
    worktree: '/trees/landing',
  })
  const later = addRun(project, {
    startedAt: '2026-10-18T02:00:00Z',
    judged: true,
    worktree: '/trees/later',
  })
  const archiveRoot = mkdtempSync(join(tmpdir(), 'ship-cleanup-archive-'))
  const lensArchive = join(archiveRoot, 'lens')
  const lensPointer = join(runArtifactsDir(lens), 'reader-clone-archive.json')
  mkdirSync(runScratchDir(lens), { recursive: true })
  writeFileSync(join(runScratchDir(lens), 'scratch.txt'), 'scratch')
  const removed = new Set<string>()
  const removedLandingTrees: string[] = []
  const closed: string[] = []
  const pruned: string[][] = []
  const dependencies: ShipCleanupDependencies = {
    observeTaskStatus: observeOpenTask,
    observeBranchRef: () => ({ outcome: 'present' }),
    landingState: () => ({
      state: 'landed',
      landedBy: { type: 'patch-equivalent', form: 'squash' },
    }),
    closeOut: (id) => {
      closed.push(id)
      if (id === lens) {
        mkdirSync(lensArchive, { recursive: true })
        writeFileSync(join(lensArchive, 'clone.txt'), 'clone')
        mkdirSync(runArtifactsDir(lens), { recursive: true })
        writeFileSync(lensPointer, `${JSON.stringify({ path: lensArchive })}\n`)
      }
      return { outcome: 'released', detail: 'released' }
    },
    prune: (name, branch) => {
      pruned.push([name, branch])
      return { deleted: [branch], kept: [], errors: [] }
    },
    measure: (paths) => ({
      bytes: paths.filter((path) => !removed.has(path)).length * 10,
      errors: [],
      stoppedAtLimit: false,
    }),
    remove: (path) => {
      removed.add(path)
      rmSync(path, { recursive: true, force: true })
    },
    reclaimProcesses: (paths) => ({
      reclaimed: paths.map((path) => `stopped ${path}`),
      kept: [],
      errors: [],
    }),
    reclaimCompose: (trees) => ({
      removed: trees.map(({ path }) => `stack:${path}`),
      kept: [],
      errors: [],
    }),
    readerCloneArchive: (id) => {
      if (id !== lens || !existsSync(lensPointer)) return null
      return (JSON.parse(readFileSync(lensPointer, 'utf8')) as { path: string }).path
    },
    runsFromTree: () => false,
    removeLandingTree: () => {
      removedLandingTrees.push('/trees/landing')
      removed.add('/trees/landing')
      return { outcome: 'released' }
    },
  }

  const report = await shipCleanup('DEV-1392-c3', {
    project: 'ship-fixture',
    confirmedLanded: true,
    database: db(),
    dependencies,
  })
  const numberOf = (recordId: string): number =>
    (db().query('SELECT number FROM run WHERE record_id=?').get(recordId) as { number: number })
      .number

  expect(report.landingBranch).toBe('main')
  expect(report.mainCheckoutPath).toBe('/fixture')
  expect(report.removed.artifacts).toEqual([root, turn, lens, unservedTurn, landing])
  expect(report.removed.scratch).toEqual([root, turn, lens, unservedTurn, landing])
  expect(closed).toEqual([root, lens, unscored, unservedRoot])
  expect(removedLandingTrees).toEqual(['/trees/landing'])
  expect(closed).not.toContain(live)
  expect(closed).not.toContain(sibling)
  expect(closed).not.toContain(keyless)
  expect(closed).not.toContain(later)
  expect(report.kept).toContainEqual({
    item: `run ${numberOf(unscored)} artifacts and scratch`,
    reason: 'run has no recorded verdict',
    reasonKind: 'unjudged-run',
    owner: 'other',
    remedy: `${PLATFORM_SLUG} score ${numberOf(unscored)} none --void --note "<why>"\nrefusal: evidence.unjudged-run-owner-expired`,
  })
  expect(report.kept).toContainEqual({
    item: `run ${numberOf(unservedRoot)} artifacts and scratch`,
    reason: 'run has no recorded verdict',
    reasonKind: 'unjudged-run',
    owner: 'other',
    remedy: `${PLATFORM_SLUG} score ${numberOf(unservedRoot)} none --void --note "<why>"\nrefusal: evidence.unjudged-run-owner-expired`,
  })
  expect(report.kept.map((item) => item.item)).not.toContain(
    `run ${numberOf(unservedTurn)} artifacts and scratch`,
  )
  expect(report.kept).toContainEqual({
    item: `run ${numberOf(live)} artifacts and scratch and worktree`,
    reason: 'run is live (running)',
    reasonKind: 'live-run',
    owner: 'other',
  })
  expect(pruned).toEqual([['ship-fixture', 'DEV-1392-c3']])
  expect(report.reclaimed.processes).toEqual([
    'stopped /trees/root',
    'stopped /trees/lens',
    'stopped /trees/unscored',
    'stopped /trees/unserved-root',
    'stopped /trees/landing',
  ])
  expect(report.reclaimed.compose).toEqual([
    'stack:/trees/root',
    'stack:/trees/lens',
    'stack:/trees/unscored',
    'stack:/trees/unserved-root',
    'stack:/trees/landing',
  ])
  expect(formatShipCleanup(report)).toContain('reclaimed process: stopped /trees/root')
  expect(formatShipCleanup(report)).toContain('reclaimed Compose resource: stack:/trees/landing')
  expect(existsSync(runArtifactsDir(lens))).toBe(false)
  expect(existsSync(runScratchDir(lens))).toBe(false)
  expect(existsSync(lensArchive)).toBe(false)
  rmSync(archiveRoot, { recursive: true, force: true })
})

test('ship cleanup refuses a landed classification without a recorded landing time', async () => {
  addProject()
  const unavailable = (): never => {
    throw new Error('cleanup should not start')
  }
  const dependencies: ShipCleanupDependencies = {
    observeTaskStatus: observeOpenTask,
    observeBranchRef: () => ({ outcome: 'present' }),
    landingState: () => ({
      state: 'landed',
      landedBy: { type: 'patch-equivalent', form: 'squash' },
    }),
    closeOut: unavailable,
    prune: unavailable,
    measure: unavailable,
    readerCloneArchive: unavailable,
    runsFromTree: () => false,
    removeLandingTree: unavailable,
    remove: unavailable,
    reclaimProcesses: unavailable,
    reclaimCompose: unavailable,
  }

  expect(
    async () =>
      await shipCleanup('DEV-1392-c3', {
        project: 'ship-fixture',
        database: db(),
        dependencies,
      }),
  ).toThrow(
    `refusing ship cleanup: branch DEV-1392-c3 has no recorded landing time; cleared by: ${PLATFORM_SLUG} tree branch landed DEV-1392-c3 --pr <number>`,
  )
})

test('ship cleanup reports an unproved recorded branch with no ref as already gone', async () => {
  const project = addProject()
  addLanding(project)
  const gone = 'DEV-1392-old'
  addRun(project, { mintedBranch: 'DEV-1392-c3', judged: true })
  addRun(project, { branch: gone, mintedBranch: gone, judged: true })
  const pruned: string[] = []
  const dependencies: ShipCleanupDependencies = {
    observeTaskStatus: observeOpenTask,
    observeBranchRef: (_path, branch) => ({
      outcome: branch === gone ? 'absent' : 'present',
    }),
    landingState: () => ({ state: 'unlanded' }),
    closeOut: () => ({ outcome: 'released', detail: 'released' }),
    prune: (_project, branch) => {
      pruned.push(branch)
      return { deleted: [branch], kept: [], errors: [] }
    },
    measure: () => ({ bytes: 0, errors: [], stoppedAtLimit: false }),
    readerCloneArchive: () => null,
    runsFromTree: () => false,
    removeLandingTree: () => ({ outcome: 'released' }),
    remove: () => {},
    reclaimProcesses: () => ({ reclaimed: [], kept: [], errors: [] }),
    reclaimCompose: () => ({ removed: [], kept: [], errors: [] }),
  }

  const report = await shipCleanup('DEV-1392-c3', {
    project: 'ship-fixture',
    confirmedLanded: true,
    database: db(),
    dependencies,
  })

  expect(report.gone).toEqual([gone])
  expect(report.kept).toEqual([])
  expect(pruned).toEqual(['DEV-1392-c3'])
  expect(formatShipCleanup(report)).toContain(`already gone: ${gone}`)
  expect(formatShipCleanup(report)).toContain('kept: none')
})

test('ship cleanup rerun after the branch is gone stays clean', async () => {
  const project = addProject()
  addLanding(project)
  let branchPresent = true
  const dependencies: ShipCleanupDependencies = {
    observeTaskStatus: observeOpenTask,
    observeBranchRef: () => ({ outcome: branchPresent ? 'present' : 'absent' }),
    landingState: () => ({ state: 'unlanded' }),
    closeOut: () => ({ outcome: 'absent', detail: 'already absent' }),
    prune: (_project, branch) => {
      if (!branchPresent) return { deleted: [], kept: [], errors: [] }
      branchPresent = false
      return { deleted: [branch], kept: [], errors: [] }
    },
    measure: () => ({ bytes: 0, errors: [], stoppedAtLimit: false }),
    readerCloneArchive: () => null,
    runsFromTree: () => false,
    removeLandingTree: () => ({ outcome: 'absent' }),
    remove: () => {},
    reclaimProcesses: () => ({ reclaimed: [], kept: [], errors: [] }),
    reclaimCompose: () => ({ removed: [], kept: [], errors: [] }),
  }

  await shipCleanup('DEV-1392-c3', {
    project: 'ship-fixture',
    confirmedLanded: true,
    database: db(),
    dependencies,
  })
  const rerun = await shipCleanup('DEV-1392-c3', {
    project: 'ship-fixture',
    confirmedLanded: true,
    database: db(),
    dependencies,
  })
  expect(rerun.verdict.clean).toBe(true)
  expect(rerun.removed.branches).toEqual([])
  expect(rerun.reclaimed).toEqual({ processes: [], compose: [] })
  expect(rerun.kept).toEqual([])
  expect(rerun.errors).toEqual([])
  expect(formatShipCleanup(rerun)).toContain('kept: none')
})

async function landingTreeCleanup(input: {
  removal?: HookTreeRemovalResult
  closeOutResult?: {
    outcome: string
    detail: string
    cursorCleanupFailure?: string
    cursorCleanupRemedy?: string
  }
  runsFromTree?: boolean
  pruneKept?: {
    branch: string
    reason: BranchPruneKeptReason
    holdingPath?: string | null
  }[]
  siblingBranch?: { branch: string; worktree: string }
  siblingState?: 'superseded' | 'unlanded'
  taskCategory?: 'moving' | 'done'
}): Promise<{
  report: Awaited<ReturnType<typeof shipCleanup>>
  landingTree: string
  removedTrees: string[]
  closed: string[]
}> {
  const project = addProject()
  addLanding(project)
  const landingTree = '/trees/landing'
  addRun(project, {
    job: 'landing-tree',
    judged: true,
    worktree: landingTree,
  })
  if (input.siblingBranch) {
    addRun(project, {
      branch: input.siblingBranch.branch,
      mintedBranch: input.siblingBranch.branch,
      judged: true,
      worktree: input.siblingBranch.worktree,
    })
  }
  const removedTrees: string[] = []
  const closed: string[] = []
  const dependencies: ShipCleanupDependencies = {
    observeTaskStatus: async () => ({
      raw: input.taskCategory ?? 'moving',
      category: input.taskCategory ?? 'moving',
      lastSeen: null,
      verified: true,
      detail: input.taskCategory ?? 'moving',
    }),
    observeBranchRef: () => ({ outcome: 'present' }),
    landingState: (_project, branch) =>
      branch === input.siblingBranch?.branch && input.siblingState
        ? { state: input.siblingState }
        : {
            state: 'landed',
            landedBy: { type: 'patch-equivalent', form: 'squash' },
          },
    closeOut: (id) => {
      closed.push(id)
      return input.closeOutResult ?? { outcome: 'released', detail: 'released' }
    },
    prune: (_project, branch) => ({
      deleted: [],
      kept: (input.pruneKept ?? []).filter((item) => item.branch === branch),
      errors: [],
    }),
    measure: () => ({ bytes: 0, errors: [], stoppedAtLimit: false }),
    readerCloneArchive: () => null,
    runsFromTree: () => input.runsFromTree ?? false,
    removeLandingTree: () => {
      const removal = input.removal ?? { outcome: 'released' }
      if (removal.outcome === 'released') removedTrees.push(landingTree)
      return removal
    },
    remove: () => {},
    reclaimProcesses: () => ({ reclaimed: [], kept: [], errors: [] }),
    reclaimCompose: () => ({ removed: [], kept: [], errors: [] }),
  }
  return {
    report: await shipCleanup('DEV-1392-c3', {
      cwd: landingTree,
      project: 'ship-fixture',
      confirmedLanded: true,
      database: db(),
      dependencies,
    }),
    landingTree,
    removedTrees,
    closed,
  }
}

test.each([
  ['moving', true, 'task-sibling'],
  ['done', false, 'other'],
] as const)(
  'ship cleanup wires a superseded sibling through a %s task observation',
  async (taskCategory, clean, owner) => {
    const sibling = 'DEV-1392-c2'
    const result = await landingTreeCleanup({
      siblingBranch: { branch: sibling, worktree: '/trees/sibling' },
      siblingState: 'superseded',
      taskCategory,
    })
    const item = expect.objectContaining({
      item: `branch ${sibling}`,
      reason: 'superseded',
      owner,
    })

    expect(result.report.kept).toContainEqual(item)
    expect(result.report.removed.branches).not.toContain(sibling)
    expect(result.report.verdict.clean).toBe(clean)
    if (clean) {
      expect(result.report.verdict.residue).toEqual([])
      expect(formatShipCleanup(result.report)).toContain(`reported: branch ${sibling}: superseded`)
    } else {
      expect(result.report.verdict.residue).toContainEqual(item)
    }
  },
)

test('ship cleanup keeps its current landing tree and checked-out branch without failure', async () => {
  const result = await landingTreeCleanup({
    runsFromTree: true,
    pruneKept: [{ branch: 'DEV-1392-c3', reason: 'checked-out', holdingPath: '/trees/landing' }],
  })
  const remedy =
    `${PLATFORM_SLUG} tree remove ${result.landingTree}, then ` +
    `${PLATFORM_SLUG} tree ship-cleanup DEV-1392-c3`

  expect(result.removedTrees).toEqual([])
  expect(result.report.kept).toContainEqual({
    item: expect.stringMatching(/^run \d+ worktree$/),
    reason: 'the command runs from this tree',
    reasonKind: 'command-tree',
    owner: 'caller-landing-tree',
    remedy,
  })
  expect(result.report.kept).toContainEqual({
    item: 'branch DEV-1392-c3',
    reason: 'checked-out',
    reasonKind: 'safety-hold',
    owner: 'caller-landing-tree',
    remedy,
  })
  expect(result.report.errors).toEqual([])
})

test('ship cleanup reports a sibling branch checked out in another tree as residue', async () => {
  const siblingTree = '/trees/sibling'
  const result = await landingTreeCleanup({
    runsFromTree: true,
    siblingBranch: { branch: 'DEV-1392-c2', worktree: siblingTree },
    pruneKept: [
      { branch: 'DEV-1392-c3', reason: 'checked-out', holdingPath: '/trees/landing' },
      { branch: 'DEV-1392-c2', reason: 'checked-out', holdingPath: siblingTree },
    ],
  })

  expect(result.report.verdict).toMatchObject({
    clean: false,
    reason: 'unexpected-kept-item',
    residue: [
      {
        item: 'branch DEV-1392-c2',
        reason: 'checked-out',
        owner: 'other',
      },
    ],
  })
  expect(result.report.kept).toContainEqual(
    expect.objectContaining({
      item: 'branch DEV-1392-c3',
      owner: 'caller-landing-tree',
    }),
  )
})

test('ship cleanup keeps a dirty landing tree and names its dirty paths', async () => {
  const result = await landingTreeCleanup({
    removal: {
      outcome: 'kept',
      reason: 'landing tree held by its invoking session: tree is dirty: tracked.ts, new file.ts',
    },
  })

  expect(result.removedTrees).toEqual([])
  expect(result.report.kept).toContainEqual({
    item: expect.stringMatching(/^run \d+ worktree$/),
    reason: 'landing tree held by its invoking session: tree is dirty: tracked.ts, new file.ts',
    reasonKind: 'safety-hold',
    owner: 'other',
    remedy:
      `${PLATFORM_SLUG} tree remove ${result.landingTree}, then ` +
      `${PLATFORM_SLUG} tree ship-cleanup DEV-1392-c3`,
  })
  expect(result.report.errors).toEqual([])
})

test('ship cleanup treats a landing tree held only by caller-group processes as clean', async () => {
  const result = await landingTreeCleanup({
    removal: {
      outcome: 'kept',
      reason: 'process cwd hold',
      callerGroupHolderPids: [101, 102],
    },
  })

  expect(result.report.verdict).toEqual({ clean: true, residue: [] })
  expect(result.report.kept).toContainEqual({
    item: expect.stringMatching(/^run \d+ worktree$/),
    reason: 'process cwd hold',
    reasonKind: 'safety-hold',
    owner: 'caller-process-group',
    callerGroupHolderPids: [101, 102],
    remedy:
      `${PLATFORM_SLUG} tree remove ${result.landingTree}, then ` +
      `${PLATFORM_SLUG} tree ship-cleanup DEV-1392-c3`,
  })
})

test('ship cleanup records an already absent landing tree separately from released trees', async () => {
  const result = await landingTreeCleanup({ removal: { outcome: 'absent' } })

  expect(result.removedTrees).toEqual([])
  expect(result.report.absentWorktrees).toEqual([result.landingTree])
  expect(result.report.removed.worktrees).toEqual([])
})

test('ship cleanup reports the cursor rebind remedy from landing-tree removal', async () => {
  const remedy = `${PLATFORM_SLUG} workflow step ship-task --cursor 17 --project fixture --arg 'worktree=<tree>'`
  const result = await landingTreeCleanup({
    removal: {
      outcome: 'released',
      cursorCleanupFailure: `cursor worktree pointer could not be cleared; cleared by: ${remedy}`,
      cursorCleanupRemedy: remedy,
    },
  })

  expect(result.report.errors).toContainEqual({
    item: expect.stringMatching(/^run \d+ cursor worktree pointers$/),
    detail: expect.stringContaining('cursor worktree pointer could not be cleared'),
    retry: remedy,
  })
})

test('ship cleanup reports the cursor rebind remedy from a non-landing close-out', async () => {
  const remedy = `${PLATFORM_SLUG} workflow step ship-task --cursor 18 --project fixture --arg 'worktree=<tree>'`
  const result = await landingTreeCleanup({
    siblingBranch: { branch: 'DEV-1392-c2', worktree: '/trees/sibling' },
    closeOutResult: {
      outcome: 'released',
      detail: 'released',
      cursorCleanupFailure: `cursor worktree pointer could not be cleared; cleared by: ${remedy}`,
      cursorCleanupRemedy: remedy,
    },
  })

  expect(result.report.errors).toContainEqual({
    item: expect.stringMatching(/^run \d+ cursor worktree pointers$/),
    detail: expect.stringContaining('cursor worktree pointer could not be cleared'),
    retry: remedy,
  })
})
