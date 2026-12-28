// concern: tracked worktree reseeding
/** Resolves one existing tree's recorded owner and runs its project-defined reseed hook. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolvedPathsEqual } from '../../../shared/git.ts'
import { refusal } from '../../../shared/refusal.ts'
import { db, sessionId } from '../database/db.ts'
import { recordedChainRootsForWorktree } from '../dispatch/dispatch-preflight.ts'
import { git } from '../git/git-environment.ts'
import { withWorktreeLease } from '../project/project-lock.ts'
import { RefusalError } from '../refusal-error.ts'
import { recipeBrowserHost } from './recipe-browser-host.ts'
import { loadTrackedRecipe } from './recipe-loader.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import { readSnapshot } from './recipe-snapshot.ts'
import { runStep } from './recipe-step.ts'
import {
  refreshStepContext,
  refreshTarget,
  registeredRefreshTarget,
  worktreeRecordedByManyRoots,
} from './tree-refresh.ts'
export function reseedStep(recipe: TrackedRecipe, recipePath: string) {
  const step = recipe.seeds?.reseed
  if (step) return step
  throw new Error(
    `tracked recipe ${recipePath} has no reseed hook; add worktree.seeds.reseed to the recipe`,
  )
}

export function reseedSeed(
  requested: string | undefined,
  recorded: string | null,
  choices: string[],
): string {
  const selected = requested ?? recorded
  if (selected !== null && selected !== undefined) return selected
  const guidance = choices.map((choice) => JSON.stringify(choice)).join(', ')
  throw new Error(
    `this tree has no recorded launch seed; run ${PLATFORM_SLUG} tree reseed <seed> (recipe choices: ${guidance})`,
  )
}

export type ReseedChainParticipant = { record_id: string; status: string }

export function reseedLivenessRefusal(participants: ReseedChainParticipant[]): string | null {
  const live = participants.find(
    (participant) => participant.status === 'running' || participant.status === 'asking',
  )
  return live
    ? `run ${live.record_id} is ${live.status} in this tree's owning chain; wait for it to finish or stop it before reseeding`
    : null
}

function owningChainParticipants(rootRunId: string): ReseedChainParticipant[] {
  return db()
    .query(
      `SELECT record_id,status FROM run
       WHERE record_id=? OR parent_run_record_id=?
       ORDER BY number`,
    )
    .all(rootRunId, rootRunId) as ReseedChainParticipant[]
}

const worktreeWithoutRecordedOwner = (treeRoot: string) =>
  new RefusalError(
    refusal(
      'tree-reseed.no-recorded-owner',
      `worktree ${treeRoot} has no recorded owner; refusing to reseed`,
      {
        kind: 'edit',
        text: `reseed a worktree cut by ${PLATFORM_SLUG} tree create, which records its owner`,
      },
    ),
  )

function reseedTree(path: string, requestedSeed: string | undefined): string[] {
  const registered = registeredRefreshTarget(path)
  if (resolvedPathsEqual(registered.treeRoot, registered.main)) {
    throw new Error(`${PLATFORM_SLUG} tree reseed refuses the main checkout ${registered.treeRoot}`)
  }
  const { project, treeRoot, recipePath, recipeInferred } = refreshTarget(registered)
  const roots = recordedChainRootsForWorktree(treeRoot)
  if (roots.length === 0) throw worktreeWithoutRecordedOwner(treeRoot)
  if (roots.length > 1) throw worktreeRecordedByManyRoots(treeRoot, roots, 'reseed')
  const owner = readSnapshot(roots[0]!)
  const livenessRefusal = reseedLivenessRefusal(owningChainParticipants(roots[0]!))
  if (livenessRefusal) throw new Error(livenessRefusal)
  const loaded = loadTrackedRecipe(treeRoot, recipePath, Boolean(recipeInferred))
  if (!loaded.ok) throw new Error(loaded.errors.join('\n'))
  if (!loaded.recipe) {
    throw new Error(`tracked recipe ${recipePath} declares no worktree lifecycle`)
  }
  const reseed = reseedStep(loaded.recipe, recipePath)
  const seed = reseedSeed(requestedSeed, owner.seed, loaded.recipe.seeds?.choices ?? [])
  const branch = git(['symbolic-ref', '--short', 'HEAD'], treeRoot)
  const context = refreshStepContext({
    treeRoot,
    main: project.path,
    projectName: project.name,
    recipe: loaded.recipe,
    branch,
    head: git(['rev-parse', 'HEAD'], treeRoot),
    owner,
    browserHost: recipeBrowserHost(),
  })
  context.vars.seed = seed
  const result = runStep(reseed, context)
  if (result.status !== 'ok') {
    throw new Error(
      `worktree reseed failed at "${result.name}" (${result.phase}): ${result.detail || `exit ${result.exitCode ?? 'unknown'}`}`,
    )
  }
  return [`ran reseed step "${reseed.name}" with seed ${JSON.stringify(seed)}`]
}

export function treeReseedCommand(
  path: string,
  seed: string | undefined,
  presentation: { log(message: string): void },
): void {
  const registered = registeredRefreshTarget(path)
  if (resolvedPathsEqual(registered.treeRoot, registered.main)) {
    throw new Error(`${PLATFORM_SLUG} tree reseed refuses the main checkout ${registered.treeRoot}`)
  }
  withWorktreeLease(
    registered.project.path,
    registered.treeRoot,
    { session: sessionId(), what: `reseed worktree ${registered.treeRoot}` },
    () => {
      for (const message of reseedTree(registered.treeRoot, seed)) presentation.log(message)
    },
  )
}
