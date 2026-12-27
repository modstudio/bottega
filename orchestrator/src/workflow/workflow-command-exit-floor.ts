// concern: workflow command-exit floor
/** Decides command-result evidence by each cited command's latest recorded run. */

import { readLeadingOverrideFlags } from '../../../shared/override-vocabulary.ts'
import type { ValidatedArtifactEvidence } from './workflow-artifact-evidence.ts'
import type { CommandEvidence } from './workflow-floor-kinds.ts'

type CommandExitEvidence = {
  gate?: {
    finished: boolean
    exitCode: number | null
    project: string | null
    commit: string | null
  }
  run?: { terminal: boolean; exitCode: number | null }
  tree?: { project: string; commit: string | null }
  artifacts?: ValidatedArtifactEvidence[]
}

type LatestCommandResult = {
  sequence: number
  exitCode: number
  eligible: boolean
  entry: ValidatedArtifactEvidence
}

function execIdentity(entry: NonNullable<ValidatedArtifactEvidence['exec']>): string {
  if (entry.argv === null) return `withheld:${entry.recordId}`
  const leadingOverrideWords = readLeadingOverrideFlags(entry.argv.slice(1)).length
  return JSON.stringify([entry.argv[0], ...entry.argv.slice(1 + leadingOverrideWords)])
}

function latestArtifactResults(artifacts: ValidatedArtifactEvidence[]): LatestCommandResult[] {
  const latest = new Map<string, LatestCommandResult>()
  for (const entry of artifacts) {
    const result = entry.exec
      ? {
          identity: execIdentity(entry.exec),
          sequence: entry.exec.id,
          exitCode: entry.exec.exitCode,
          entry,
          eligible:
            (entry.exec.sessionMatches || entry.exec.sessionAdoptedCursor) &&
            entry.exec.createdAfterStepActivation,
        }
      : entry.probe
        ? {
            identity: `withheld-probe:${entry.probe.id}`,
            sequence: entry.probe.id,
            exitCode: entry.probe.exitCode,
            entry,
            eligible: true,
          }
        : undefined
    if (!result) continue
    const previous = latest.get(result.identity)
    if (!previous || result.sequence > previous.sequence) latest.set(result.identity, result)
  }
  return [...latest.values()]
}

export function commandExitFloorMet(input: {
  expectedExitCode: number
  commandEvidence?: CommandEvidence
  evidence: CommandExitEvidence
  artifactMet?: (entry: ValidatedArtifactEvidence) => boolean
}): boolean {
  const { artifactMet, commandEvidence, evidence, expectedExitCode } = input
  const gate = evidence.gate
  const gateCited = Boolean(gate?.finished)
  const gateOk = Boolean(
    gate?.finished &&
      gate.exitCode === expectedExitCode &&
      (!commandEvidence ||
        (gate.project === evidence.tree?.project &&
          gate.commit !== null &&
          evidence.tree?.commit !== null &&
          gate.commit === evidence.tree?.commit)),
  )
  const run = evidence.run
  const runCited = Boolean(run?.terminal)
  const runOk = Boolean(run?.terminal && run.exitCode === expectedExitCode)
  const artifacts = latestArtifactResults(evidence.artifacts ?? [])
  const artifactsOk =
    artifacts.length > 0 &&
    artifacts.every((result) => result.exitCode === expectedExitCode) &&
    artifacts.some((result) => (artifactMet ? artifactMet(result.entry) : result.eligible))
  const artifactOnlyOk =
    artifactMet !== undefined &&
    (evidence.artifacts ?? []).some(
      (entry) => !entry.exec && !entry.probe && artifactMet(entry),
    )

  const citedFailure =
    (gateCited && gate?.exitCode !== expectedExitCode) ||
    (runCited && run?.exitCode !== expectedExitCode) ||
    artifacts.some((result) => result.exitCode !== expectedExitCode)
  if (citedFailure) return false
  if (commandEvidence === 'gate') return gateOk
  if (commandEvidence === 'pull-request') return artifactsOk || artifactOnlyOk
  return gateOk || runOk || artifactsOk
}
