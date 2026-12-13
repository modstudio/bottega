// concern: lineage command adapter
/** Validates and presents the lineage service without owning its policy. */

import type { Command } from 'commander'
import { LINEAGE_KINDS, type LineageKind } from '../lineage/lineage-decision.ts'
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
  lineage: typeof checkLineage
  output: typeof log
}

const lineageCommandDependencies: LineageCommandDependencies = {
  lineage: checkLineage,
  output: log,
}

function lineageKind(value: string): LineageKind {
  if (LINEAGE_KINDS.includes(value as LineageKind)) return value as LineageKind
  throw new Error(`lineage kind must be one of ${LINEAGE_KINDS.join(', ')}`)
}

function runLineageCheck(options: LineageOptions, dependencies: LineageCommandDependencies): void {
  const result = dependencies.lineage({
    cwd: options.cwd ?? process.cwd(),
    evidence: options.evidence,
    target: options.target,
    kind: lineageKind(options.kind),
    requiredPathChanged: options.requiredPathChanged,
  })
  if (options.json) {
    dependencies.output(JSON.stringify(result))
  } else {
    dependencies.output(`relation: ${result.relation}`)
    dependencies.output(`answer: ${result.answer}`)
    dependencies.output(`reason: ${result.reason}`)
    if (result.answer === 'cannot-tell')
      dependencies.output(`establish with: ${result.establishingCommand}`)
    dependencies.output(`elapsed: ${result.elapsedMs.toFixed(1)}ms`)
  }
  process.exitCode = result.answer === 'covered' ? 0 : 1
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
