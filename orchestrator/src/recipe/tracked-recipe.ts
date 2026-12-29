// concern: tracked recipe execution
/** Executes validated tracked lifecycle plans and records the immutable recipe used by a tree. */

import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assertBranchRefMayBeCreated } from '../branch/branch-ref-guard.ts'
import { settleCreateTimeBranchCleanup } from '../branch/create-time-settlement.ts'
import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import type { ResolvedWorktreeTool } from '../project/projects.ts'
import { orchRunLabelForRun } from '../resources/docker-resources.ts'
import { settleClaims } from '../resources/resource-claims.ts'
import { RELEASE_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import {
  appendProvisioningPhases,
  measureProvisioningPhase,
  provisionMeasurementRecorder,
} from '../worktree/provisioning-measurement.ts'
import { type ProvisionSkip, provisionWorktree } from '../worktree/worktree-provision.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import {
  type ComposeSpawn,
  composeContext,
  createCompose,
  downCompose,
} from './compose-provision.ts'
import { composeProjectName } from './compose-provision-plan.ts'
import { createProvisionedDatabases, dropProvisionedDatabases } from './database-provision.ts'
import { prepareDatabaseTemplates } from './database-template.ts'
import { recipeBrowserHost } from './recipe-browser-host.ts'
import { assertRecipeExecutables } from './recipe-executable-preflight.ts'
import {
  compensationPlan,
  destroyPlan,
  lifecycleFailure,
  serveUndoPlan,
  sharedDeclarations,
  snapshotlessTeardown,
  teardownVars,
  trackedTeardownFailure,
} from './recipe-lifecycle.ts'
import { loadRecipeAtBase } from './recipe-loader.ts'
import {
  allocationEnvironmentVariable,
  creationRecipeSteps,
  type TrackedRecipe,
} from './recipe-schema.ts'
import { readSnapshot, readTreeRecipeSnapshot } from './recipe-snapshot.ts'
import {
  hostExecutableOnPath,
  runStep as kernelRunStep,
  runUndo as kernelRunUndo,
  type Step,
  type StepContext,
  type StepResult,
} from './recipe-step.ts'
import { databaseUrlSecrets, writeTrackedEnvFiles } from './tracked-env-files.ts'
import {
  changeTreeTrackedAllocator,
  type TrackedAllocator,
  trackedAllocator,
} from './tracked-recipe-allocation.ts'
import {
  startTrackedTeardownMainStack,
  stopTrackedTeardownMainStack,
} from './tracked-recipe-main-stack.ts'
import type {
  AllocationAttempt,
  RecipeAllocations,
  RecipeSnapshot,
} from './tracked-recipe-types.ts'
import {
  buildTrackedWorktreeAddArgv,
  type TrackedWorktreeAddInput,
  trackedWorktreeAddOptions,
} from './tracked-worktree-add.ts'

export type { TrackedAllocator } from './tracked-recipe-allocation.ts'
export type {
  AllocationAttempt,
  RecipeAllocations,
  RecipeSnapshot,
} from './tracked-recipe-types.ts'
export { changeTreeTrackedAllocator, trackedAllocator }

type StepRunner = (step: Step, context: StepContext) => StepResult

export function provisionTrackedDependencies(
  input: TrackedCreateInput,
  path: string,
  snapshot: RecipeSnapshot,
  projectName: string,
) {
  return measureProvisioningPhase(input.runId, 'dependency', 'declared dependencies', () => {
    const provision = () =>
      provisionWorktree(
        input.repoRoot,
        path,
        snapshot.recipe.provision ?? [],
        `tracked recipe "${snapshot.source.path}"`,
        undefined,
        provisionMeasurementRecorder(input.runId),
        {
          env: process.env,
          project: projectName,
          platform: process.platform,
          arch: process.arch,
          recordKey: (prepareKey) => {
            snapshot.prepareKey = prepareKey
            writeSnapshot(input.runId, snapshot)
          },
        },
      )
    return snapshot.recipe.provision?.some((entry) => entry.prepareCache) && input.withPrepareLock
      ? input.withPrepareLock(provision)
      : provision()
  })
}

function reportProvisionSkips(skipped: readonly { path: string; reason: string }[]): void {
  for (const entry of skipped)
    if (entry.reason !== 'missing source')
      console.error(`orch: provision skipped "${entry.path}": ${entry.reason}`)
}

function recordTrackedCreateSteps(runId: string, results: readonly StepResult[]): void {
  appendProvisioningPhases(
    runId,
    results.map((result) => ({
      phase: 'create',
      name: result.name,
      durationMs: result.durationMs,
    })),
  )
}

function writeTrackedEnvironment(
  input: TrackedCreateInput,
  recipe: TrackedRecipe,
  context: StepContext,
  secrets: Record<string, string>,
): StepResult | null {
  return measureProvisioningPhase(input.runId, 'env', 'env files', () =>
    writeTrackedEnvFiles(recipe, context, input.repoRoot, secrets),
  )
}

function renderedPlaceholder(name: string): string {
  if (name === 'main') return name
  if (name === 'tree_exists') return 'true'
  if (name === 'index') return '$BOTTEGA_INDEX'
  if (name === 'label') return '$BOTTEGA_RUN_LABEL'
  const allocation = name.match(/^(ports|db|alloc)\.(.+)$/)
  if (allocation) {
    return `$${allocationEnvironmentVariable(
      allocation[1] as 'ports' | 'db' | 'alloc',
      allocation[2]!,
    )}`
  }
  return `<${name}>`
}

function renderCommand(command: Step['run'], main: string): string {
  const render = (value: string) =>
    value.replace(/\{([^{}]+)\}/g, (_placeholder, name: string) => {
      const rendered = renderedPlaceholder(name)
      return rendered === 'main' ? main : rendered
    })
  const args = command.args.flatMap((arg) => {
    if (typeof arg === 'string') return [render(arg)]
    if ('expand' in arg) return ['<seed>']
    return [render(arg.value)]
  })
  return [render(command.command), ...args].join(' ')
}

/** Render serve declarations without executing them or requiring allocated values yet. */
export function renderTrackedRecipeNotes(recipe: TrackedRecipe, main: string): string {
  const entries = Object.entries(recipe.serve ?? {})
  const modes = entries.some(([mode]) => mode === 'default')
    ? [
        ...entries.filter(([mode]) => mode === 'default'),
        ...entries.filter(([mode]) => mode !== 'default'),
      ]
    : entries
  const lines: string[] = []
  for (const [mode, steps] of modes) {
    lines.push(`serve mode ${mode}:`)
    for (const step of steps) {
      lines.push(`  ${renderCommand(step.run, main)}   ${step.name}`)
      lines.push(`  stop: ${renderCommand(step.undo!, main)}`)
    }
  }
  if (modes.length) {
    lines.push('NEVER verify against a server you did not start for this worktree. Borrowing one')
    lines.push('tests a different branch and PASSES, which is worse than failing.')
  }
  const shared = sharedDeclarations(recipe)
  if (shared.length) {
    lines.push('shared declarations:')
    lines.push(...shared.map((declaration) => `  ${declaration}`))
  }
  return lines.join('\n')
}

/** Best-effort prompt notes from the same committed recipe source used by creation. */
export function trackedRecipeNotes(tool: ResolvedWorktreeTool, repoRoot: string): string {
  if (!tool.recipePath) return ''
  try {
    const loaded = loadRecipeAtBase({
      recipePath: tool.recipePath,
      repoRoot,
      recipeInferred: tool.recipeInferred,
    })
    return renderTrackedRecipeNotes(loaded.recipe, repoRoot)
  } catch {
    return ''
  }
}

export function recipeAllocationEnvironment(
  allocations: RecipeAllocations | undefined,
  rootRunId?: string,
): Record<string, string> {
  const environment: Record<string, string> = {}
  if (rootRunId !== undefined) environment.BOTTEGA_RUN_LABEL = orchRunLabelForRun(rootRunId)
  if (!allocations) return environment
  environment.BOTTEGA_INDEX = String(allocations.index)
  for (const [name, port] of Object.entries(allocations.ports)) {
    environment[allocationEnvironmentVariable('ports', name)] = String(port)
  }
  for (const [name, value] of Object.entries(allocations.databases ?? {})) {
    environment[allocationEnvironmentVariable('db', name)] = value
  }
  for (const [name, value] of Object.entries(allocations.strings)) {
    environment[allocationEnvironmentVariable('alloc', name)] = value
  }
  return environment
}

export function trackedRecipeVars(
  staticVars: Record<string, string>,
  allocations: RecipeAllocations,
  rootRunId: string,
  compose?: { projectName: string; explicitProjectName?: string },
): Record<string, string> {
  const vars: Record<string, string> = {
    ...staticVars,
    index: String(allocations.index),
    label: orchRunLabelForRun(rootRunId),
    tree_exists: 'true',
    ...(compose
      ? {
          'compose.project':
            compose.explicitProjectName ?? composeProjectName(compose.projectName, rootRunId),
        }
      : {}),
  }
  for (const [portName, port] of Object.entries(allocations.ports)) {
    vars[`ports.${portName}`] = String(port)
  }
  for (const [databaseName, value] of Object.entries(allocations.databases)) {
    vars[`db.${databaseName}`] = value
  }
  for (const [allocationName, value] of Object.entries(allocations.strings)) {
    vars[`alloc.${allocationName}`] = value
  }
  return vars
}

function composeVariableIdentity(
  recipe: TrackedRecipe,
  projectName: string | null | undefined,
  rootRunId: string | undefined,
): { projectName: string; rootRunId: string } | undefined {
  if (!recipe.compose || !projectName || rootRunId === undefined) return undefined
  return { projectName, rootRunId }
}

export function trackedRecipeEnvironment(runId: string): Record<string, string> {
  const stored = readTreeRecipeSnapshot(runId)
  return recipeAllocationEnvironment(stored.snapshot?.allocations, stored.rootRunId)
}

/** Exact loopback destinations allocated to one writing tree. */
export function trackedRecipeLoopbackAddresses(runId: string): string[] {
  const stored = readTreeRecipeSnapshot(runId)
  return Object.values(stored.snapshot?.allocations?.ports ?? {}).map((port) => `127.0.0.1:${port}`)
}

export type TrackedRecipeServiceFact = { name: string; addresses: string[] }

/** Expose declared service names and loopback addresses without owning worker prose. */
export function recipeServiceFacts(snapshot: RecipeSnapshot | null): TrackedRecipeServiceFact[] {
  if (!snapshot?.recipe.services?.length || !snapshot.allocations) return []
  return snapshot.recipe.services.map((service) => ({
    name: service.name,
    addresses: (service.ports ?? []).map(
      (name) => `${name}=127.0.0.1:${snapshot.allocations!.ports[name]}`,
    ),
  }))
}

export function trackedRecipeServiceFacts(runId: string): TrackedRecipeServiceFact[] {
  return recipeServiceFacts(readTreeRecipeSnapshot(runId).snapshot)
}

export function executeTrackedCreateSteps(
  recipe: TrackedRecipe,
  context: StepContext,
  runStep: StepRunner,
  runUndo: StepRunner,
): { failure: StepResult | null; compensation: StepResult[]; results: StepResult[] } {
  const results: StepResult[] = []
  for (const [index, step] of recipe.create.entries()) {
    const failure = runStep(step, context)
    results.push(failure)
    if (failure.status !== 'ok') {
      return {
        failure,
        compensation: compensationPlan(recipe, index).map((item) => runUndo(item, context)),
        results,
      }
    }
  }
  return { failure: null, compensation: [], results }
}

export function executeTrackedRefreshSteps(
  recipe: TrackedRecipe,
  context: StepContext,
  runStep: StepRunner,
): StepResult | null {
  for (const step of recipe.refresh ?? []) {
    const result = runStep(step, context)
    if (result.status !== 'ok') return result
  }
  return null
}

export function executeTrackedPreSteps(
  recipe: TrackedRecipe,
  context: StepContext,
  allocationAttempt: AllocationAttempt,
  allocator: TrackedAllocator,
  runStep: StepRunner,
): void {
  try {
    for (const step of recipe.pre ?? []) {
      const result = runStep(step, context)
      if (result.status !== 'ok') {
        throw new Error(
          `worktree pre-check failed at "${result.name}" (${result.phase}): ${result.detail}`,
        )
      }
    }
  } catch (error) {
    allocator.release(allocationAttempt, String((error as Error)?.message ?? error))
    throw error
  }
}

function writeSnapshot(runId: string, snapshot: RecipeSnapshot): void {
  db()
    .query(
      `UPDATE run SET recipe_snapshot=?, resource_teardown='pending'
       WHERE record_id=(SELECT COALESCE(parent_run_record_id,record_id) FROM run WHERE record_id=?)`,
    )
    .run(JSON.stringify(snapshot), runId)
}

function recordedRecipe(recipe: TrackedRecipe): TrackedRecipe {
  const recorded = { ...recipe }
  delete recorded.env
  return recorded
}

function liveDatabaseClaims(runId: string): number {
  return (
    db()
      .query(
        `SELECT COUNT(*) count FROM resource_claim
         WHERE root_run_record_id=(SELECT COALESCE(parent_run_record_id,record_id) FROM run WHERE record_id=?)
           AND kind='database' AND state='claimed'`,
      )
      .get(runId) as { count: number }
  ).count
}

export type TrackedCreateInput = {
  tool: ResolvedWorktreeTool
  repoRoot: string
  runId: string
  seed?: string
  key?: string
  baseRef?: string
  detached?: boolean
  existingBranch?: string
  mintedBranch?: string | null
  branch: string
  name: string
  path: string
  projectName?: string
  browserHost: string
  composeProjectName?: string
  attribute(worktree: Worktree): void
  verify(worktree: Worktree): void
  remove(worktree: Worktree): { removed: boolean; detail: string }
  removeProvisioned(worktree: Worktree): { removed: boolean; detail: string }
  withPrepareLock?(run: () => ProvisionSkip[]): ProvisionSkip[]
}

function prepareTrackedCreate(
  input: TrackedCreateInput,
  allocator: TrackedAllocator,
  runStep: StepRunner,
  beforePre?: (base: string, snapshot: RecipeSnapshot) => void,
): {
  base: string
  recipe: TrackedRecipe
  snapshot: RecipeSnapshot
  vars: Record<string, string>
  allocationAttempt: AllocationAttempt
  projectName: string
} {
  const loaded = loadRecipeAtBase({
    recipePath: input.tool.recipePath!,
    repoRoot: input.repoRoot,
    baseRef: input.baseRef,
    projectName: input.projectName,
    recipeInferred: input.tool.recipeInferred,
  })
  const projectName = input.projectName ?? '(unregistered)'
  assertRecipeExecutables(projectName, creationRecipeSteps(loaded.recipe), hostExecutableOnPath)
  const staticVars = {
    branch: input.branch,
    name: input.name,
    base: loaded.base,
    key: input.key ?? '',
    seed: input.seed ?? '',
    path: input.path,
    main: input.repoRoot,
    browser_host: input.browserHost,
  }
  const allocate = () => {
    const allocationAttempt = allocator.allocate({
      runId: input.runId,
      recipe: loaded.recipe,
      staticVars,
    })
    const snapshot = {
      ...loaded.snapshot,
      recipe: recordedRecipe(loaded.snapshot.recipe),
      allocations: allocationAttempt.allocations,
    }
    if (input.detached && beforePre) beforePre(loaded.base, snapshot)
    return { allocationAttempt, snapshot }
  }
  const { allocationAttempt, snapshot } =
    input.detached && beforePre ? writeTransaction(allocate) : allocate()
  const { allocations } = allocationAttempt
  const owner = readSnapshot(input.runId)
  const composeIdentity = composeVariableIdentity(loaded.recipe, owner.projectName, owner.rootRunId)
  const compose = composeIdentity
    ? { ...composeIdentity, explicitProjectName: input.composeProjectName }
    : undefined
  if (loaded.recipe.compose && !compose) {
    allocator.release(allocationAttempt, `run ${input.runId} has no registered project`)
    throw new Error(
      `run ${input.runId} has no registered project; attach it to a project and retry`,
    )
  }
  const vars = trackedRecipeVars(staticVars, allocations, owner.rootRunId, compose)
  if (!input.detached && beforePre) beforePre(loaded.base, snapshot)
  executeTrackedPreSteps(
    loaded.recipe,
    { treeRoot: input.repoRoot, vars: { ...vars, tree_exists: 'false' } },
    allocationAttempt,
    allocator,
    runStep,
  )
  return {
    base: loaded.base,
    recipe: loaded.recipe,
    snapshot,
    vars,
    allocationAttempt,
    projectName: owner.projectName ?? input.projectName ?? '(unregistered)',
  }
}

function failTrackedCreation(input: {
  createInput: TrackedCreateInput
  worktree: Worktree
  snapshot: RecipeSnapshot
  allocationAttempt: AllocationAttempt
  allocator: TrackedAllocator
  creation: { failure: StepResult; compensation: StepResult[] }
}): never {
  const result = input.creation.failure
  const undoFailure = lifecycleFailure(input.creation.compensation)
  const setup = `worktree setup failed at "${result.name}" (${
    result.recipePhase ? `phase ${result.recipePhase}` : result.phase
  }): ${result.detail}`
  if (!undoFailure) {
    const removal = input.createInput.remove(input.worktree)
    settleCreateTimeBranchCleanup(input.worktree, input.createInput.runId)
    if (removal.removed) {
      writeTransaction(() => {
        const database = db()
        const run = database
          .query(
            'SELECT COALESCE(parent_run_record_id,record_id) root_id FROM run WHERE record_id=?',
          )
          .get(input.createInput.runId) as { root_id: string } | null
        database
          .query('UPDATE run SET worktree=NULL WHERE record_id=? AND worktree=?')
          .run(input.createInput.runId, input.worktree.path)
        if (run) {
          settleClaims(database, {
            rootRunId: run.root_id,
            kind: 'worktree',
            state: 'released',
            settledAt: nowIso(),
            detail: setup,
            by: { verb: 'tracked-recipe:createTrackedRecipe', session: sessionId() },
            allocationKey: input.worktree.path,
          })
        }
      })
      input.allocator.release(input.allocationAttempt, setup)
      throw new Error(setup)
    }
    writeSnapshot(input.createInput.runId, input.snapshot)
    throw new Error(
      `${setup}; removal failed: ${removal.detail}; tree retained at ${input.createInput.path}`,
    )
  }
  writeSnapshot(input.createInput.runId, input.snapshot)
  throw new Error(
    `${setup}; compensation failed at "${undoFailure.name}" (${undoFailure.recipePhase ? `phase ${undoFailure.recipePhase}` : 'undo'}): ${undoFailure.detail}; tree retained at ${input.createInput.path}`,
  )
}

type PreparedComposeContext = Extract<ReturnType<typeof composeContext>, { ok: true }>['context']
type PreparedTrackedCreate = ReturnType<typeof prepareTrackedCreate>

function prepareTrackedWorktreeAdd(input: TrackedCreateInput, branch: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  if (!input.detached && !input.existingBranch) assertBranchRefMayBeCreated(input.repoRoot, branch)
}

function compensatedFailure(detail: string, compensation: StepResult[]): Error {
  const undoFailure = lifecycleFailure(compensation)
  return new Error(`${detail}${undoFailure ? `; compensation failed: ${undoFailure.detail}` : ''}`)
}

type TrackedProvisioningResult =
  | { ok: true }
  | { ok: false; creation: { failure: StepResult; compensation: StepResult[] } }

function failedProvisionStep(
  name: string,
  detail: string,
  recipePhase?: StepResult['recipePhase'],
): StepResult {
  return {
    name,
    phase: 'run',
    status: 'failed',
    exitCode: null,
    argv: null,
    detail,
    durationMs: 0,
    ...(recipePhase ? { recipePhase } : {}),
  }
}

function prepareTrackedProvisionEnvironment(
  createInput: TrackedCreateInput,
  prepared: PreparedTrackedCreate,
  context: { treeRoot: string; vars: Record<string, string> },
): StepResult | null {
  try {
    reportProvisionSkips(
      provisionTrackedDependencies(
        createInput,
        createInput.path,
        prepared.snapshot,
        prepared.projectName,
      ),
    )
  } catch (cause) {
    return failedProvisionStep(
      'provision',
      String((cause as Error)?.message ?? cause),
      prepared.recipe.provision?.some((entry) => entry.recipePhase === 'prepare')
        ? 'prepare'
        : undefined,
    )
  }
  const urls = databaseUrlSecrets(
    prepared.recipe,
    prepared.snapshot.allocations?.databases ?? {},
    createInput.repoRoot,
    context.vars.label!,
  )
  if (!urls.ok) return urls.result
  return writeTrackedEnvironment(createInput, prepared.recipe, context, urls.secrets)
}

function prepareTrackedDatabaseTemplates(
  createInput: TrackedCreateInput,
  prepared: PreparedTrackedCreate,
  context: { treeRoot: string; vars: Record<string, string> },
): StepResult | null {
  const templates = prepareDatabaseTemplates({
    recipe: prepared.recipe,
    project: createInput.projectName ?? '(unregistered)',
    projectRoot: createInput.repoRoot,
    treeRoot: createInput.path,
    vars: prepared.vars,
  })
  if (templates.failure) return templates.failure
  prepared.recipe = templates.recipe
  prepared.snapshot.recipe = recordedRecipe(templates.recipe)
  prepared.snapshot.templateHashes = templates.hashes
  if (!Object.keys(templates.hashes).length) return null
  const childUrls = databaseUrlSecrets(
    prepared.recipe,
    prepared.snapshot.allocations?.databases ?? {},
    createInput.repoRoot,
    context.vars.label!,
  )
  if (!childUrls.ok) return childUrls.result
  const envFailure = writeTrackedEnvironment(
    createInput,
    prepared.recipe,
    context,
    childUrls.secrets,
  )
  if (envFailure) return envFailure
  writeSnapshot(createInput.runId, prepared.snapshot)
  return null
}

/** The provisioning sequence shared by new and already-hosted tracked trees. */
function runTrackedProvisioning(input: {
  createInput: TrackedCreateInput
  prepared: PreparedTrackedCreate
  runStep: StepRunner
  runUndo: StepRunner
  composeSpawn?: ComposeSpawn
  measured: boolean
}): TrackedProvisioningResult {
  const { createInput, prepared } = input
  const phase = <T>(stage: 'compose' | 'database', label: string, run: () => T): T =>
    input.measured ? measureProvisioningPhase(createInput.runId, stage, label, run) : run()
  const context = { treeRoot: createInput.path, vars: prepared.vars }
  const environmentFailure = prepareTrackedProvisionEnvironment(createInput, prepared, context)
  if (environmentFailure)
    return { ok: false, creation: { failure: environmentFailure, compensation: [] } }

  const templateFailure = prepareTrackedDatabaseTemplates(createInput, prepared, context)
  if (templateFailure)
    return { ok: false, creation: { failure: templateFailure, compensation: [] } }

  let composeValue: PreparedComposeContext | null = null
  if (prepared.recipe.compose) {
    const composePrepared = composeContext({
      runId: createInput.runId,
      treeRoot: createInput.path,
      explicitProjectName: createInput.composeProjectName,
    })
    if (!composePrepared.ok)
      return { ok: false, creation: { failure: composePrepared.failure, compensation: [] } }
    const compose = phase('compose', 'compose', () =>
      createCompose(prepared.recipe, composePrepared.context, input.composeSpawn, () => {
        prepared.snapshot.composeOwnership = true
        writeSnapshot(createInput.runId, prepared.snapshot)
      }),
    )
    prepared.snapshot.composeOwnership = compose.owned
    if (compose.step.status !== 'ok')
      return {
        ok: false,
        creation: {
          failure: compose.step,
          compensation: compose.owned
            ? [downCompose(prepared.recipe, composePrepared.context, compose.owned)]
            : [],
        },
      }
    composeValue = composePrepared.context
  } else prepared.snapshot.composeOwnership = false

  const databaseContext = {
    projectRoot: createInput.repoRoot,
    treeRoot: createInput.path,
    allocations: prepared.snapshot.allocations!.databases,
  }
  const databases = phase('database', 'provisioned databases', () =>
    createProvisionedDatabases(prepared.recipe, databaseContext, undefined, (key, owned) => {
      prepared.snapshot.databaseOwnership ??= {}
      prepared.snapshot.databaseOwnership[key] = owned
      writeSnapshot(createInput.runId, prepared.snapshot)
    }),
  )
  prepared.snapshot.databaseOwnership = databases.ownership
  const composeDown = () =>
    composeValue
      ? [downCompose(prepared.recipe, composeValue, prepared.snapshot.composeOwnership)]
      : []
  if (databases.failure)
    return {
      ok: false,
      creation: {
        failure: databases.failure,
        compensation: [...composeDown(), ...databases.compensation],
      },
    }

  const creation = executeTrackedCreateSteps(prepared.recipe, context, input.runStep, input.runUndo)
  recordTrackedCreateSteps(createInput.runId, creation.results)
  if (creation.failure)
    return {
      ok: false,
      creation: {
        failure: creation.failure,
        compensation: [
          ...creation.compensation,
          ...composeDown(),
          ...dropProvisionedDatabases(
            prepared.recipe,
            databaseContext,
            prepared.snapshot.databaseOwnership,
          ),
        ],
      },
    }
  writeSnapshot(createInput.runId, prepared.snapshot)
  return { ok: true }
}

/** Build the one git worktree-add shape used by every tracked creation form. */
export function trackedWorktreeAddArgv(input: TrackedWorktreeAddInput): string[] {
  return buildTrackedWorktreeAddArgv(input)
}

/**
 * Missing optional sources are expected; retain diagnostics for every other
 * provisioning skip.
 */
export function createTrackedRecipe(
  input: TrackedCreateInput,
  runStep: StepRunner = kernelRunStep,
  runUndo: StepRunner = kernelRunUndo,
  allocator: TrackedAllocator = trackedAllocator,
  composeSpawn?: ComposeSpawn,
): Worktree {
  const { branch, path } = input
  if (existsSync(path))
    throw new Error(`worktree ${path} already exists; run ${input.runId} would overwrite it`)

  const prepared = prepareTrackedCreate(input, allocator, runStep)
  prepared.snapshot.composeProjectName = input.composeProjectName
  const { base, snapshot } = prepared

  try {
    prepareTrackedWorktreeAdd(input, branch, path) // branch-ref-guard: assertBranchRefMayBeCreated
    git(
      trackedWorktreeAddArgv({
        branch,
        path,
        base,
        detached: Boolean(input.detached),
        existingBranch: Boolean(input.existingBranch),
        ...trackedWorktreeAddOptions(prepared.recipe),
      }),
      input.repoRoot,
    )
  } catch (error) {
    // No worktree claim exists yet, so nothing else would ever release these.
    allocator.release(prepared.allocationAttempt, String((error as Error)?.message ?? error))
    throw error
  }
  const worktree: Worktree = {
    path,
    branch: input.detached ? '' : branch,
    base,
    repoRoot: input.repoRoot,
    source: 'recipe',
    mintedBranch: input.detached || input.existingBranch ? null : branch,
  }
  input.attribute(worktree)
  const provisioned = runTrackedProvisioning({
    createInput: input,
    prepared,
    runStep,
    runUndo,
    composeSpawn,
    measured: true,
  })
  if (!provisioned.ok)
    failTrackedCreation({
      createInput: input,
      worktree,
      snapshot,
      allocationAttempt: prepared.allocationAttempt,
      allocator,
      creation: provisioned.creation,
    })
  try {
    measureProvisioningPhase(input.runId, 'verify', 'worktree', () => input.verify(worktree))
  } catch (error) {
    input.removeProvisioned(worktree)
    settleCreateTimeBranchCleanup(worktree, input.runId)
    throw error
  }
  return worktree
}

/** Provision a git tree already created and owned by a hosted change resource. */
export function provisionTrackedRecipeInExistingTree(
  input: TrackedCreateInput,
  runStep: StepRunner = kernelRunStep,
  runUndo: StepRunner = kernelRunUndo,
  allocator: TrackedAllocator = trackedAllocator,
  composeSpawn?: ComposeSpawn,
): Worktree {
  if (!existsSync(input.path))
    throw new Error(`change tree ${input.path} is absent; recreate it and retry`)
  const worktree: Worktree = {
    path: input.path,
    branch: input.detached ? '' : input.branch,
    base: '',
    repoRoot: input.repoRoot,
    source: 'recipe',
    mintedBranch: input.detached
      ? null
      : input.mintedBranch === undefined
        ? input.existingBranch
          ? null
          : input.branch
        : input.mintedBranch,
  }
  const prepared = prepareTrackedCreate(input, allocator, runStep, (base, snapshot) => {
    worktree.base = base
    snapshot.composeProjectName = input.composeProjectName
    writeSnapshot(input.runId, snapshot)
    input.attribute(worktree)
  })
  try {
    const provisioned = runTrackedProvisioning({
      createInput: input,
      prepared,
      runStep,
      runUndo,
      composeSpawn,
      measured: false,
    })
    if (!provisioned.ok) {
      const { failure, compensation } = provisioned.creation
      const detail = input.detached
        ? `worktree setup failed at "${failure.name}": ${failure.detail}`
        : failure.detail
      throw compensatedFailure(detail, compensation)
    }
    input.verify(worktree)
    return worktree
  } catch (error) {
    writeSnapshot(input.runId, prepared.snapshot)
    throw error
  }
}

function settleTrackedTeardown(runId: string): void {
  writeTransaction(() => {
    const owner = db()
      .query(
        'SELECT COALESCE(parent_run_record_id,record_id) root_run_record_id FROM run WHERE record_id=?',
      )
      .get(runId) as { root_run_record_id: string } | null
    if (!owner) return
    settleClaims(db(), {
      rootRunId: owner.root_run_record_id,
      kind: 'database',
      state: 'released',
      settledAt: nowIso(),
      detail: 'tracked recipe teardown completed',
      by: { verb: 'tracked-recipe:teardownTrackedRecipe', session: sessionId() },
    })
    db()
      .query(
        "UPDATE run SET resource_teardown='done' WHERE record_id=? AND resource_teardown='pending'",
      )
      .run(owner.root_run_record_id)
  })
}

function runRecipeTeardownSteps(
  recipe: TrackedRecipe,
  context: StepContext,
  input: { runStep: StepRunner; runUndo: StepRunner; changeTree?: boolean; worktree: Worktree },
): StepResult[] {
  const { runStep, runUndo } = input
  const results = serveUndoPlan(recipe).map((step) => runUndo(step, context))
  for (const { step, phase } of destroyPlan(recipe))
    results.push(phase === 'run' ? runStep(step, context) : runUndo(step, context))
  if (input.changeTree) {
    const preContext = { ...context, treeRoot: input.worktree.repoRoot }
    for (const step of [...(recipe.pre ?? [])].reverse())
      if (step.undo) results.push(runUndo(step, preContext))
  }
  return results
}

function runTrackedTeardown(input: {
  runId: string
  worktree: Worktree
  stored: {
    snapshot: RecipeSnapshot
    key: string | null
    seed: string | null
    rootRunId?: string
    projectName?: string | null
  }
  treeExists: boolean
  changeTree?: boolean
  runStep: StepRunner
  runUndo: StepRunner
}): { results: StepResult[]; stopFailure: string | null; stopNote: string | null } {
  const { runId, worktree, stored, treeExists, runStep } = input
  let mainStack: ReturnType<typeof startTrackedTeardownMainStack> | null = null
  let temporaryCwd: string | null = null
  const results: StepResult[] = []
  let stopFailure: string | null = null
  let stopNote: string | null = null
  try {
    mainStack = startTrackedTeardownMainStack(worktree)
    const vars = teardownVars({
      path: worktree.path,
      branch: worktree.branch,
      base: stored.snapshot.source.commit,
      key: stored.key,
      seed: stored.seed,
      main: worktree.repoRoot,
      label: orchRunLabelForRun(stored.rootRunId ?? readSnapshot(runId).rootRunId),
      treeExists,
      browserHost: recipeBrowserHost(),
      allocations: stored.snapshot.allocations,
      compose: composeVariableIdentity(
        stored.snapshot.recipe,
        stored.projectName,
        stored.rootRunId,
      ),
    })
    temporaryCwd = treeExists ? null : mkdtempSync(join(tmpdir(), 'orch-teardown-'))
    const context = { treeRoot: temporaryCwd ?? worktree.path, vars }
    results.push(...runRecipeTeardownSteps(stored.snapshot.recipe, context, input))
    if (stored.snapshot.recipe.compose) {
      const preparedComposeContext = composeContext({
        runId,
        treeRoot: worktree.path,
        commandRoot: context.treeRoot,
        treeExists,
        explicitProjectName: stored.snapshot.composeProjectName,
      })
      results.push(
        preparedComposeContext.ok
          ? downCompose(
              stored.snapshot.recipe,
              preparedComposeContext.context,
              stored.snapshot.composeOwnership,
            )
          : preparedComposeContext.failure,
      )
    }
    results.push(
      ...dropProvisionedDatabases(
        stored.snapshot.recipe,
        {
          projectRoot: worktree.repoRoot,
          treeRoot: worktree.path,
          commandRoot: context.treeRoot,
          allocations: stored.snapshot.allocations?.databases ?? {},
        },
        stored.snapshot.databaseOwnership,
        undefined,
        db().query('SELECT 1 FROM run WHERE record_id=? AND job=?').get(runId, RELEASE_TREE_JOB) !==
          null,
      ),
    )
    for (const step of stored.snapshot.recipe.verifyDown ?? []) results.push(runStep(step, context))
  } finally {
    if (temporaryCwd) rmSync(temporaryCwd, { recursive: true, force: true })
    if (mainStack) {
      const stopped = stopTrackedTeardownMainStack(mainStack)
      stopFailure = stopped.failure
      stopNote = stopped.note
    }
  }
  return { results, stopFailure, stopNote }
}

export function teardownTrackedRecipe(
  input: {
    runId: string
    worktree: Worktree
    remove(): { removed: boolean; detail: string }
    stored?: {
      snapshot: RecipeSnapshot | null
      key: string | null
      seed: string | null
      rootRunId?: string
      projectName?: string | null
    }
    treeExists?: boolean
    changeTree?: boolean
    liveDatabaseClaims?: number
  },
  runStep: StepRunner = kernelRunStep,
  runUndo: StepRunner = kernelRunUndo,
): { removed: boolean; detail: string } {
  const stored = input.stored ?? readSnapshot(input.runId)
  if (!stored.snapshot) {
    const liveDatabases = input.liveDatabaseClaims ?? liveDatabaseClaims(input.runId)
    if (snapshotlessTeardown(liveDatabases) === 'keep') {
      return {
        removed: false,
        detail: `tracked recipe tree has no recorded recipe snapshot and ${liveDatabases} live database claim(s); kept`,
      }
    }
    const removal = input.remove()
    return removal.removed
      ? {
          ...removal,
          detail: `${removal.detail}; no recorded recipe snapshot, removed as a plain tree`,
        }
      : removal
  }
  const treeExists = input.treeExists ?? existsSync(input.worktree.path)
  const { results, stopFailure, stopNote } = runTrackedTeardown({
    runId: input.runId,
    worktree: input.worktree,
    stored: { ...stored, snapshot: stored.snapshot },
    treeExists,
    changeTree: input.changeTree,
    runStep,
    runUndo,
  })
  const failure = trackedTeardownFailure(results, stopFailure, stopNote)
  if (failure) return { removed: false, detail: failure }
  settleTrackedTeardown(input.runId)
  const removal = input.remove()
  return stopNote ? { ...removal, detail: `${removal.detail}; ${stopNote}` } : removal
}
