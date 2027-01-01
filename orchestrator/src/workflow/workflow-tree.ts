// concern: workflow-tree
/** Knows the pure markdown mirror for production workflows. Must not know filesystems, stores, commands, projects, or transports. */
import { isDeepStrictEqual } from 'node:util'
import type { CatalogueSequence, CatalogueStep } from './step-catalogue.ts'
import {
  bareTaskArtifactForms,
  unsupportedCloseEvidenceFlags,
} from './step-catalogue-close-instruction.ts'
import type { WorkflowDefinition } from './workflows.ts'

export type WorkflowTreeStore = {
  steps: CatalogueStep[]
  sequences: CatalogueSequence[]
  workflows: { slug: string; definition: WorkflowDefinition }[]
}
export type WorkflowTreeFile = { path: string; body: string }
export type WorkflowTreePlan = { writes: WorkflowTreeFile[]; deletes: string[] }
export type VersionedWorkflowTreeValue = { n: number; value: unknown }
export type WorkflowTreeHistory = {
  steps: Map<string, VersionedWorkflowTreeValue[]>
  sequences: Map<string, VersionedWorkflowTreeValue[]>
  workflows: Map<string, VersionedWorkflowTreeValue[]>
}

export const sameWorkflowTreeValue = (left: unknown, right: unknown) =>
  isDeepStrictEqual(left, right)

export const WORKFLOW_TREE_ROOT = '.agents'
export const WORKFLOW_TREE_FOLDERS = ['workflow-sequences', 'workflow-steps', 'workflows'] as const
export type WorkflowTreeFolder = (typeof WORKFLOW_TREE_FOLDERS)[number]

const SLUG = '[a-z0-9][a-z0-9-]{0,63}'
const MIRROR_PATH = new RegExp(
  `^${WORKFLOW_TREE_ROOT}/(${WORKFLOW_TREE_FOLDERS.join('|')})/(${SLUG})\\.md$`,
)

export function matchWorkflowTreePath(
  path: string,
): { folder: WorkflowTreeFolder; slug: string } | null {
  const mirror = path.match(MIRROR_PATH)
  return mirror ? { folder: mirror[1] as WorkflowTreeFolder, slug: mirror[2]! } : null
}

export function treePath(folder: WorkflowTreeFolder, slug: string): string {
  return `${WORKFLOW_TREE_ROOT}/${folder}/${slug}.md`
}

export function normalizeWorkflowYaml(yaml: string): string {
  return yaml
    .replace(/ +$/gm, '')
    .replace(/^([ ]*[a-zA-Z0-9_-]+):\n[ ]+\[\]$/gm, '$1: []')
    .replace(
      /^(jobs|actions|dispatchWaivedBy|judges):\n((?: {2}- [^\n]+\n?)+)/gm,
      (_match, field: string, entries: string) => {
        const values = entries.match(/^ {2}- (.+)$/gm)?.map((entry) => entry.slice(4)) ?? []
        return `${field}: [${values.join(', ')}]\n`
      },
    )
}

function document(frontMatter: Record<string, unknown>, body: string): string {
  // An indent selects block style; without one Bun writes a single flow line.
  // Bun leaves a trailing space after a key whose value is a nested block.
  const yaml = normalizeWorkflowYaml(Bun.YAML.stringify(frontMatter, null, 2))
  return `---\n${yaml}\n---\n${body}\n`
}

const projectDefaultFrontMatter = (projectDefault: CatalogueStep['projectDefault']) =>
  projectDefault === undefined ? {} : { projectDefault }

const sectionsFrontMatter = (sections: readonly string[] | undefined) =>
  sections?.length ? { sections } : {}

const stepIdentityFrontMatter = (step: CatalogueStep) => ({
  title: step.title,
  ...(step.stage === undefined ? {} : { stage: step.stage }),
  ...(step.lifecycle === undefined ? {} : { lifecycle: step.lifecycle }),
  ...(step.step === undefined ? {} : { step: step.step }),
  floor: step.floor,
  ...(step.outcomes?.length ? { outcomes: step.outcomes } : {}),
  ...(step.rulingOutcomes?.length ? { rulingOutcomes: step.rulingOutcomes } : {}),
  ...(step.outcomeFloors ? { outcomeFloors: step.outcomeFloors } : {}),
  ...(step.endsAt ? { endsAt: step.endsAt } : {}),
  ...(step.reenter ? { reenter: step.reenter } : {}),
})

const stepEvidenceFrontMatter = (step: CatalogueStep) => ({
  ...(step.deferrable?.length ? { deferrable: step.deferrable } : {}),
  ...(step.expectedExitCodes ? { expectedExitCodes: step.expectedExitCodes } : {}),
  ...(step.expectedStatus ? { expectedStatus: step.expectedStatus } : {}),
  ...(step.requirePullRequest ? { requirePullRequest: true } : {}),
  ...(step.operatorRuling ? { operatorRuling: true } : {}),
  ...sectionsFrontMatter(step.sections),
  ...(step.commandEvidence ? { commandEvidence: step.commandEvidence } : {}),
})

const stepDispatchFrontMatter = (step: CatalogueStep) => ({
  jobs: step.jobs,
  ...(step.dispatch ? { dispatch: step.dispatch } : {}),
  ...(step.dispatchWaivedBy?.length ? { dispatchWaivedBy: step.dispatchWaivedBy } : {}),
  ...(step.judges?.length ? { judges: step.judges } : {}),
  ...(step.actions.length ? { actions: step.actions } : {}),
  autonomy: step.autonomy,
  needs: step.needs,
  ...projectDefaultFrontMatter(step.projectDefault),
})

function renderedFiles(store: WorkflowTreeStore): WorkflowTreeFile[] {
  const sequences = store.sequences.map((sequence) => ({
    path: treePath('workflow-sequences', sequence.slug),
    body: document({ slug: sequence.slug, title: sequence.title, steps: sequence.steps }, ''),
  }))
  const steps = store.steps.map((step) => ({
    path: treePath('workflow-steps', step.slug),
    body: document(
      {
        ...stepIdentityFrontMatter(step),
        ...stepEvidenceFrontMatter(step),
        ...stepDispatchFrontMatter(step),
      },
      step.body,
    ),
  }))
  const workflows = store.workflows.map(({ slug, definition }) => ({
    path: treePath('workflows', slug),
    body: document(
      {
        title: definition.title,
        ...(definition.defaultPreset === undefined
          ? {}
          : { defaultPreset: definition.defaultPreset }),
        arguments: definition.arguments,
        modes: definition.modes,
      },
      definition.description,
    ),
  }))
  return [...sequences, ...steps, ...workflows].sort((a, b) => a.path.localeCompare(b.path))
}

export function planWorkflowHydration(input: {
  store: WorkflowTreeStore
  tree: WorkflowTreeFile[]
}): WorkflowTreePlan {
  const desired = renderedFiles(input.store)
  const current = new Map(input.tree.map((file) => [file.path, file.body]))
  const paths = new Set(desired.map((file) => file.path))
  return {
    writes: desired.filter((file) => current.get(file.path) !== file.body),
    deletes: input.tree
      .filter((file) => {
        return matchWorkflowTreePath(file.path) && !paths.has(file.path)
      })
      .map((file) => file.path)
      .sort(),
  }
}

function parseDocument(file: WorkflowTreeFile): { frontMatter: unknown; body: string } {
  if (!file.body.startsWith('---\n')) throw new Error(`${file.path}: missing YAML front matter`)
  const end = file.body.indexOf('\n---\n', 4)
  if (end < 0) throw new Error(`${file.path}: unterminated YAML front matter`)
  const markdown = file.body.slice(end + 5)
  if (!markdown.endsWith('\n')) throw new Error(`${file.path}: file must end with one newline`)
  try {
    return {
      frontMatter: Bun.YAML.parse(file.body.slice(4, end)),
      body: markdown.slice(0, -1),
    }
  } catch (error) {
    throw new Error(
      `${file.path}: invalid YAML: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  throw new Error(`${path}: YAML front matter must be an object`)
}

const expectedStatusFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.expectedStatus === undefined
    ? {}
    : { expectedStatus: frontMatter.expectedStatus as CatalogueStep['expectedStatus'] }

const expectedExitCodesFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.expectedExitCodes === undefined
    ? {}
    : {
        expectedExitCodes: frontMatter.expectedExitCodes as CatalogueStep['expectedExitCodes'],
      }

const outcomesFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.outcomes === undefined
    ? {}
    : { outcomes: frontMatter.outcomes as CatalogueStep['outcomes'] }

const rulingOutcomesFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.rulingOutcomes === undefined
    ? {}
    : { rulingOutcomes: frontMatter.rulingOutcomes as CatalogueStep['rulingOutcomes'] }

const outcomeFloorsFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.outcomeFloors === undefined
    ? {}
    : { outcomeFloors: frontMatter.outcomeFloors as CatalogueStep['outcomeFloors'] }

const reenterFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.reenter === undefined
    ? {}
    : { reenter: frontMatter.reenter as CatalogueStep['reenter'] }

const stepBooleanOptionsFrom = (frontMatter: Record<string, unknown>) => ({
  ...(frontMatter.requirePullRequest === undefined
    ? {}
    : { requirePullRequest: frontMatter.requirePullRequest === true }),
  ...(frontMatter.operatorRuling === undefined
    ? {}
    : { operatorRuling: frontMatter.operatorRuling === true }),
})

const commandEvidenceFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.commandEvidence === undefined
    ? {}
    : { commandEvidence: frontMatter.commandEvidence as CatalogueStep['commandEvidence'] }

const sectionsFrom = (frontMatter: Record<string, unknown>) =>
  frontMatter.sections === undefined
    ? {}
    : { sections: frontMatter.sections as CatalogueStep['sections'] }

type StepFrontmatterKey = Exclude<keyof CatalogueStep, 'slug' | 'body'>

const STEP_FRONTMATTER_KEY_SCHEMA = {
  title: true,
  stage: true,
  lifecycle: true,
  step: true,
  floor: true,
  outcomes: true,
  rulingOutcomes: true,
  outcomeFloors: true,
  reenter: true,
  endsAt: true,
  deferrable: true,
  expectedExitCodes: true,
  expectedStatus: true,
  requirePullRequest: true,
  operatorRuling: true,
  sections: true,
  commandEvidence: true,
  jobs: true,
  dispatch: true,
  dispatchWaivedBy: true,
  judges: true,
  actions: true,
  autonomy: true,
  needs: true,
  projectDefault: true,
} satisfies Record<StepFrontmatterKey, true>

const STEP_FRONTMATTER_KEYS = new Set<string>(Object.keys(STEP_FRONTMATTER_KEY_SCHEMA))

function refuseUnknownStepFrontmatter(
  file: WorkflowTreeFile,
  frontMatter: Record<string, unknown>,
) {
  const unknown = Object.keys(frontMatter).find((key) => !STEP_FRONTMATTER_KEYS.has(key))
  if (!unknown) return
  throw new Error(
    `${file.path}: unknown workflow step frontmatter key "${unknown}"; ` +
      `a new step setting lands in two pull requests: first the parser support for ${unknown}, ` +
      'then the step files once that is on main.',
  )
}

function parsedCatalogueStep(
  file: WorkflowTreeFile,
  slug: string,
  frontMatter: Record<string, unknown>,
  body: string,
): CatalogueStep {
  refuseUnknownStepFrontmatter(file, frontMatter)
  const step: CatalogueStep = {
    slug,
    title: frontMatter.title as string,
    stage: frontMatter.stage as CatalogueStep['stage'],
    ...(frontMatter.lifecycle === undefined
      ? {}
      : { lifecycle: frontMatter.lifecycle as CatalogueStep['lifecycle'] }),
    ...(frontMatter.step === undefined ? {} : { step: frontMatter.step as CatalogueStep['step'] }),
    floor: frontMatter.floor as CatalogueStep['floor'],
    ...outcomesFrom(frontMatter),
    ...rulingOutcomesFrom(frontMatter),
    ...outcomeFloorsFrom(frontMatter),
    ...reenterFrom(frontMatter),
    ...(frontMatter.endsAt === undefined
      ? {}
      : { endsAt: frontMatter.endsAt as CatalogueStep['endsAt'] }),
    ...(frontMatter.deferrable === undefined
      ? {}
      : { deferrable: frontMatter.deferrable as CatalogueStep['deferrable'] }),
    ...expectedExitCodesFrom(frontMatter),
    ...expectedStatusFrom(frontMatter),
    ...stepBooleanOptionsFrom(frontMatter),
    ...sectionsFrom(frontMatter),
    ...commandEvidenceFrom(frontMatter),
    jobs: frontMatter.jobs as string[],
    ...(frontMatter.dispatch === undefined
      ? {}
      : { dispatch: frontMatter.dispatch as CatalogueStep['dispatch'] }),
    ...(frontMatter.dispatchWaivedBy === undefined
      ? {}
      : {
          dispatchWaivedBy: frontMatter.dispatchWaivedBy as CatalogueStep['dispatchWaivedBy'],
        }),
    ...(frontMatter.judges === undefined
      ? {}
      : { judges: frontMatter.judges as CatalogueStep['judges'] }),
    actions: (frontMatter.actions ?? []) as string[],
    autonomy: frontMatter.autonomy as CatalogueStep['autonomy'],
    needs: frontMatter.needs as CatalogueStep['needs'],
    ...(frontMatter.projectDefault === undefined
      ? {}
      : { projectDefault: frontMatter.projectDefault as CatalogueStep['projectDefault'] }),
    body,
  }
  const closeInstructionDecision = unsupportedCloseEvidenceFlags(step.floor, step.body)
  for (const finding of closeInstructionDecision.judged ? closeInstructionDecision.findings : []) {
    throw new Error(
      `${file.path}: close instruction names ${finding.flag}, which none of its declared floors accept; ` +
        `${finding.flag} is accepted by ${finding.acceptingFloors.join(', ')}; ` +
        'change the instruction to an accepted flag, or change the floor',
    )
  }
  for (const form of bareTaskArtifactForms(step.floor, step.body)) {
    throw new Error(
      `${file.path}: close instruction names --artifact ${form}, which proves only that the task exists; ` +
        `name a posted task comment as --artifact ${form}#comment:<id>, or declare a tracker-transition floor`,
    )
  }
  return step
}

export function parseWorkflowTree(tree: WorkflowTreeFile[]): WorkflowTreeStore {
  const steps: CatalogueStep[] = []
  const sequences: CatalogueSequence[] = []
  const workflows: WorkflowTreeStore['workflows'] = []
  for (const file of [...tree].sort((a, b) => a.path.localeCompare(b.path))) {
    const match = matchWorkflowTreePath(file.path)
    if (!match) continue
    const parsed = parseDocument(file)
    const frontMatter = record(parsed.frontMatter, file.path)
    if (match.folder === 'workflow-sequences') {
      sequences.push({
        slug: frontMatter.slug as string,
        title: frontMatter.title as string,
        steps: frontMatter.steps as string[],
      })
    } else if (match.folder === 'workflow-steps') {
      steps.push(parsedCatalogueStep(file, match.slug, frontMatter, parsed.body))
    } else {
      workflows.push({
        slug: match.slug,
        definition: {
          title: frontMatter.title as string,
          ...(frontMatter.defaultPreset === undefined
            ? {}
            : {
                defaultPreset: frontMatter.defaultPreset as WorkflowDefinition['defaultPreset'],
              }),
          arguments: frontMatter.arguments as WorkflowDefinition['arguments'],
          modes: frontMatter.modes as WorkflowDefinition['modes'],
          description: parsed.body,
        },
      })
    }
  }
  return { steps, sequences, workflows }
}
