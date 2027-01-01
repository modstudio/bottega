import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import { CANON_MIRROR_JOB } from '../run/synthetic-lifecycle-job.ts'
import { renderClassMeasurementCommand } from '../workflow/workflow-class-measured-floor.ts'
import { evidenceRefs } from '../workflow/workflow-floor-evidence-refs.ts'
import {
  assertPullRequestTaskCursorAdmission,
  decidePullRequestTaskCursorAdmission,
} from './task-cursor-admission.ts'

afterEach(() => installOverrideRequest(null))

/** Installs the user override the root `--override` flags would for the missing class guard line. */
const askToPassClassGuardLine = () =>
  installResolvedOverrideRequest({
    code: 'pull-request.class-guard-line-missing',
    type: 'user',
    reason: 'operator ruling',
    rulingId: null,
  })

const input = {
  command: 'pr create' as const,
  project: 'alpha',
  taskKey: 'DEV-2387',
  harnessSession: 'session-a',
  systemJob: null,
  branch: 'DEV-2387-change',
  canonMirrorBranch: 'DEV-1007-canon-mirror',
  heldCursors: [] as Array<{
    number: number
    project: string
    workflowSlug: string
    workflowKey: string
    stepSlug: string
    actions: string[]
  }>,
}

const cursor = (number: number, stepSlug: string, actions: string[], workflowKey = 'DEV-2387') => ({
  number,
  project: 'alpha',
  workflowSlug: 'fix-defect',
  workflowKey,
  stepSlug,
  actions,
})

describe('pull-request task cursor admission', () => {
  test('admits pull-request verbs only at a step that declares their action', () => {
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        heldCursors: [cursor(1212, 'open-pr', ['pr-create'])],
      }),
    ).toEqual({ kind: 'allow' })
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        command: 'pr merge',
        heldCursors: [cursor(1212, 'merge-pr', ['pr-merge'])],
      }),
    ).toEqual({ kind: 'allow' })
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        command: 'pr merge',
        heldCursors: [cursor(1212, 'open-pr', ['pr-create'])],
      }).kind,
    ).toBe('refuse')
  })

  test.each(['pr create', 'pr merge'] as const)(
    'refuses %s before its step and names the cursor, workflow, step, and next remedy',
    (command) => {
      const decision = decidePullRequestTaskCursorAdmission({
        ...input,
        command,
        heldCursors: [cursor(1212, 'apply-findings', [])],
      })
      expect(decision.kind).toBe('refuse')
      if (decision.kind === 'refuse') {
        expect(decision.message).toContain(
          `refusing ${PLATFORM_SLUG} ${command}: cursor 1212 (fix-defect, DEV-2387) is at step apply-findings`,
        )
        expect(decision.message).toContain(
          `${PLATFORM_SLUG} workflow next fix-defect --cursor 1212 --project alpha --arg key=DEV-2387`,
        )
      }
    },
  )

  test('admits several matching cursors when any current step declares the action', () => {
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        command: 'pr merge',
        heldCursors: [cursor(1212, 'apply-findings', []), cursor(1213, 'merge-pr', ['pr-merge'])],
      }),
    ).toEqual({ kind: 'allow' })
  })

  test('refuses several matching cursors and names each when none declares the action', () => {
    const decision = decidePullRequestTaskCursorAdmission({
      ...input,
      command: 'pr merge',
      heldCursors: [cursor(1212, 'apply-findings', []), cursor(1213, 'open-pr', ['pr-create'])],
    })
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') {
      expect(decision.message).toContain('cursor 1212 (fix-defect, DEV-2387)')
      expect(decision.message).toContain('cursor 1213 (fix-defect, DEV-2387)')
      expect(decision.message).toContain('--cursor 1212')
      expect(decision.message).toContain('--cursor 1213')
    }
  })

  test('refuses a different cursor and names workflow compose', () => {
    const decision = decidePullRequestTaskCursorAdmission({
      ...input,
      command: 'pr merge',
      heldCursors: [cursor(1212, 'merge-pr', ['pr-merge'], 'DEV-1')],
    })
    expect(decision.kind).toBe('refuse')
    if (decision.kind === 'refuse') {
      expect(decision.message).toContain(`refusing ${PLATFORM_SLUG} pr merge`)
      expect(decision.message).toContain(`${PLATFORM_SLUG} workflow compose ship-task`)
      expect(decision.message).toContain('--arg key=DEV-2387')
    }
  })

  test('allows a non-harness caller', () => {
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        harnessSession: null,
        heldCursors: [cursor(1212, 'apply-findings', [])],
      }),
    ).toEqual({ kind: 'allow' })
  })

  test('allows the system canon mirror without a held cursor but still refuses ordinary task work', () => {
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        taskKey: 'DEV-1007',
        systemJob: CANON_MIRROR_JOB,
        branch: 'DEV-1007-canon-mirror',
      }),
    ).toEqual({ kind: 'allow' })
    expect(
      decidePullRequestTaskCursorAdmission({
        ...input,
        taskKey: 'DEV-2581',
        systemJob: CANON_MIRROR_JOB,
        branch: 'DEV-2581-change',
      }).kind,
    ).toBe('refuse')
  })
})

const project = {
  recordId: 'project-id',
  name: 'alpha',
  path: '/projects/alpha',
  stack: null,
  canon: true,
  retiredAt: null,
  settings: { keyPrefixes: ['DEV'] },
}

test('the adapter reads the harness cursors before admitting a keyed branch', async () => {
  const sessions: string[] = []
  await assertPullRequestTaskCursorAdmission(
    {
      command: 'pr create',
      project,
      branch: 'DEV-2387-change',
      env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
      checkoutRoots: [],
    },
    async (_database, session) => {
      sessions.push(session)
      return [cursor(1212, 'open-pr', ['pr-create'])]
    },
  )
  expect(sessions).toEqual(['session-a'])
})

test('the adapter refuses a keyed branch when the harness has no cursor', async () => {
  const admission = (command: 'pr create' | 'pr merge') =>
    assertPullRequestTaskCursorAdmission(
      {
        command,
        project,
        branch: 'DEV-2387-change',
        env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
        checkoutRoots: [],
      },
      async () => [],
    )
  await expect(admission('pr merge')).rejects.toThrow(`${PLATFORM_SLUG} workflow compose ship-task`)
  askToPassClassGuardLine()
  await expect(admission('pr create')).rejects.toThrow(
    `${PLATFORM_SLUG} workflow compose ship-task`,
  )
})

test('the adapter enforces the class guard from a held fix-defect cursor', async () => {
  const database = new Database(':memory:')
  database.run(`CREATE TABLE probe (
    record_id TEXT,
    number INTEGER,
    command TEXT NOT NULL,
    command_withheld INTEGER NOT NULL DEFAULT 0,
    cwd TEXT NOT NULL,
    output_tail TEXT NOT NULL,
    exit_code INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT
  )`)
  const recordedArgv = ['bun', '/private/tmp/measure.ts', project.path]
  const rerunArgv = ['bun', '/private/tmp/measure.ts', '.']
  const command = renderClassMeasurementCommand(recordedArgv)!
  const temp = mkdtempSync(join(tmpdir(), 'class-guard-admission-'))
  const worktree = join(temp, 'worktree')
  const linkedWorktree = join(temp, 'linked-worktree')
  mkdirSync(worktree)
  symlinkSync(worktree, linkedWorktree)
  database
    .query(
      `INSERT INTO probe (record_id,number,command,cwd,output_tail,exit_code,created_at,kind,session_id)
       VALUES ('exec-record',7,?,?,'0\n',0,'2026-11-24T11:01:00Z','exec','session-a')`,
    )
    .run(JSON.stringify(rerunArgv), linkedWorktree)
  const closed = JSON.stringify([
    {
      n: 1,
      slug: 'measure-class',
      note: 'measured',
      at: '2026-11-24T10:00:00Z',
      evidence: evidenceRefs({
        classMeasurement: { className: 'reader leak', command, execId: 7, count: 3 },
      }),
    },
    { n: 2, slug: 'implement-fix', note: 'fixed', at: '2026-11-24T11:00:00Z' },
  ])
  const held = {
    ...cursor(1212, 'open-pr', ['pr-create']),
    closed,
    args: JSON.stringify({ worktree }),
  }
  const admission = (body: string) =>
    assertPullRequestTaskCursorAdmission(
      {
        command: 'pr create',
        project,
        branch: 'DEV-2387-change',
        env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
        database,
        body,
        checkoutRoots: [project.path],
        tip: 'tip',
      },
      async () => [held],
    )
  const fallbackAdmission = (
    cwd: string,
    facts: { topLevel: string | null; mainCheckout: string | null; branch: string | null },
  ) =>
    assertPullRequestTaskCursorAdmission(
      {
        command: 'pr create',
        project,
        branch: 'DEV-2387-change',
        env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
        database,
        body: 'Summary\nClass guard: architecture check (before 3, after 0)',
        cwd,
        checkoutRoots: [project.path],
      },
      async () => [{ ...held, args: '{}' }],
      () => facts,
    )

  try {
    await expect(admission('Summary')).rejects.toThrow('Class guard: <guard name>')
    askToPassClassGuardLine()
    await expect(admission('Summary')).resolves.toStartWith(
      'class guard admitted by override: fix-defect pull request body is missing `Class guard: <guard name> (before <N>, after <M>)`\nrefusal: pull-request.class-guard-line-missing',
    )
    installOverrideRequest(null)
    const previousDepth = process.env.BOTTEGA_DEPTH
    process.env.BOTTEGA_DEPTH = '1'
    try {
      askToPassClassGuardLine()
      await expect(admission('Summary')).rejects.toThrow(
        'pull-request.triage-override-architect-only',
      )
    } finally {
      if (previousDepth === undefined) delete process.env.BOTTEGA_DEPTH
      else process.env.BOTTEGA_DEPTH = previousDepth
      installOverrideRequest(null)
    }
    await expect(admission('Summary')).rejects.toThrow(
      '--override pull-request.class-guard-line-missing',
    )
    await expect(
      admission('Summary\nClass guard: architecture check (before 3, after 0)'),
    ).resolves.toBeUndefined()
    await expect(
      fallbackAdmission('/caller/right', {
        topLevel: linkedWorktree,
        mainCheckout: join(temp, 'main'),
        branch: 'DEV-2387-change',
      }),
    ).resolves.toBeUndefined()
    await expect(
      fallbackAdmission('/caller/wrong-branch', {
        topLevel: linkedWorktree,
        mainCheckout: join(temp, 'main'),
        branch: 'DEV-999-other',
      }),
    ).rejects.toThrow(`run \`${PLATFORM_SLUG} pr create\` from the branch's worktree`)
    await expect(
      fallbackAdmission('/caller/main', {
        topLevel: linkedWorktree,
        mainCheckout: worktree,
        branch: 'DEV-2387-change',
      }),
    ).rejects.toThrow(`run \`${PLATFORM_SLUG} pr create\` from the branch's worktree`)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('PR creation enforces class guard evidence from a numbered fix flow', async () => {
  const database = migratedTestDatabase()
  try {
    await expect(
      assertPullRequestTaskCursorAdmission(
        {
          command: 'pr create',
          project,
          branch: 'DEV-2387-change',
          env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
          database,
          checkoutRoots: [],
        },
        async () => [
          {
            ...cursor(1212, 'open-pr', ['pr-create']),
            workflowSlug: 'new-flow',
            flow: {
              change: { kind: 'fix', taskKey: 'DEV-2387', outcome: null },
              attempts: [{ stage: 'pull request', step: 'open-pr', status: 'running' }],
            },
            closed: JSON.stringify([
              {
                n: 1,
                slug: 'measure-class',
                note: 'measured',
                at: '2026-11-24T10:00:00Z',
                evidence: evidenceRefs({
                  classMeasurement: {
                    className: 'reader leak',
                    command: 'bun measure.ts',
                    execId: 999,
                    count: 3,
                  },
                }),
              },
              { n: 2, slug: 'implement-fix', note: 'fixed', at: '2026-11-24T11:00:00Z' },
            ]),
          },
        ],
      ),
    ).rejects.toThrow('pull request body is missing')
  } finally {
    database.close()
  }
})

test('PR creation reruns the class guard in the worktree a flow recorded', async () => {
  const database = migratedTestDatabase()
  try {
    await expect(
      assertPullRequestTaskCursorAdmission(
        {
          command: 'pr create',
          project,
          branch: 'DEV-2387-change',
          env: { CLAUDE_CODE_SESSION_ID: 'session-a' },
          database,
          checkoutRoots: [],
          body: 'Class guard: reader leak (before 3, after 0)',
        },
        async () => [
          {
            ...cursor(1212, 'open-pr', ['pr-create']),
            workflowSlug: 'new-flow',
            flow: {
              change: { kind: 'fix', taskKey: 'DEV-2387', outcome: null },
              attempts: [{ stage: 'pull request', step: 'open-pr', status: 'running' }],
            },
            worktree: '/trees/recorded',
            args: JSON.stringify({ worktree: '/trees/stale' }),
            closed: JSON.stringify([
              {
                n: 1,
                slug: 'measure-class',
                note: 'measured',
                at: '2026-11-24T10:00:00Z',
                evidence: evidenceRefs({
                  classMeasurement: {
                    className: 'reader leak',
                    command: 'bun measure.ts',
                    execId: 999,
                    count: 3,
                  },
                }),
              },
              { n: 2, slug: 'implement-fix', note: 'fixed', at: '2026-11-24T11:00:00Z' },
            ]),
          },
        ],
      ),
    ).rejects.toThrow('/trees/recorded')
  } finally {
    database.close()
  }
})
