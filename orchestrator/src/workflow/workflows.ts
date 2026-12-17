import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { db, sessionId, writableDb } from '../database/db.ts'
import { projectByName, projects } from '../project/projects.ts'
import { effectiveProjectSpace } from '../project-space.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { applyWorkflowWriteResponse } from '../record/record-cache-workflow.ts'
import { applyRecordWriteAuthority } from '../record/record-write-authority.ts'
import { workerStoreWriteRefusal } from '../worker-store-write.ts'
import {
  type AutonomyPreset,
  autonomyPresets,
  builtInAutonomyScope,
  catalogueStepsForAutonomy,
  resolveAutonomy,
  type WorkflowAutonomyResolution,
} from './autonomy.ts'
import {
  compatibleCatalogueStep,
  productionStepCatalogue,
  type StepCatalogueDefinition,
  selectedStepCatalogue,
  sharedStepCataloguePromotionPorts,
} from './step-catalogue.ts'
import { type VersionEvent, versionedLifecycle } from './versioned-lifecycle.ts'
import { missingWorkflowArguments, refuseUnknownWorkflowArgument } from './workflow-arguments.ts'
import { assertAutonomyCoverage } from './workflow-autonomy-coverage.ts'
import { autonomyNoticeOutput } from './workflow-autonomy-output.ts'
import { BUILT_IN_WORKFLOW_AUTHOR } from './workflow-built-ins.ts'
import type { WorkflowDefinition, WorkflowMode, WorkflowModeStep } from './workflow-definition.ts'
import { workflowHostedSpace } from './workflow-hosted-space.ts'
import {
  mergedChangeSources,
  resolveWorkflowProjectFacts,
  stepNeedsCloseState,
  workflowCompositionFactExtras,
  workflowCompositionFactNeeds,
} from './workflow-project-facts.ts'
import { workflowReadSpaceFor } from './workflow-read-space.ts'
import { checkWorkflowRendering, renderCheckRefusal } from './workflow-render-check.ts'
import { workflowPromotionReport } from './workflow-shared-promotion.ts'
import { promoteSharedWorkflow } from './workflow-shared-promotion-store.ts'
import type { WorkflowModeStepList } from './workflow-step-reference.ts'
import {
  type ExpandedMode,
  expandWorkflowModeSteps,
  expandWorkflowSteps,
  inspectWorkflowSteps,
  isConditionalStep,
  isSequenceReference,
  workflowConditionErrors,
  workflowModeStepError,
  workflowStepSuccessor,
} from './workflow-step-sequences.ts'
import {
  keylessTrackerActionMetadata,
  resolveWorkflowStepExpectedStatus,
  resolveWorkflowStepFloors,
  resolveWorkflowStepTemplates,
  resolveWorkflowTemplate,
} from './workflow-template.ts'
import {
  selectCatalogueVersion,
  selectWorkflowVersion,
  type WorkflowNeeds,
  type WorkflowSelection,
} from './workflow-version-selection.ts'

export type { WorkflowDefinition } from './workflow-definition.ts'

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) => (typeof value === 'string' ? value : '')
const WORKFLOW_PROMPT_ARGUMENT_NAMES = new Set(['mode', 'project', 'autonomy'])
const workflowPromptArgumentNameErrors = (name: unknown): string[] =>
  typeof name === 'string' && WORKFLOW_PROMPT_ARGUMENT_NAMES.has(name)
    ? [`argument name "${name}" is reserved for the workflow prompt`]
    : []

const workflowDefaultPresetErrors = (preset: unknown): string[] =>
  preset === undefined ||
  (typeof preset === 'string' && autonomyPresets.includes(preset as AutonomyPreset))
    ? []
    : ['defaultPreset must be manual, guided, or autonomous']

function workflowArgumentErrors(argument: unknown, index: number): string[] {
  if (!object(argument)) return [`argument ${index + 1} must be an object`]
  const name = text(argument.name)
  return [
    ...(typeof argument.name === 'string'
      ? workflowPromptArgumentNameErrors(argument.name)
      : [`argument ${index + 1} name must be a string`]),
    ...(typeof argument.required === 'boolean'
      ? []
      : [`argument "${name}" required must be a boolean`]),
    ...(typeof argument.description === 'string'
      ? []
      : [`argument "${name}" description must be a string`]),
    ...(argument.rebind === undefined || typeof argument.rebind === 'boolean'
      ? []
      : [`argument "${name}" rebind must be a boolean`]),
    ...(argument.name === 'key' && argument.rebind !== undefined
      ? ['argument "key" cannot declare rebind']
      : []),
  ]
}

function workflowModeRequirementErrors(mode: Record<string, unknown>, args: unknown[]): string[] {
  if (mode.requires === undefined) return []
  if (!Array.isArray(mode.requires) || mode.requires.some((name) => typeof name !== 'string'))
    return [`mode "${text(mode.slug)}" requires must be a string array`]
  const argumentNames = new Set(
    args.flatMap((argument) =>
      object(argument) && typeof argument.name === 'string' ? [argument.name] : [],
    ),
  )
  return mode.requires.flatMap((name) =>
    argumentNames.has(name)
      ? []
      : [`mode "${text(mode.slug)}" requires undeclared argument "${name}"`],
  )
}

function workflowCatalogue(
  d: Database | undefined,
  knownCatalogue: StepCatalogueDefinition | undefined,
  errors: string[],
): StepCatalogueDefinition | null {
  if (knownCatalogue) return knownCatalogue
  if (!d) return null
  try {
    return productionStepCatalogue(d).definition
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
    return null
  }
}

function workflowModeReferenceErrors(
  mode: Record<string, unknown>,
  catalogue: StepCatalogueDefinition | null,
): string[] {
  const slug = text(mode.slug)
  if (!Array.isArray(mode.steps) || mode.steps.length === 0)
    return [`mode "${slug}" must contain at least one step`]
  if (!catalogue) return []
  const entries = mode.steps.filter(
    (entry): entry is WorkflowModeStep =>
      typeof entry === 'string' || isSequenceReference(entry) || isConditionalStep(entry),
  )
  const stepNames = new Set(catalogue.steps.map((step) => step.slug))
  const inspection = inspectWorkflowSteps(entries, catalogue.sequences ?? [], stepNames)
  if (inspection.missingSequences.length)
    return [
      `mode "${slug}" sequence "${inspection.missingSequences[0]}" is absent from the catalogue; add and promote that sequence, or edit the workflow mode to remove the reference`,
    ]
  const missing = inspection.missingSteps.map(
    (ref) =>
      `mode "${slug}" references missing step "${ref}"; add and promote that catalogue step, or edit the workflow mode`,
  )
  return [
    ...missing,
    ...inspection.invalidOmissions.map(
      ({ sequence, step }) =>
        `mode "${slug}" sequence "${sequence}" cannot omit non-member step "${step}"; remove it from omit`,
    ),
    ...(inspection.duplicateSteps.length
      ? [
          `mode "${slug}" expands to duplicate step ${inspection.duplicateSteps.map((ref) => `"${ref}"`).join(', ')}; edit its step and sequence references so each step appears once`,
        ]
      : []),
    ...workflowConditionErrors(slug, inspection.detailed, catalogue.steps),
  ]
}

export function validateWorkflowDefinition(
  value: unknown,
  d?: Database,
  knownCatalogue?: StepCatalogueDefinition,
): string[] {
  const errors: string[] = []
  if (!object(value)) return ['definition must be an object']
  if (typeof value.title !== 'string') errors.push('title must be a string')
  else if (!value.title.trim()) errors.push('title must be non-empty')
  if (typeof value.description !== 'string') errors.push('description must be a string')
  errors.push(...workflowDefaultPresetErrors(value.defaultPreset))
  const args = Array.isArray(value.arguments) ? value.arguments : []
  const modes = Array.isArray(value.modes) ? value.modes : []
  if (!Array.isArray(value.arguments)) errors.push('arguments must be an array')
  if (!Array.isArray(value.modes)) errors.push('modes must be an array')
  if ('steps' in value) errors.push('steps belongs in the shared step catalogue')

  for (const [index, argument] of args.entries())
    errors.push(...workflowArgumentErrors(argument, index))
  for (const [index, mode] of modes.entries()) {
    if (!object(mode)) {
      errors.push(`mode ${index + 1} must be an object`)
      continue
    }
    if (typeof mode.slug !== 'string') errors.push(`mode ${index + 1} slug must be a string`)
    if (typeof mode.title !== 'string')
      errors.push(`mode "${text(mode.slug)}" title must be a string`)
    if (mode.default !== undefined && typeof mode.default !== 'boolean')
      errors.push(`mode "${text(mode.slug)}" default must be a boolean`)
    if (mode.entry !== undefined && typeof mode.entry !== 'string')
      errors.push(`mode "${text(mode.slug)}" entry must be a string`)
    errors.push(...workflowModeRequirementErrors(mode, args))
    if (!Array.isArray(mode.steps)) errors.push(`mode "${text(mode.slug)}" steps must be an array`)
    else
      for (const entry of mode.steps) {
        const error = workflowModeStepError(entry)
        if (error) errors.push(`mode "${text(mode.slug)}" ${error}`)
      }
  }

  const checkSlugs = (items: unknown[], kind: string) => {
    const seen = new Set<string>()
    for (const item of items) {
      const slug = object(item) ? text(item.slug) : ''
      if (!SLUG.test(slug)) errors.push(`${kind} slug "${slug}" is not well-formed`)
      if (seen.has(slug)) errors.push(`duplicate ${kind} slug "${slug}"`)
      seen.add(slug)
    }
  }
  checkSlugs(
    args.map((arg) => (object(arg) ? { slug: arg.name } : arg)),
    'argument',
  )
  checkSlugs(modes, 'mode')

  const defaults = modes.filter((mode) => object(mode) && mode.default === true)
  if (defaults.length > 1) errors.push('exactly one default mode is allowed')
  if (defaults.length === 0) {
    for (const mode of modes) {
      if (!object(mode) || !text(mode.entry).trim()) {
        errors.push(
          `mode "${object(mode) ? text(mode.slug) : ''}" needs an entry question when there is no default`,
        )
      }
    }
  } else {
    for (const mode of modes) {
      if (object(mode) && text(mode.entry).trim()) {
        errors.push(
          `mode "${text(mode.slug)}" has an unreachable entry question beside a default mode`,
        )
      }
    }
  }

  const catalogue = workflowCatalogue(d, knownCatalogue, errors)
  for (const mode of modes) {
    if (!object(mode)) continue
    errors.push(...workflowModeReferenceErrors(mode, catalogue))
  }
  return [...new Set(errors)]
}

function requireValid(
  value: unknown,
  d?: Database,
  knownCatalogue?: StepCatalogueDefinition,
): asserts value is WorkflowDefinition {
  const errors = validateWorkflowDefinition(value, d, knownCatalogue)
  if (errors.length)
    throw new Error(`invalid workflow definition:\n${errors.map((e) => `- ${e}`).join('\n')}`)
}

function catalogueReferenceRefusal(
  workflowSlug: string,
  definition: WorkflowDefinition,
  catalogue: StepCatalogueDefinition,
  selectedMode?: string,
): string | null {
  const catalogueSlugs = new Set(catalogue.steps.map((step) => step.slug))
  const missing: { slug: string; steps: string[] }[] = []
  for (const mode of definition.modes.filter(
    (mode) => selectedMode === undefined || mode.slug === selectedMode,
  )) {
    const inspection = inspectWorkflowSteps(mode.steps, catalogue.sequences ?? [], catalogueSlugs)
    if (inspection.missingSequences.length)
      return `workflow "${workflowSlug}" mode "${mode.slug}" sequence "${inspection.missingSequences[0]}" is absent from the catalogue; add and promote that sequence, or edit the workflow mode to remove the reference`
    if (inspection.duplicateSteps.length)
      return `workflow "${workflowSlug}" mode "${mode.slug}" expands to duplicate step ${inspection.duplicateSteps.map((step) => `"${step}"`).join(', ')}; edit its step and sequence references so each step appears once`
    if (inspection.invalidOmissions.length) {
      const invalid = inspection.invalidOmissions[0]!
      return `workflow "${workflowSlug}" mode "${mode.slug}" sequence "${invalid.sequence}" cannot omit non-member step "${invalid.step}"; remove it from omit`
    }
    const conditionErrors = workflowConditionErrors(mode.slug, inspection.detailed, catalogue.steps)
    if (conditionErrors.length) return conditionErrors[0]!
    if (inspection.missingSteps.length)
      missing.push({ slug: mode.slug, steps: inspection.missingSteps })
  }
  if (!missing.length) return null
  return [
    `workflow "${workflowSlug}" names steps absent from the production catalogue:`,
    ...missing.map(
      (mode) => `- mode "${mode.slug}": ${mode.steps.map((step) => `"${step}"`).join(', ')}`,
    ),
    'fix: promote a catalogue step with that slug, or set the workflow to a mode that does not use it',
  ].join('\n')
}
function requireSlug(slug: string): void {
  if (!SLUG.test(slug))
    throw new Error(
      'invalid slug; use 1-64 lowercase letters, digits, or hyphens, starting with a letter or digit',
    )
}
function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name} is required`)
  return value.trim()
}
function assertWorkflowWriteAllowed(operation: string): void {
  const refusal = workerStoreWriteRefusal('workflow', operation, process.env)
  if (refusal) throw new Error(refusal)
}

type VersionRow = {
  record_id: string
  workflow_record_id: string
  slug: string
  n: number
  status: 'draft' | 'production' | 'retired'
  definition: string
  author: string
  reason: string
  created_at: string
  promoted_at: string | null
  retired_at: string | null
}
function versionRow(
  slug: string,
  n: number | undefined,
  d: Database,
  spaceId: string | null,
): VersionRow {
  // Unqualified show prefers production, then the newest draft, then the
  // newest retired. A newer draft must not shadow live production.
  const where =
    n === undefined
      ? `ORDER BY CASE status WHEN 'production' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, n DESC LIMIT 1`
      : `AND v.n=?`
  const row = d
    .query(
      `SELECT v.*, w.slug FROM workflow_version v JOIN workflow w ON w.record_id=v.workflow_record_id WHERE w.slug=? AND w.space_id IS ? AND v.superseded_at IS NULL ${where}`,
    )
    .get(...(n === undefined ? [slug, spaceId] : [slug, spaceId, n])) as VersionRow | null
  if (!row)
    throw new Error(
      `${n === undefined ? `unknown workflow "${slug}"` : `workflow "${slug}" has no version ${n}`}${spaceId === null ? '' : ` in hosted space ${spaceId}`}`,
    )
  return row
}
const parseVersion = (row: VersionRow) => ({
  ...row,
  definition: JSON.parse(row.definition) as WorkflowDefinition,
})

function productionVersionRow(slug: string, d: Database, spaceId: string | null): VersionRow {
  const row = d
    .query(`SELECT v.*, w.slug FROM workflow_version v
    JOIN workflow w ON w.record_id=v.workflow_record_id
    WHERE w.slug=? AND w.space_id IS ? AND v.status='production' AND v.superseded_at IS NULL`)
    .get(slug, spaceId) as VersionRow | null
  if (!row)
    throw new Error(
      `workflow "${slug}" has no production version${spaceId === null ? '' : ` in hosted space ${spaceId}`}; promote one`,
    )
  return row
}

function workflowSlugs(d: Database, spaceId: string | null): string[] {
  return (
    d.query('SELECT slug FROM workflow WHERE space_id IS ? ORDER BY slug').all(spaceId) as {
      slug: string
    }[]
  ).map(({ slug }) => slug)
}

/**
 * Every workflow a space resolves, with the title of its selected version.
 *
 * A workflow with no production and no draft version has nothing left to run, so it is left out
 * unless `retired` asks for the rows whose only versions are retired.
 */
export function listResolvedWorkflows(spaceId: string | null, d: Database = db(), retired = false) {
  return workflowSlugs(d, spaceId).flatMap((slug) => {
    const row = d
      .query(`SELECT w.record_id,w.slug,
    (SELECT n FROM workflow_version WHERE workflow_record_id=w.record_id AND status='production' AND superseded_at IS NULL) production_n,
    (SELECT MAX(n) FROM workflow_version WHERE workflow_record_id=w.record_id AND status='draft' AND superseded_at IS NULL) draft_n
    FROM workflow w WHERE w.slug=? AND w.space_id IS ?`)
      .get(slug, spaceId) as {
      record_id: string
      slug: string
      production_n: number | null
      draft_n: number | null
    } | null
    if (!row || (!retired && row.production_n === null && row.draft_n === null)) return []
    const selected = versionRow(row.slug, row.production_n ?? row.draft_n ?? undefined, d, spaceId)
    return [
      {
        slug: row.slug,
        title: (JSON.parse(selected.definition) as WorkflowDefinition).title,
        production_n: row.production_n,
        draft_n: row.draft_n,
      },
    ]
  })
}

export function productionWorkflows(d: Database, spaceId: string | null) {
  return (
    d
      .query(
        `SELECT w.slug,v.definition FROM workflow w JOIN workflow_version v ON v.workflow_record_id=w.record_id
         WHERE v.status='production' AND v.superseded_at IS NULL AND w.space_id IS ? ORDER BY w.slug`,
      )
      .all(spaceId) as { slug: string; definition: string }[]
  ).map((row) => ({ slug: row.slug, definition: JSON.parse(row.definition) as WorkflowDefinition }))
}

export function showResolvedWorkflow(
  slug: string,
  n: number | undefined,
  project: string | null,
  d: Database = db(),
) {
  const spaceId = workflowReadSpaceFor(d, project)
  return parseVersion(versionRow(slug, n, d, spaceId))
}

const workflowLifecycleFor = (knownCatalogue?: StepCatalogueDefinition) =>
  versionedLifecycle<WorkflowDefinition>({
    noun: 'workflow',
    identityTable: 'workflow',
    versionTable: 'workflow_version',
    eventTable: 'workflow_event',
    foreignKey: 'workflow_record_id',
    validate(value, d) {
      requireValid(value, d, knownCatalogue)
    },
  })
const workflowLifecycle = workflowLifecycleFor()
type LocalWorkflowRow = ReturnType<typeof workflowLifecycle.write>
function hostedWorkflowRow(
  slug: string,
  n: number,
  d: Database,
  spaceId: string,
): LocalWorkflowRow {
  const row = selectedWorkflow(slug, n, d, spaceId)
  return { ...row, owner_record_id: row.workflow_record_id }
}
function writeDraftLocal(
  slug: string,
  definition: unknown,
  reasonValue: string | undefined,
  authorValue?: string,
  kind: Extract<VersionEvent, 'set' | 'fork' | 'import'> = 'set',
  d: Database = writableDb(),
  knownCatalogue?: StepCatalogueDefinition,
) {
  requireSlug(slug)
  requireSlug(slug)
  return (knownCatalogue ? workflowLifecycleFor(knownCatalogue) : workflowLifecycle).write(
    slug,
    definition,
    reasonValue,
    authorValue,
    kind,
    d,
  )
}
export const setWorkflowLocal = (
  slug: string,
  definition: unknown,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
) => writeDraftLocal(slug, definition, reason, author, 'set', d)
export const setWorkflow = (
  slug: string,
  definition: unknown,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
  destinationSpaceId?: string,
) => {
  assertWorkflowWriteAllowed('set workflow')
  return hostedDraft(
    'set',
    slug,
    definition,
    undefined,
    reason,
    author,
    d,
    undefined,
    undefined,
    undefined,
    destinationSpaceId,
  )
}

const writeAuthor = (value?: string) => value?.trim() || sessionId() || 'unknown'
const HOSTED_CATALOGUE_REFUSAL = `the hosted space has no production step catalogue; run \`${PLATFORM_SLUG} workflow catalogue set --file <path> --reason <reason>\` in that space, then promote it`
function hostedProductionCatalogue(d: Database, spaceId: string): StepCatalogueDefinition {
  try {
    return selectedStepCatalogue(undefined, d, spaceId).definition
  } catch {
    throw new Error(HOSTED_CATALOGUE_REFUSAL)
  }
}
function hostedDraft(
  kind: Extract<VersionEvent, 'set' | 'fork' | 'import'>,
  slug: string,
  definition: unknown,
  from: number | undefined,
  reason: string | undefined,
  author: string | undefined,
  d: Database,
  project?: string,
  knownCatalogue?: StepCatalogueDefinition,
  onHostedWrite?: (n: number) => void,
  destinationSpaceId?: string,
) {
  requireSlug(slug)
  return applyRecordWriteAuthority({
    local: () => writeDraftLocal(slug, definition, reason, author, kind, d, knownCatalogue),
    hosted: async () => {
      if (!reason?.trim()) throw new Error('reason is required')
      const spaceId = workflowHostedSpace(d, project, destinationSpaceId, effectiveProjectSpace)
      requireValid(definition, undefined, knownCatalogue ?? hostedProductionCatalogue(d, spaceId))
      const result = await recordApiClient().draftWorkflow!(
        {
          kind: 'workflow',
          slug,
          event: kind,
          ...(kind === 'fork'
            ? { from: from ?? null }
            : { definition: JSON.stringify(definition) }),
          author: writeAuthor(author),
          reason: reason.trim(),
          sessionId: sessionId(),
        },
        { destinationSpaceId: spaceId },
      )
      onHostedWrite?.(result.versions.at(-1)!.n)
      await applyWorkflowWriteResponse(d, 'workflow', result)
      return hostedWorkflowRow(slug, result.versions.at(-1)!.n, d, spaceId)
    },
  })
}

export function promoteWorkflow(
  slug: string,
  n: number,
  reasonValue: string | undefined,
  authorValue?: string,
  d: Database = writableDb(),
  project?: string,
  destinationSpaceId?: string,
) {
  assertWorkflowWriteAllowed('promote workflow')
  return applyRecordWriteAuthority({
    local: () => {
      promoteWorkflowLocal(slug, n, reasonValue, authorValue, d)
      return workflowPromotionReport(n, { changed: [null], overrides: [], pinned: [] })
    },
    hosted: async () => {
      if (!reasonValue?.trim()) throw new Error('reason is required')
      const spaceId = workflowHostedSpace(d, project, destinationSpaceId, effectiveProjectSpace)
      const target = selectedWorkflow(slug, n, d, spaceId)
      if (target.status === 'retired')
        throw new Error(`workflow "${slug}" version ${n} is not a draft`)
      const decision = await promoteSharedWorkflow(slug, n, reasonValue, spaceId, d, {
        preflight: (definition, targetSpace, catalogue) =>
          workflowPromotionPreflight(slug, definition, d, targetSpace, catalogue),
        catalogue: sharedStepCataloguePromotionPorts(authorValue, d),
        author: () => writeAuthor(authorValue),
        missingCatalogueRefusal: HOSTED_CATALOGUE_REFUSAL,
        draftLocal: (version) =>
          writeDraftLocal(
            slug,
            JSON.parse(version.definition),
            version.reason,
            BUILT_IN_WORKFLOW_AUTHOR,
            'import',
            d,
          ).n,
        promoteLocal: (reason) => promoteWorkflowLocal(slug, n, reason, authorValue, d),
      })
      return workflowPromotionReport(n, decision)
    },
  })
}
export function promoteWorkflowLocal(
  slug: string,
  n: number,
  reasonValue: string | undefined,
  authorValue: string | undefined,
  d: Database = writableDb(),
) {
  // A draft is validated against the catalogue it was written for; the
  // production catalogue may have dropped one of its steps since.
  return workflowLifecycle.promote(slug, n, reasonValue, authorValue, d, (definition, database) => {
    workflowPromotionPreflight(slug, definition, database, null)
  })
}
export const retireWorkflowLocal = (
  slug: string,
  n: number,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
) => workflowLifecycle.retire(slug, n, reason, author, d)
function workflowPromotionPreflight(
  slug: string,
  definition: WorkflowDefinition,
  d: Database,
  spaceId: string | null,
  catalogueOverride?: StepCatalogueDefinition,
): void {
  const catalogue =
    catalogueOverride ??
    (spaceId === null
      ? productionStepCatalogue(d).definition
      : hostedProductionCatalogue(d, spaceId))
  requireValid(definition, undefined, catalogue)
  const refusal = catalogueReferenceRefusal(slug, definition, catalogue)
  if (refusal) throw new Error(refusal)
  const workflows = productionWorkflows(d, spaceId).filter((workflow) => workflow.slug !== slug)
  workflows.push({ slug, definition })
  const renderRefusal = renderCheckRefusal(
    // Promotion reads only placeholder failures, which do not depend on composition history.
    checkWorkflowRendering(workflows, catalogue, projects(undefined, d), new Map()),
  )
  if (renderRefusal) throw new Error(renderRefusal)
}
export function retireWorkflow(
  slug: string,
  n: number,
  reasonValue: string | undefined,
  authorValue?: string,
  d: Database = writableDb(),
  destinationSpaceId?: string,
) {
  assertWorkflowWriteAllowed('retire workflow')
  return applyRecordWriteAuthority({
    local: () => workflowLifecycle.retire(slug, n, reasonValue, authorValue, d),
    hosted: async () => {
      if (!reasonValue?.trim()) throw new Error('reason is required')
      const spaceId = workflowHostedSpace(d, undefined, destinationSpaceId, effectiveProjectSpace)
      hostedProductionCatalogue(d, spaceId)
      const current = d
        .query<{ n: number }, [string, string]>(
          `SELECT v.n FROM workflow_version v JOIN workflow w ON w.record_id=v.workflow_record_id WHERE w.slug=? AND w.space_id=? AND v.status='production' AND v.superseded_at IS NULL`,
        )
        .get(slug, spaceId)
      const result = await recordApiClient().retireWorkflow!(
        {
          kind: 'workflow',
          slug,
          n,
          expectedProductionVersion: current?.n ?? null,
          author: writeAuthor(authorValue),
          reason: reasonValue.trim(),
          sessionId: sessionId(),
        },
        { destinationSpaceId: spaceId },
      )
      await applyWorkflowWriteResponse(d, 'workflow', result)
      return hostedWorkflowRow(slug, n, d, spaceId)
    },
  })
}
export function forkWorkflow(
  slug: string,
  from: number | undefined,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
  destinationSpaceId?: string,
) {
  assertWorkflowWriteAllowed('fork workflow')
  return applyRecordWriteAuthority({
    local: () => {
      const definition = (
        from === undefined
          ? workflowLifecycle.production(slug, d, workflowReadSpaceFor(d, null))
          : workflowLifecycle.show(slug, from, d, workflowReadSpaceFor(d, null))
      ).definition
      return writeDraftLocal(slug, definition, reason, author, 'fork', d)
    },
    hosted: async () => {
      if (!reason?.trim()) throw new Error('reason is required')
      const spaceId = workflowHostedSpace(d, undefined, destinationSpaceId, effectiveProjectSpace)
      const catalogue = hostedProductionCatalogue(d, spaceId)
      requireValid(selectedWorkflow(slug, from, d, spaceId).definition, undefined, catalogue)
      const result = await recordApiClient().draftWorkflow!(
        {
          kind: 'workflow',
          slug,
          event: 'fork',
          from: from ?? null,
          author: writeAuthor(author),
          reason: reason.trim(),
          sessionId: sessionId(),
        },
        { destinationSpaceId: spaceId },
      )
      await applyWorkflowWriteResponse(d, 'workflow', result)
      return hostedWorkflowRow(slug, result.versions.at(-1)!.n, d, spaceId)
    },
  })
}
function forkWorkflowLocal(
  slug: string,
  from: number | undefined,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
) {
  const definition = (
    from === undefined
      ? workflowLifecycle.production(slug, d, workflowReadSpaceFor(d, null))
      : workflowLifecycle.show(slug, from, d, workflowReadSpaceFor(d, null))
  ).definition
  return writeDraftLocal(slug, definition, reason, author, 'fork', d)
}
export function resolvedWorkflowVersions(slug: string, project: string | null, d: Database = db()) {
  const spaceId = workflowReadSpaceFor(d, project)
  return workflowLifecycle.versions(slug, d, spaceId)
}

export function resolvedProductionWorkflows(project: string, d: Database = db()) {
  const spaceId = workflowReadSpaceFor(d, project)
  return workflowSlugs(d, spaceId).flatMap((slug) => {
    const exists = d
      .query(
        `SELECT 1 FROM workflow w JOIN workflow_version v ON v.workflow_record_id=w.record_id
         WHERE w.slug=? AND w.space_id IS ? AND v.status='production' AND v.superseded_at IS NULL`,
      )
      .get(slug, spaceId)
    if (!exists) return []
    const row = parseVersion(productionVersionRow(slug, d, spaceId))
    return [{ slug, definition: row.definition, spaceId }]
  })
}

const selectedWorkflow = (
  slug: string,
  version: number | undefined,
  d: Database,
  spaceId: string | null,
) =>
  parseVersion(
    version === undefined
      ? productionVersionRow(slug, d, spaceId)
      : versionRow(slug, version, d, spaceId),
  )
export function resolveWorkflowMode(
  definition: WorkflowDefinition,
  modeSlug?: string,
): WorkflowMode | undefined {
  return modeSlug
    ? definition.modes.find((mode) => mode.slug === modeSlug)
    : definition.modes.find((mode) => mode.default)
}

export function workflowModeStepLists(
  slug: string,
  project: string,
  d: Database = db(),
  selection: WorkflowSelection = {},
): WorkflowModeStepList[] {
  const spaceId = workflowReadSpaceFor(d, project)
  const workflow = selectWorkflowVersion(selection, d, () =>
    selectedWorkflow(slug, selection.version, d, spaceId),
  )
  const catalogue = selectCatalogueVersion(selection, d, spaceId)
  return workflow.definition.modes.map((mode) => ({
    mode: mode.slug,
    steps: expandWorkflowSteps(mode.steps, catalogue.definition.sequences ?? []),
  }))
}

export function composeWorkflow(
  slug: string,
  projectName: string,
  modeSlug?: string,
  args: Record<string, string> = {},
  d: Database = db(),
  selection: WorkflowSelection = {},
  autonomy?: WorkflowAutonomyResolution,
) {
  const spaceId = workflowReadSpaceFor(d, projectName)
  const row = selectWorkflowVersion(selection, d, () =>
      selectedWorkflow(slug, selection.version, d, spaceId),
    ),
    definition = row.definition,
    catalogue = selectCatalogueVersion(selection, d, spaceId)
  refuseUnknownWorkflowArgument(slug, definition, args)
  const mode = resolveWorkflowMode(definition, modeSlug)
  const needs: WorkflowNeeds = {}
  if (modeSlug && !mode) throw new Error(`workflow "${slug}" has no mode "${modeSlug}"`)
  if (!mode)
    needs.mode = definition.modes.map(({ slug, title, entry }) => ({ slug, title, entry: entry! }))
  const refusal = mode
    ? catalogueReferenceRefusal(slug, definition, catalogue.definition, mode.slug)
    : null
  if (refusal) throw new Error(refusal)
  const missing = missingWorkflowArguments(definition, mode ? [mode] : [], args)
  if (missing.length) needs.arguments = missing
  const project = projectByName(projectName, d)
  if (!project) throw new Error(`unknown project "${projectName}"`)
  const selectedEntries = mode
    ? expandWorkflowModeSteps(mode.steps, catalogue.definition.sequences ?? [])
    : []
  const selected = selectedEntries.map(({ slug: stepSlug }) =>
    compatibleCatalogueStep(catalogue.definition.steps.find((step) => step.slug === stepSlug)!),
  )
  const effectiveAutonomy =
    autonomy ??
    resolveAutonomy(
      catalogueStepsForAutonomy(selected),
      [builtInAutonomyScope(definition.defaultPreset)],
      slug,
    )
  assertAutonomyCoverage(slug, projectName, mode?.slug, args, selected, effectiveAutonomy)
  const allNeeds = workflowCompositionFactNeeds(selected.flatMap((step) => step.needs))
  const { resolved, facts } = resolveWorkflowProjectFacts(
    project,
    allNeeds,
    selected.some((step) => stepNeedsCloseState(step.needs)),
    args,
    effectiveAutonomy,
    workflowCompositionFactExtras,
    mergedChangeSources(d),
  )
  const values: Record<string, unknown> = { project: projectName, ...args, ...facts }
  return {
    workflow: {
      record_id: row.record_id,
      slug,
      title: definition.title,
      description: definition.description,
      defaultPreset: definition.defaultPreset,
      version: row.n,
    },
    project: projectName,
    catalogue: { record_id: catalogue.record_id, version: catalogue.n },
    mode: mode ? { slug: mode.slug, title: mode.title } : null,
    declaredArguments: definition.arguments,
    arguments: args,
    steps:
      selected.map((step, index) => {
        const resolve = (template: string) => resolveWorkflowTemplate(template, values)
        return {
          ...step,
          n: index + 1,
          resolvedAutonomy: effectiveAutonomy.steps[step.slug]!,
          floor: resolveWorkflowStepFloors(step, resolve),
          when: selectedEntries[index]?.when,
          deferrable: step.deferrable ?? [],
          expectedStatus: resolveWorkflowStepExpectedStatus(step, resolve),
          requirePullRequest: Boolean(step.requirePullRequest),
          operatorRuling: Boolean(step.operatorRuling),
        }
      }) ?? [],
    docs: {
      global: { scope: 'global' as const },
      stack: { scope: 'stack' as const, subject: resolved.stack },
      project: resolved.docs,
    },
    facts,
    needs,
    rulings: effectiveAutonomy.rulings,
    ...autonomyNoticeOutput(autonomy, projectName),
  }
}

/** Read the argument names accepted by one exact workflow version. */
export function workflowDeclaredArgumentNames(
  slug: string,
  projectName: string,
  d: Database = db(),
  selection: WorkflowSelection = {},
): ReadonlySet<string> {
  const spaceId = workflowReadSpaceFor(d, projectName)
  const row = selectWorkflowVersion(selection, d, () =>
    selectedWorkflow(slug, selection.version, d, spaceId),
  )
  return new Set(row.definition.arguments.map(({ name }) => name))
}

function workflowModesForStep(
  definition: WorkflowDefinition,
  sequences: StepCatalogueDefinition['sequences'],
  selectedModeSlug: string | undefined,
  stepSlug: string,
) {
  const expandedModes: ExpandedMode[] = definition.modes.map((mode) => ({
    mode,
    steps: expandWorkflowModeSteps(mode.steps, sequences ?? []),
  }))
  const selectedMode = selectedModeSlug
    ? expandedModes.find(({ mode }) => mode.slug === selectedModeSlug)
    : undefined
  const containingModes = expandedModes.filter(({ steps }) =>
    steps.some((step) => step.slug === stepSlug),
  )
  return {
    selectedMode,
    containingModes,
    referenced: selectedMode
      ? selectedMode.steps.some((step) => step.slug === stepSlug)
      : containingModes.length > 0,
  }
}

export function getWorkflowStep(
  slug: string,
  projectName: string,
  stepSlug: string,
  args: Record<string, string> = {},
  d: Database = db(),
  selection: WorkflowSelection = {},
  autonomy?: WorkflowAutonomyResolution,
  cursorBinding?: { boundChange: string | null; missingTree: boolean },
) {
  const spaceId = workflowReadSpaceFor(d, projectName)
  const row = selectWorkflowVersion(selection, d, () =>
      selectedWorkflow(slug, selection.version, d, spaceId),
    ),
    definition = row.definition,
    catalogue = selectCatalogueVersion(selection, d, spaceId),
    { selectedMode, containingModes, referenced } = workflowModesForStep(
      definition,
      catalogue.definition.sequences,
      selection.mode,
      stepSlug,
    ),
    rawStep = catalogue.definition.steps.find((item) => item.slug === stepSlug),
    step = rawStep ? compatibleCatalogueStep(rawStep) : undefined
  if (selection.mode && !selectedMode)
    throw new Error(`workflow "${slug}" has no mode "${selection.mode}"`)
  if (!referenced || !step) throw new Error(`workflow "${slug}" has no step "${stepSlug}"`)
  const missing = missingWorkflowArguments(
    definition,
    selectedMode ? [selectedMode.mode] : containingModes.map(({ mode }) => mode),
    args,
  )
  if (missing.length)
    throw new Error(
      `missing required arguments: ${missing.map(({ name }) => name).join(', ')}${cursorBinding?.missingTree ? `\nbound change ${cursorBinding.boundChange} has no tree resource; cleared by: ${PLATFORM_SLUG} change show ${args.key ?? '<task-key>'}` : ''}`,
    )
  const project = projectByName(projectName, d)
  if (!project) throw new Error(`unknown project "${projectName}"`)
  const effectiveAutonomy =
    autonomy ??
    resolveAutonomy(
      catalogueStepsForAutonomy([step]),
      [builtInAutonomyScope(definition.defaultPreset)],
      slug,
    )
  assertAutonomyCoverage(slug, projectName, selection.mode, args, [step], effectiveAutonomy)
  const { facts } = resolveWorkflowProjectFacts(
    project,
    step.needs,
    stepNeedsCloseState(step.needs),
    args,
    effectiveAutonomy,
    [],
    mergedChangeSources(d),
    cursorBinding?.boundChange ?? undefined,
  )
  const values: Record<string, unknown> = { project: projectName, ...args, ...facts }
  const keylessTrackerActionPaths = new Set<string>()
  const resolve = (template: string) =>
    resolveWorkflowTemplate(template, values, {
      argumentNames: new Set(definition.arguments.map(({ name }) => name)),
      project: project.name,
      key: args.key,
      onKeylessTrackerAction: (path) => keylessTrackerActionPaths.add(path),
    })
  const templates = resolveWorkflowStepTemplates(step, resolve)
  const next = workflowStepSuccessor(
    stepSlug,
    catalogue.definition.steps,
    selectedMode,
    containingModes,
  )
  return {
    ...step,
    floor: templates.floor,
    expectedStatus: templates.expectedStatus,
    commandEvidence: step.commandEvidence,
    resolvedAutonomy: effectiveAutonomy.steps[step.slug]!,
    workflow: slug,
    version: row.n,
    catalogueVersion: catalogue.n,
    project: projectName,
    mode: selectedMode?.mode.slug,
    facts,
    body: templates.body,
    ...keylessTrackerActionMetadata(keylessTrackerActionPaths),
    next,
    ...autonomyNoticeOutput(autonomy, projectName),
  }
}

export function importWorkflow(
  slug: string,
  definition: unknown,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
  knownCatalogue?: StepCatalogueDefinition,
  project?: string,
  onHostedWrite?: (n: number) => void,
  destinationSpaceId?: string,
) {
  assertWorkflowWriteAllowed('import workflow')
  required(reason, 'reason')
  return hostedDraft(
    'import',
    slug,
    definition,
    undefined,
    reason,
    author,
    d,
    project,
    knownCatalogue,
    onHostedWrite,
    destinationSpaceId,
  )
}
export const importWorkflowLocal = (
  slug: string,
  definition: unknown,
  reason: string | undefined,
  author?: string,
  d: Database = writableDb(),
  knownCatalogue?: StepCatalogueDefinition,
) => writeDraftLocal(slug, definition, reason, author, 'import', d, knownCatalogue)

export const workflowLocalLifecycle = {
  set: setWorkflowLocal,
  promote: promoteWorkflowLocal,
  retire: retireWorkflowLocal,
  fork: forkWorkflowLocal,
  import: importWorkflowLocal,
}
