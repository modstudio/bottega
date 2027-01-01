// concern: workflow-floor-note-evidence
/** Resolves note artifacts through the injected hub-note reader. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ValidatedArtifactEvidence } from './workflow-artifact-evidence.ts'
import type { ArtifactRef } from './workflow-artifact-reference.ts'
import {
  requireMutableArtifactFreshness,
  requireReturnedStepFreshness,
} from './workflow-floor-artifact-freshness.ts'
import {
  type FloorEvidencePorts,
  invokeFloorEvidencePort,
} from './workflow-floor-evidence-replay.ts'

function noteArtifactNeedsFreshness(
  promotedTask: string | null,
  workflowKey: string,
  isTaskOpenWithNotesFloor: boolean,
): boolean {
  return !isTaskOpenWithNotesFloor || promotedTask !== workflowKey
}

export async function gatherNoteArtifactEvidence(
  parsed: Extract<ArtifactRef, { kind: 'note' }>,
  offeredArtifact: string,
  project: string,
  stepActivatedAt: string,
  workflowKey: string,
  isTaskOpenWithNotesFloor: boolean,
  ports: FloorEvidencePorts,
  returnedAt?: string,
): Promise<{
  artifact: ValidatedArtifactEvidence['artifact']
  note: NonNullable<ValidatedArtifactEvidence['note']>
}> {
  if (!ports.readNote)
    throw new Error(`--artifact ${offeredArtifact} needs note evidence and no reader was provided`)
  const note = await invokeFloorEvidencePort(
    ports,
    'readNote',
    ports.readNote,
    project,
    parsed.reference,
  )
  const evidence = {
    reference: parsed.reference,
    recordId: note?.recordId ?? null,
    label: note?.label ?? null,
    promotedTask: note?.promotedTask ?? null,
    staleAt: note?.staleAt ?? null,
    writtenAt: note?.writtenAt,
  }
  const sighting = `\`${PLATFORM_SLUG} note new --same-as ${evidence.label ?? parsed.reference} --project ${project} "<sighting>"\``
  if (evidence.recordId)
    requireReturnedStepFreshness(
      'note',
      evidence.writtenAt,
      returnedAt,
      `record a sighting after the return with ${sighting}, then cite the note`,
    )
  if (
    evidence.recordId &&
    noteArtifactNeedsFreshness(evidence.promotedTask, workflowKey, isTaskOpenWithNotesFloor)
  ) {
    requireMutableArtifactFreshness(
      'note',
      evidence.writtenAt,
      stepActivatedAt,
      `record a sighting during this step with ${sighting}, then cite the note`,
    )
  }
  return {
    artifact: { ref: offeredArtifact, exists: evidence.recordId !== null },
    note: evidence,
  }
}
