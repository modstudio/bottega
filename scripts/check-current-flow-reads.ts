// concern: current workflow read boundary
/** Refuses cursor read call sites that bypass the current-flow service. */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sourceFiles } from './source-analysis.ts'

const exceptions: Record<string, Record<string, string>> = {
  'cleanup/cleanup-sweep-context.ts': {
    stageByRecordId: 'Requires a closed stage to decide whether to sweep its context.',
  },
  'context-health/context-health-adapter.ts': {
    listStages: 'Reports context health against stages in every state.',
  },
  'doc/context-write-adapter.ts': {
    stageByRecordId: 'Resolves the owner of an explicitly named holder, including closed stages.',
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

const calls =
  /\b(openQuestionStages|openStagesForSession|listOpenStages|listStages|openStageForTask|openStageWorktrees|activeStageAutonomy|activeStageModes|openKeylessStages|stageHoldingTaskKey|keylessSessionCursors|closeOutShipTaskStage|localOpenStageExists|stageByRecordId|cursorLifecycleForSession)\s*\(/g
const storeModules =
  /^(?:workflow\/|question-store\/question-store-|record\/record-(?:task-flow|question|api-client-task-flow|board-claims\.ts$)|database\/task-flow-migration-preflight\.ts$)/
const openCursorSql =
  /\b(?:FROM|JOIN)\s+["`]?(?:workflow_cursor|task_flow_stage)\b[^;]*?\b(?:TASK_FLOW_(?:OPEN|CLOSED)_STAGE_STATES_SQL|state\s*(?:(?:NOT\s+)?IN\s*\(\s*|=\s*)['"](?:running|awaiting-ruling))\b/is
const openSessionSelector = /\bread:\s*['"]open-for-session['"]/g

const root = resolve(import.meta.dir, '..')
const prefix = 'orchestrator/src/'
const files = sourceFiles(root, ['orchestrator/src', 'orchestrator/hooks'], (path) => {
  return /\.(?:ts|py)$/.test(path) && !/\.(?:test|fixture|test-fixture)\.ts$/.test(path)
})
let remaining = 0
const violations: string[] = []
for (const path of files) {
  const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path
  if (storeModules.test(relative)) continue
  const contents = readFileSync(resolve(root, path), 'utf8')
  const reads = [...contents.matchAll(calls)].map((match) => match[1]!)
  reads.push(...[...contents.matchAll(openSessionSelector)].map(() => 'open-for-session selector'))
  if (openCursorSql.test(contents)) reads.push('direct open cursor SQL')
  const unused = new Set(Object.keys(exceptions[relative] ?? {}))
  for (const read of reads) {
    const reason = unused.delete(read) ? exceptions[relative]?.[read] : undefined
    if (!reason) {
      violations.push(`${path}: ${read}`)
      continue
    }
    remaining++
    console.log(`${path}: ${read} — ${reason}`)
  }
  for (const read of unused) violations.push(`${path}: remove stale exception for ${read}`)
}
console.log(`Current-flow exceptions remaining: ${remaining}`)
if (violations.length) {
  console.error(
    `Read current workflow facts through workflow/current-flow.ts:\n${violations.join('\n')}`,
  )
  process.exitCode = 1
}
