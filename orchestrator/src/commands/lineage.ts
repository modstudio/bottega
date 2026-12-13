// concern: lineage command adapter
/** Validates and presents the lineage service without owning its policy. */

import type { Command } from 'commander'
import { LINEAGE_KINDS, type LineageKind } from '../lineage/lineage-decision.ts'
import { recordLineageDecision } from '../lineage/lineage-history.ts'
import { checkLineage } from '../lineage/lineage-service.ts'
import { log } from './support.ts'

type LineageOptions = {
  evidence: string
  target: string
  kind: string
  cwd?: string
  requiredPathChanged?: boolean
  json?: boolean
}

export type LineageCommandDependencies = {
  check: typeof checkLineage
  record: typeof recordLineageDecision
}

const lineageCommandDependencies: LineageCommandDependencies = {
  check: checkLineage,
  record: recordLineageDecision,
}

function lineageKind(value: string): LineageKind {
  if (LINEAGE_KINDS.includes(value as LineageKind)) return value as LineageKind
  throw new Error(`lineage kind must be one of ${LINEAGE_KINDS.join(', ')}`)
}

function runLineageCheck(
  options: LineageOptions,
  dependencies: LineageCommandDependencies,
): void {
  const result = dependencies.check({
    cwd: options.cwd ?? process.cwd(),
    evidence: options.evidence,
    target: options.target,
    kind: lineageKind(options.kind),
    requiredPathChanged: options.requiredPathChanged,
  })
  dependencies.record({
    evidence: options.evidence,
    target: options.target,
    kind: options.kind,
    result,
  })
  if (options.json) {
    log(JSON.stringify(result))
  } else {
    log(`relation: ${result.relation}`)
    log(`answer: ${result.answer}`)
    log(`reason: ${result.reason}`)
    if (result.answer === 'cannot-tell') log(`establish with: ${result.establishingCommand}`)
    log(`elapsed: ${result.elapsedMs.toFixed(1)}ms`)
  }
  if (result.answer !== 'covered') process.exitCode = 1
}

export function register(
  program: Command,
  dependencies: LineageCommandDependencies = lineageCommandDependencies,
): void {
  program
    .command('lineage')
    .description('check whether evidence recorded at one commit still stands for another')
    .command('check')
    .description('report the relation and coverage answer for two commits')
    .requiredOption('--evidence <commit>', 'commit where the evidence was recorded')
    .requiredOption('--target <commit>', 'commit the evidence must cover')
    .requiredOption('--kind <kind>', `evidence kind: ${LINEAGE_KINDS.join(', ')}`)
    .option('--cwd <path>', 'repository checkout to inspect')
    .option(
      '--required-path-changed',
      'release policy: a path requiring the rung changed after the evidence commit',
    )
    .option('--json', 'write the relation, answer, reason, remedy, and elapsed time as JSON')
    .allowExcessArguments(false)
    .action((options: LineageOptions) => runLineageCheck(options, dependencies))
}
