import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { applyMigrations } from '../database/migrations.ts'
import type { AutonomyResolution, CursorAutonomyResolution } from './autonomy.ts'
import {
  productionStepCatalogue,
  promoteStepCatalogueLocal,
  setStepCatalogueLocal,
} from './step-catalogue.ts'
import { autonomyNoticeOutput } from './workflow-autonomy-output.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import {
  combineCursorAutonomy,
  cursorAutonomy,
  mapStoredAutonomyResolution,
} from './workflow-cursor-autonomy.ts'
import { resolveCursorLiveAutonomy } from './workflow-cursor-live-autonomy.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { abandonCursor, closeStep } from './workflow-cursor-test.fixture.ts'
import { renderWorkflowComposition, renderWorkflowStep } from './workflow-render.ts'
import { seedWorkflows } from './workflow-seeds.ts'
import { installWorkflowStoreFixture } from './workflow-store.fixture.ts'
import {
  composeWorkflow,
  getWorkflowStep,
  promoteWorkflowLocal,
  setWorkflowLocal,
  showResolvedWorkflow,
} from './workflows.ts'

const args = { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/tmp/work' }
const context = { session: 'session-one', taskRecordId: 'task-DEV-822' }

const pinnedAutonomy = (): CursorAutonomyResolution => ({
  steps: { lens: { value: 'auto', scope: 'pinned step' } },
  stages: { review: { value: 'auto', scope: 'pinned stage' } },
  rulings: { value: 'agent', scope: 'pinned rulings' },
  shipTo: { value: 'trunk', scope: 'pinned ship-to' },
  cursor: { id: 7, composeCommand: `${PLATFORM_SLUG} workflow compose flow` },
})

const liveAutonomy = (): AutonomyResolution => ({
  layers: [],
  steps: { lens: { value: 'ask', scope: 'live step' } },
  stages: { review: { value: 'ask', scope: 'live stage' } },
  rulings: { value: 'user', scope: 'live rulings' },
  shipTo: { value: 'branch', scope: 'live ship-to' },
})

const database = () => {
  const d = new Database(':memory:')
  d.exec('PRAGMA foreign_keys=ON')
  applyMigrations(d)
  seedWorkflows(d)
  installWorkflowStoreFixture(d)
  d.query(
    'INSERT INTO project (record_id,name,path,stack,settings) VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,?,?)',
  ).run(
    'fixture',
    '/fixture',
    'bun',
    JSON.stringify({
      gate: 'bun run check',
      trunk: 'develop',
      docs: { protocol: 'orch-docs' },
      tracker: { protocol: 'hub' },
    }),
  )
  return d
}

function installShipToFlow(d: Database): void {
  const current = productionStepCatalogue(d).definition
  const catalogue = setStepCatalogueLocal(
    {
      steps: current.steps.map((step) =>
        step.slug === 'rebase'
          ? {
              ...step,
              body: 'Ship to {{shipTo.level}}.',
              needs: [...step.needs, 'ship-to'],
            }
          : step,
      ),
    },
    'ship-to cursor fixture',
    'test',
    d,
  )
  promoteStepCatalogueLocal(catalogue.n, 'publish ship-to cursor fixture', 'test', d)
}

function replaceCursorAutonomy(
  d: Database,
  change: (stored: Record<string, unknown>) => void,
): void {
  const row = d.query('SELECT autonomy FROM workflow_cursor').get() as {
    autonomy: string
  }
  const stored = JSON.parse(row.autonomy) as Record<string, unknown>
  change(stored)
  d.query('UPDATE workflow_cursor SET autonomy=?').run(JSON.stringify(stored))
}

async function composeShipToFlow(d: Database) {
  const composed = composeWorkflow('flow', 'fixture', 'default', args, d)
  return await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    context,
    d,
    {},
    {
      resolution: {
        layers: [],
        steps: Object.fromEntries(composed.steps.map((step) => [step.slug, step.resolvedAutonomy])),
        rulings: composed.rulings,
        shipTo: { value: 'trunk', scope: 'test' },
      },
    },
  )
}

describe('workflow cursor stored autonomy', () => {
  test('recomposing after an abandoned older version stores autonomy for every current step', async () => {
    const d = database()
    await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
    await abandonCursor('flow', 'fixture', 'default', args, 'operator stopped', context, d)
    const current = showResolvedWorkflow('flow', undefined, null, d).definition
    const draft = setWorkflowLocal(
      'flow',
      {
        ...current,
        modes: current.modes.map((mode) => ({
          ...mode,
          steps: [...mode.steps, 'diagnose'],
        })),
      },
      'added step fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('flow', draft.n, 'publish added step fixture', 'test', d)
    const live = await resolveCursorLiveAutonomy(
      { slug: 'flow', project: 'fixture', mode: 'default', args, context },
      d,
    )

    const recomposed = await composeWorkflowWithCursor(
      'flow',
      'fixture',
      'default',
      args,
      context,
      d,
      {},
      live,
    )

    expect(renderWorkflowComposition(recomposed)).toContain('diagnose')
    const stored = d
      .query<{ autonomy: string }, []>(
        'SELECT autonomy FROM workflow_cursor ORDER BY number DESC LIMIT 1',
      )
      .get()!
    expect(Object.keys(JSON.parse(stored.autonomy).steps).sort()).toEqual(
      recomposed.steps.map((step) => step.slug).sort(),
    )
  })

  test('recomposing an open older version reuses its pinned composition', async () => {
    const d = database()
    const opened = await composeWorkflowWithCursor(
      'flow',
      'fixture',
      'default',
      args,
      context,
      d,
      {},
      {},
    )
    const current = showResolvedWorkflow('flow', undefined, null, d).definition
    const draft = setWorkflowLocal(
      'flow',
      {
        ...current,
        modes: current.modes.map((mode) => ({
          ...mode,
          steps: [...mode.steps, 'diagnose'],
        })),
      },
      'added step fixture',
      'test',
      d,
    )
    promoteWorkflowLocal('flow', draft.n, 'publish added step fixture', 'test', d)
    const live = await resolveCursorLiveAutonomy(
      { slug: 'flow', project: 'fixture', mode: 'default', args, context },
      d,
    )

    const recomposed = await composeWorkflowWithCursor(
      'flow',
      'fixture',
      'default',
      args,
      context,
      d,
      {},
      live,
    )

    if (!opened.cursor || !recomposed.cursor) throw new Error('expected workflow cursors')
    expect(recomposed.cursor.id).toBe(opened.cursor.id)
    expect(recomposed.cursor.opened).toBeFalse()
    expect(renderWorkflowComposition(recomposed)).not.toContain('diagnose')
  })

  test('a flow, which stores no settings, follows the live project settings', () => {
    const row = {
      id: 7,
      record_id: 'flow',
      workflow_slug: 'flow',
      project: 'fixture',
      mode_slug: 'default',
      args: '{}',
      autonomy: null,
    }
    const live = {
      resolution: {
        layers: [],
        steps: { plan: { value: 'confirm', scope: 'project' } },
      } as unknown as AutonomyResolution,
    }
    const flow = { ...row, position: {}, definition: {} }
    expect(cursorAutonomy(flow, live)).toMatchObject({
      steps: { plan: { value: 'confirm', scope: 'project' } },
      cursor: { id: 7 },
    })
    expect(cursorAutonomy(row, live)).toBeUndefined()
  })

  test('combines a stricter live resolution across autonomy subjects', async () => {
    const combined = combineCursorAutonomy(pinnedAutonomy(), liveAutonomy())

    expect(combined.resolution.steps.lens).toEqual({
      value: 'ask',
      scope: 'live step',
    })
    expect(combined.resolution.stages?.review).toEqual({
      value: 'ask',
      scope: 'live stage',
    })
    expect(combined.resolution.rulings).toEqual({
      value: 'user',
      scope: 'live rulings',
    })
    expect(combined.resolution.shipTo).toEqual({
      value: 'branch',
      scope: 'live ship-to',
    })
    expect(combined.looserLiveDifferences).toEqual([])
  })

  test('serves a pinned step missing from stored autonomy with its live entry', async () => {
    const d = database()
    await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
    const live = await resolveCursorLiveAutonomy(
      { slug: 'flow', project: 'fixture', mode: 'default', args, context },
      d,
    )
    replaceCursorAutonomy(d, (stored) => {
      delete (stored.steps as Record<string, unknown>).rebase
    })

    const served = await getWorkflowStepWithCursor(
      'flow',
      'fixture',
      'rebase',
      args,
      'default',
      context,
      d,
      live,
    )

    expect(served.resolvedAutonomy).toEqual(live.resolution!.steps.rebase!)
  })

  test('compose refuses an autonomy resolution that omits a selected step', () => {
    const d = database()
    const composed = composeWorkflow('flow', 'fixture', 'default', args, d)
    const autonomy: AutonomyResolution = {
      layers: [],
      steps: Object.fromEntries(
        composed.steps
          .filter((step) => step.slug !== 'lens')
          .map((step) => [step.slug, step.resolvedAutonomy]),
      ),
      rulings: composed.rulings,
      shipTo: { value: 'trunk', scope: 'test' },
    }

    expect(() => composeWorkflow('flow', 'fixture', 'default', args, d, {}, autonomy)).toThrow(
      'workflow "flow" autonomy resolution has no entry for steps: lens',
    )
  })

  test('a null pre-migration snapshot falls back to catalogue defaults', async () => {
    const d = database()
    const composed = composeWorkflow('flow', 'fixture', 'default', args, d)
    const resolution: AutonomyResolution = {
      layers: [],
      steps: {
        ...Object.fromEntries(composed.steps.map((step) => [step.slug, step.resolvedAutonomy])),
        rebase: { value: 'review', scope: 'session' },
      },
      rulings: { value: 'agent', scope: 'built-in' },
      shipTo: { value: 'trunk', scope: 'built-in' },
    }
    await composeWorkflowWithCursor(
      'flow',
      'fixture',
      'default',
      args,
      context,
      d,
      {},
      { resolution },
    )
    d.query('UPDATE workflow_cursor SET autonomy=NULL').run()
    await getWorkflowStepWithCursor('flow', 'fixture', 'rebase', args, 'default', context, d, {})
    await closeStep('flow', 'fixture', 'default', args, 'rebased', context, d)
    const row = d.query('SELECT closed FROM workflow_cursor').get() as { closed: string }

    expect(JSON.parse(row.closed)[0].review).toBeUndefined()
  })

  test('carries a live fallback note through a pinned cursor composition', async () => {
    const pinned = pinnedAutonomy()
    const live = liveAutonomy()
    live.note = 'hosted autonomy settings unavailable: offline; resolved from built-in'

    const combined = combineCursorAutonomy(pinned, live)
    const notice = autonomyNoticeOutput(combined.resolution)
    const step = getWorkflowStep(
      'flow',
      'fixture',
      'lens',
      args,
      database(),
      { mode: 'default' },
      combined.resolution,
    )

    expect(notice.autonomyNote).toBe(live.note)
    expect(step.autonomyNote).toBe(live.note)
    expect(renderWorkflowStep(step)).toContain(live.note)

    expect(combineCursorAutonomy({ ...pinned, note: live.note }, live).resolution.note).toBe(
      live.note,
    )
    pinned.note = 'pinned fallback note'
    expect(combineCursorAutonomy(pinned, live).resolution.note).toBe(
      `pinned fallback note; ${live.note}`,
    )
  })

  test('keeps stricter pins and reports looser live settings', async () => {
    const pinned = pinnedAutonomy()
    pinned.steps.lens = { value: 'ask', scope: 'pinned step' }
    pinned.stages!.review = { value: 'ask', scope: 'pinned stage' }
    pinned.rulings = { value: 'user', scope: 'pinned rulings' }
    const live = liveAutonomy()
    live.steps.lens = { value: 'auto', scope: 'live step' }
    live.stages!.review = { value: 'auto', scope: 'live stage' }
    live.rulings = { value: 'agent', scope: 'live rulings' }
    live.shipTo = { value: 'production', scope: 'live ship-to' }

    expect(combineCursorAutonomy(pinned, live)).toEqual({
      resolution: pinned,
      looserLiveDifferences: [
        { subject: 'steps.lens', pinned: 'ask', live: 'auto' },
        { subject: 'stages.review', pinned: 'ask', live: 'auto' },
        { subject: 'rulings', pinned: 'user', live: 'agent' },
        { subject: 'ship-to', pinned: 'trunk', live: 'production' },
      ],
    })
  })

  test('keeps the pinned scope when strictness ties', async () => {
    const pinned = pinnedAutonomy()
    const live = liveAutonomy()
    live.steps.lens = { value: 'auto', scope: 'live step' }

    expect(combineCursorAutonomy(pinned, live).resolution.steps.lens).toEqual({
      value: 'auto',
      scope: 'pinned step',
    })
  })

  test('returns the pin unchanged when no live resolution is available', async () => {
    const pinned = pinnedAutonomy()

    expect(combineCursorAutonomy(pinned)).toEqual({
      resolution: pinned,
      looserLiveDifferences: [],
    })
  })

  test('maps a legacy release resolution to ship-to', async () => {
    const stored = {
      steps: {},
      rulings: { value: 'agent' as const, scope: 'test' },
      release: { value: 'push', scope: 'legacy project' },
    }

    expect(mapStoredAutonomyResolution(stored).shipTo).toEqual({
      value: 'branch',
      scope: 'legacy project',
    })
  })

  test('leaves ship-to absent when a stored snapshot has no usable level', async () => {
    const stored = {
      steps: {},
      rulings: { value: 'agent' as const, scope: 'test' },
    }

    expect(mapStoredAutonomyResolution(stored).shipTo).toBeUndefined()
  })

  test('step fetch refuses an abandoned cursor without composing its old autonomy', async () => {
    const d = database()
    installShipToFlow(d)
    await composeShipToFlow(d)
    await abandonCursor('flow', 'fixture', 'default', args, 'operator stopped', context, d)
    replaceCursorAutonomy(d, (stored) => {
      delete stored.shipTo
    })

    await expect(
      getWorkflowStepWithCursor('flow', 'fixture', 'lens', args, 'default', context, d, {}),
    ).rejects.toThrow('workflow flow for DEV-822 is abandoned; compose it again to start a new run')
  })

  test('an active cursor needing ship-to refuses a snapshot with no level', async () => {
    const d = database()
    installShipToFlow(d)
    const opened = await composeShipToFlow(d)
    replaceCursorAutonomy(d, (stored) => {
      delete stored.shipTo
    })

    await expect(
      getWorkflowStepWithCursor('flow', 'fixture', 'rebase', args, 'default', context, d, {}),
    ).rejects.toThrow(
      `workflow cursor ${opened.cursor!.id}'s stored autonomy has no ship-to level; clear it with: ${PLATFORM_SLUG} workflow abandon --cursor ${opened.cursor!.id} --project fixture --reason "<why>"; then start a new run with: ${PLATFORM_SLUG} workflow compose flow --project fixture --mode default --arg key=DEV-822 --arg branch=DEV-822-work --arg worktree=/tmp/work`,
    )
  })

  test('an active cursor not needing ship-to serves a snapshot with no level', async () => {
    const d = database()
    await composeWorkflowWithCursor('flow', 'fixture', 'default', args, context, d, {}, {})
    replaceCursorAutonomy(d, (stored) => {
      delete stored.shipTo
    })

    expect(
      (
        await getWorkflowStepWithCursor(
          'flow',
          'fixture',
          'rebase',
          args,
          'default',
          context,
          d,
          {},
        )
      ).slug,
    ).toBe('rebase')
  })
})
