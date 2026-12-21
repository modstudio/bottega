import { describe, expect, test } from 'bun:test'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { closeStep, context, database } from './workflow-cursor-test.fixture.ts'
import { getWorkflowStep, promoteWorkflowLocal, setWorkflowLocal } from './workflows.ts'

function installFixture(
  d: ReturnType<typeof database>,
  rebaseBody = 'Rebase the branch {{branch}} from the main checkout.',
) {
  const current = productionStepCatalogue(d).definition
  const bodies: Record<string, string> = {
    lens: 'Review the tree at {{worktree}}.',
    rebase: rebaseBody,
  }
  const draft = setStepCatalogueLocal(
    {
      ...current,
      steps: current.steps.map((step) =>
        step.slug in bodies ? { ...step, body: bodies[step.slug]! } : step,
      ),
    },
    'cleared worktree fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(draft.n, 'publish cleared worktree fixture', 'test', d)
  const workflow = setWorkflowLocal(
    'cleared-fixture',
    {
      title: 'Cleared worktree fixture',
      description: 'A step that needs no tree follows a release that cleared the claim.',
      arguments: [
        { name: 'key', required: true, description: 'Task key.' },
        { name: 'branch', required: true, description: 'Branch.' },
        { name: 'worktree', required: true, rebind: true, description: 'Worktree path.' },
      ],
      modes: [{ slug: 'default', title: 'Default', default: true, steps: ['lens', 'rebase'] }],
    },
    'test fixture',
    'test',
    d,
  )
  promoteWorkflowLocal('cleared-fixture', workflow.n, 'test fixture', 'test', d)
}

function clearClaim(d: ReturnType<typeof database>) {
  const row = d.query('SELECT args,closed FROM workflow_cursor').get() as {
    args: string
    closed: string
  }
  const stored = JSON.parse(row.args)
  const oldValue = stored.worktree
  delete stored.worktree
  const closed = JSON.parse(row.closed)
  closed.push({
    event: 'argument-rebound',
    name: 'worktree',
    oldValue,
    newValue: '',
    at: new Date().toISOString(),
  })
  d.query('UPDATE workflow_cursor SET args=?, closed=?').run(
    JSON.stringify(stored),
    JSON.stringify(closed),
  )
}

describe('a release that cleared the cursor worktree claim', () => {
  test('closing a tree step and fetching a step that needs no tree needs no worktree argument', async () => {
    const d = database()
    installFixture(d)
    const opening = { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/tmp/work' }
    await composeWorkflowWithCursor(
      'cleared-fixture',
      'fixture',
      'default',
      opening,
      context,
      d,
      {},
      {},
    )
    clearClaim(d)

    const next = await closeStep(
      'cleared-fixture',
      'fixture',
      'default',
      { key: 'DEV-822', branch: 'DEV-822-work' },
      'reviewed',
      context,
      d,
    )
    expect(next).toContain('Rebase the branch DEV-822-work from the main checkout.')
  })

  test('fetching the next step serves it without a worktree argument', async () => {
    const d = database()
    installFixture(d)
    const opening = { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/tmp/work' }
    await composeWorkflowWithCursor(
      'cleared-fixture',
      'fixture',
      'default',
      opening,
      context,
      d,
      {},
      {},
    )
    await closeStep('cleared-fixture', 'fixture', 'default', opening, 'reviewed', context, d)
    clearClaim(d)
    const served = await getWorkflowStepWithCursor(
      'cleared-fixture',
      'fixture',
      'rebase',
      { key: 'DEV-822', branch: 'DEV-822-work' },
      'default',
      context,
      d,
      {},
    )
    expect(served.body).toContain('Rebase the branch DEV-822-work from the main checkout.')
  })

  test('a step ahead that references the worktree still refuses once the claim is cleared', async () => {
    const d = database()
    installFixture(d, 'Rebase the tree at {{worktree}}.')
    const opening = { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/tmp/work' }
    await composeWorkflowWithCursor(
      'cleared-fixture',
      'fixture',
      'default',
      opening,
      context,
      d,
      {},
      {},
    )
    clearClaim(d)
    await expect(
      closeStep(
        'cleared-fixture',
        'fixture',
        'default',
        { key: 'DEV-822', branch: 'DEV-822-work' },
        'reviewed',
        context,
        d,
      ),
    ).rejects.toThrow('missing required arguments: worktree')
  })

  test('a step that needs no tree still refuses when the argument is absent and no claim was cleared', () => {
    const d = database()
    installFixture(d)
    expect(() =>
      getWorkflowStep('cleared-fixture', 'fixture', 'rebase', { key: 'DEV-822', branch: 'b' }, d),
    ).toThrow('missing required arguments: worktree')
  })
})
