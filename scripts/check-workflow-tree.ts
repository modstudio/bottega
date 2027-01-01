import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validateStepCatalogue } from '../orchestrator/src/workflow/step-catalogue.ts'
import { CURSOR_BODY_CONDITIONS } from '../orchestrator/src/workflow/workflow-flow-close.ts'
import type { WorkflowTreeStore } from '../orchestrator/src/workflow/workflow-tree.ts'
import { parseWorkflowTree } from '../orchestrator/src/workflow/workflow-tree.ts'
import { collectWorkflowTree } from '../orchestrator/src/workflow/workflow-tree-files.ts'
import { validateWorkflowDefinition } from '../orchestrator/src/workflow/workflows.ts'
import { namingFindings } from '../shared/prose/naming-rule.ts'

/**
 * Every step of this repository that requires a dispatched run, with what may waive it. Such a
 * step takes a run as proof of a state, so a state reachable another way needs a waiver that
 * judges it. An empty list is a step whose run is itself the work.
 */
const DISPATCH_PROOFS: ReadonlyMap<string, readonly string[]> = new Map([
  ['apply-findings', ['no-accepted-findings']],
  ['build', ['change-built']],
  ['fix-defect-fix', ['change-built']],
  ['implement-fix', ['change-built']],
  ['review-lenses', ['no-lens-owed']],
  ['start', ['no-ship', 'change-built']],
])

function dispatchProofErrors(steps: WorkflowTreeStore['steps']): string[] {
  const actual = new Map(
    steps
      .filter((step) => step.dispatch === 'required')
      .map((step) => [step.slug, step.dispatchWaivedBy ?? []]),
  )
  return [...new Set([...DISPATCH_PROOFS.keys(), ...actual.keys()])].sort().flatMap((slug) => {
    const expected = JSON.stringify(DISPATCH_PROOFS.get(slug))
    const found = JSON.stringify(actual.get(slug))
    if (expected === found) return []
    return [
      `dispatch proof: step "${slug}" requires a dispatched run waived by ${found ?? 'nothing (not dispatch-required)'}, ` +
        `but scripts/check-workflow-tree.ts records ${expected ?? 'no such step'}. A required run is a ` +
        'stand-in for a state that may be reached another way: judge the state with a dispatchWaivedBy fact, ' +
        'then record the step there',
    ]
  })
}

const openingMarkers = new Set<string>(CURSOR_BODY_CONDITIONS)

function cursorMarkerIsOnOwnLine(body: string, offset: number, end: number) {
  return (offset === 0 || body[offset - 1] === '\n') && (end === body.length || body[end] === '\n')
}

type OpenMarker = { marker: string; end: number }

function closingMarkerError(open: OpenMarker | undefined, offset: number) {
  if (!open) return 'unexpected cursor end marker'
  if (offset === open.end + 1) return `empty cursor marker ${open.marker}`
}

function stepMarkerError(body: string): string | undefined {
  let open: OpenMarker | undefined
  for (const match of body.matchAll(/<!--([\s\S]*?)(?:-->|$)/g)) {
    const marker = match[1]!.trim()
    const offset = match.index
    const end = offset + match[0].length
    if (!cursorMarkerIsOnOwnLine(body, offset, end) || match[0] !== `<!-- ${marker} -->`)
      return 'malformed cursor marker'
    if (marker === 'end') {
      const error = closingMarkerError(open, offset)
      if (error) return error
      open = undefined
      continue
    }
    if (!openingMarkers.has(marker)) return `unknown cursor marker ${marker}`
    if (open) return `nested cursor marker ${marker}`
    open = { marker, end }
  }
  if (open) return `unclosed cursor marker ${open.marker}`
}

export function workflowTreeValidationErrors(tree: WorkflowTreeStore): string[] {
  const catalogue = { steps: tree.steps, sequences: tree.sequences }
  return [
    ...dispatchProofErrors(tree.steps),
    ...tree.steps.flatMap(({ slug, body }) => {
      const error = stepMarkerError(body)
      return error ? [`step "${slug}": ${error}`] : []
    }),
    ...validateStepCatalogue(catalogue).map((error) => `catalogue: ${error}`),
    ...tree.workflows.flatMap(({ slug, definition }) =>
      validateWorkflowDefinition(definition, undefined, catalogue).map(
        (error) => `workflow "${slug}": ${error}`,
      ),
    ),
  ]
}

const lineAt = (text: string, offset: number) => text.slice(0, offset).split('\n').length

const renderPath = 'orchestrator/src/workflow/workflow-render.ts'
const renderSource = readFileSync(
  fileURLToPath(new URL(`../${renderPath}`, import.meta.url)),
  'utf8',
)

function namingErrors(path: string, text: string, source?: string): string[] {
  const sourceOffset = source?.indexOf(text) ?? -1
  return namingFindings(text, null).map((finding) => {
    const offset = sourceOffset < 0 ? finding.start : sourceOffset + finding.start
    return `${path}:${lineAt(source ?? text, offset)}: ${finding.message} Found ${JSON.stringify(finding.text)}.`
  })
}

export function workflowNamingErrors(
  tree: WorkflowTreeStore,
  sources: ReadonlyMap<string, string> = new Map(),
  workflowRenderSource: string = renderSource,
): string[] {
  return [
    ...tree.steps.flatMap((step) => {
      const path = `.agents/workflow-steps/${step.slug}.md`
      const source = sources.get(path)
      return [...namingErrors(path, step.title, source), ...namingErrors(path, step.body, source)]
    }),
    ...namingErrors(renderPath, workflowRenderSource),
  ]
}

if (import.meta.main) {
  const started = performance.now()
  const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
  try {
    const files = collectWorkflowTree(root)
    const tree = parseWorkflowTree(files)
    const sources = new Map(files.map(({ path, body }) => [path, body]))
    const errors = [...workflowTreeValidationErrors(tree), ...workflowNamingErrors(tree, sources)]
    for (const error of errors) console.error(error)
    console.log(`workflow tree: checked in ${(performance.now() - started).toFixed(1)} ms`)
    if (errors.length) process.exitCode = 1
  } catch (cause) {
    console.error(String((cause as Error).message ?? cause))
    process.exitCode = 1
  }
}
