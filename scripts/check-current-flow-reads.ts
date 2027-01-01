// concern: current workflow read boundary
/** Refuses cursor read call sites that bypass the current-flow service. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { workflowNameDecisions } from './check-workflow-name-decisions.ts'
import { sourceFiles } from './source-analysis.ts'

const exceptions: Record<string, Record<string, string>> = {
  'cleanup/cleanup-sweep-context.ts': {
    stageByRecordId: 'Requires a closed stage to decide whether to sweep its context.',
  },
  'context-health/context-health-adapter.ts': {
    listStages: 'Reports context health against stages in every state.',
  },
  'doc/context-write-adapter.ts': {
    stageOwnerByRecordId:
      'Resolves the owner of an explicitly named holder, including closed stages.',
  },
  'monitor/monitor-cursor-claims.ts': {
    listStages: 'A closed child stage can prove an epic.',
  },
  'session-losses/session-losses-adapter.ts': {
    cursorLifecycleForSession: 'Reports the lifetime of every stage in the session.',
  },
  'session-report/session-report-adapter.ts': {
    cursorLifecycleForSession: 'Reports historical stages in the requested window.',
  },
}

// The cursor engine owns these reads until the flow engine replaces it.
const cursorOnlyReasons: Record<string, string> = {
  'workflow/current-flow.ts':
    'Idle admission retains the legacy cursor read and adds numbered flows for trial projects.',
  'workflow/workflow-change-resume.ts':
    'Resume selects the legacy cursor durably bound to the change.',
  'workflow/workflow-child-facts.ts':
    'Epic selection stays on the cursor engine until compose switches.',
  'workflow/workflow-cursor-binding.ts': 'Tree binding selects a legacy cursor to update.',
  'workflow/workflow-cursor-compose.ts': 'Graduation selects a legacy explore cursor to finish.',
}

const engineReadBaseline: Record<string, Record<string, number>> = {
  'workflow/current-flow.ts': {
    openQuestionStages: 1,
    listOpenStages: 3,
    listOpenCursorStages: 1,
    keylessSessionCursors: 1,
    localOpenStageExists: 1,
    stageByRecordId: 1,
    closeOutShipTaskStage: 1,
  },
  'workflow/autonomy-scopes.ts': { activeStageAutonomy: 1 },
  'workflow/task-flow.ts': { openStageForTask: 2 },
  'workflow/workflow-change-close.ts': { listOpenStages: 1 },
  'workflow/workflow-change-resume.ts': { listOpenCursorStages: 1 },
  'workflow/workflow-child-facts.ts': { listStages: 1, listCursorStages: 1 },
  'workflow/workflow-child-service.ts': { stageByRecordId: 1 },
  'workflow/workflow-cursor-adoption.ts': { stageHoldingTaskKey: 1 },
  'workflow/workflow-cursor-binding.ts': { listCursorStages: 1, stageByRecordId: 1 },
  'workflow/workflow-cursor-compose.ts': { listOpenCursorStages: 1, stageByRecordId: 1 },
  'workflow/workflow-cursor-list.ts': { listOpenStages: 1, listStages: 1 },
  'workflow/workflow-cursor-selection.ts': {
    activeStageModes: 1,
    latestStageForTask: 1,
    openKeylessStages: 3,
    openStageForTask: 1,
    stageByHandle: 1,
  },
  'workflow/workflow-cursor-worktrees.ts': { openStageWorktrees: 1, stageByRecordId: 1 },
  'workflow/workflow-cursor.ts': { stageByRecordId: 2 },
  'workflow/workflow-explore-lifecycle-close.ts': { stageByRecordId: 1 },
  'workflow/workflow-handoff.ts': { stageByHandle: 1, stageByRecordId: 1 },
  'workflow/workflow-lease-renewal.ts': { listOpenStages: 1 },
  'workflow/workflow-render-check-store.ts': { listStages: 1 },
  'workflow/workflow-task-linking.ts': { openStageForTask: 1 },
  'workflow/workflow-text-restore-record.ts': { stageByRecordId: 1 },
  'workflow/workflow-text.ts': { stageByRecordId: 1 },
}

const calls =
  /\b(openQuestionStages|openStagesForSession|listOpenStages|listStages|listOpenCursorStages|listCursorStages|openStageForTask|openStageWorktrees|activeStageAutonomy|activeStageModes|openKeylessStages|stageHoldingTaskKey|keylessSessionCursors|closeOutShipTaskStage|localOpenStageExists|stageByRecordId|stageOwnerByRecordId|stageByHandle|latestStageForTask|cursorLifecycleForSession)\s*\(/g
const storeModules =
  /^(?:workflow\/(?:flow-read-store\.ts$|flow-list-reads\.ts$|task-flow-store[^/]*\.ts$)|question-store\/question-store-|record\/record-(?:task-flow|question|api-client-task-flow|board-claims\.ts$)|database\/task-flow-migration-preflight\.ts$)/
const openCursorSql =
  /\b(?:FROM|JOIN)\s+["`]?(?:workflow_cursor|task_flow_stage)\b[^;`]*?(?:\bTASK_FLOW_(?:OPEN|CLOSED)_STAGE_STATES_SQL\b|\bstate\s*(?:(?:NOT\s+)?IN\s*\(\s*|=\s*)['"](?:running|awaiting-ruling)['"])/gi
const openSessionSelector = /\bread:\s*['"]open-for-session['"]/g

const root = resolve(import.meta.dir, '..')
const prefix = 'orchestrator/src/'

function productionSource(path: string): boolean {
  return /\.(?:ts|py)$/.test(path) && !/\.(?:test|fixture|test-fixture)\.ts$/.test(path)
}

function readsIn(contents: string): Map<string, number> {
  const names = [...contents.matchAll(calls)].map((match) => match[1]!)
  names.push(
    ...Array.from(contents.matchAll(openSessionSelector), () => 'open-for-session selector'),
  )
  names.push(...Array.from(contents.matchAll(openCursorSql), () => 'direct open cursor SQL'))
  const counts = new Map<string, number>()
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1)
  return counts
}

function checkEngineReads(
  path: string,
  reads: Map<string, number>,
  expected: Record<string, number>,
) {
  return [...new Set([...reads.keys(), ...Object.keys(expected)])].flatMap((name) => {
    const actual = reads.get(name) ?? 0
    const baseline = expected[name] ?? 0
    if (actual > baseline) {
      return [`${path}: ${name} has ${actual} reads, engine baseline allows ${baseline}`]
    }
    if (actual < baseline) {
      return [`${path}: lower the engine baseline for ${name} from ${baseline} to ${actual}`]
    }
    return []
  })
}

function checkOutsideReads(
  path: string,
  reads: Map<string, number>,
  allowed: Record<string, string>,
) {
  const violations: string[] = []
  const admitted: string[] = []
  for (const [name, count] of reads) {
    if (Object.hasOwn(allowed, name)) admitted.push(`${path}: ${name} — ${allowed[name]}`)
    if (count > Number(Object.hasOwn(allowed, name))) violations.push(`${path}: ${name}`)
  }
  for (const name of Object.keys(allowed)) {
    if (!reads.has(name)) violations.push(`${path}: remove stale exception for ${name}`)
  }
  return { violations, admitted }
}

export function scanCurrentFlowReads(files: Readonly<Record<string, string>>) {
  const paths = new Set(Object.keys(files).filter(productionSource))
  for (const relative of [...Object.keys(exceptions), ...Object.keys(engineReadBaseline)]) {
    paths.add(prefix + relative)
  }

  const violations: string[] = []
  const outsideExceptions: string[] = []
  let engineReads = 0
  for (const path of [...paths].sort()) {
    if (/^(?:hub|orchestrator)\/src\//.test(path))
      violations.push(...workflowNameDecisions(path, files[path] ?? ''))
    if (path.startsWith('hub/src/')) continue
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
    if (storeModules.test(relative)) continue
    const reads = readsIn(files[path] ?? '')
    if (relative.startsWith('workflow/')) {
      violations.push(...checkEngineReads(path, reads, engineReadBaseline[relative] ?? {}))
      for (const count of reads.values()) engineReads += count
    } else {
      const outside = checkOutsideReads(path, reads, exceptions[relative] ?? {})
      violations.push(...outside.violations)
      outsideExceptions.push(...outside.admitted)
    }
  }
  return { violations, outsideExceptions, engineReads }
}

export function scanCurrentFlowSources() {
  const files = sourceFiles(
    root,
    ['orchestrator/src', 'orchestrator/hooks', 'hub/src'],
    productionSource,
  )
  return scanCurrentFlowReads(
    Object.fromEntries(files.map((path) => [path, readFileSync(resolve(root, path), 'utf8')])),
  )
}

if (import.meta.main) {
  const started = performance.now()
  const { violations, outsideExceptions, engineReads } = scanCurrentFlowSources()
  console.log(`Current-flow source scan took ${(performance.now() - started).toFixed(1)} ms`)
  for (const exception of outsideExceptions) console.log(exception)
  console.log(`Current-flow exceptions outside workflow: ${outsideExceptions.length}`)
  console.log(`Current-flow engine reads inside workflow: ${engineReads}`)
  for (const [path, reason] of Object.entries(cursorOnlyReasons)) console.log(`${path}: ${reason}`)
  if (violations.length) {
    console.error(
      `Read current workflow facts through workflow/current-flow.ts:\n${violations.join('\n')}`,
    )
    process.exitCode = 1
  }
}
