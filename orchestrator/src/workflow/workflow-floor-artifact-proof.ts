// concern: workflows
/** Decides whether offered artifacts prove the recorded-artifact floor. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { decideProof, type Observation, type Proof } from '../../../shared/proof.ts'
import type { ValidatedArtifactEvidence } from './workflow-artifact-evidence.ts'

const OBLIGATION = 'a recorded artifact for the step'

const UNTIMED_REMEDY = `record the evidence as a posted comment (\`task:<KEY>#comment:<id>\`) or as an attached text (\`${PLATFORM_SLUG} workflow attach\`), whichever the step allows`

function observe({ artifact }: ValidatedArtifactEvidence): Observation {
  if (!artifact.exists) return { obligation: OBLIGATION, state: 'absent', detail: artifact.ref }
  if (artifact.untimed)
    return {
      obligation: OBLIGATION,
      state: 'untimed',
      detail: `${artifact.ref}: ${artifact.untimed}`,
    }
  return { obligation: OBLIGATION, state: 'witnessed', detail: artifact.ref }
}

export function recordedArtifactProof(
  artifacts: readonly ValidatedArtifactEvidence[] | undefined,
): Proof {
  return decideProof({
    obligations: [OBLIGATION],
    observations: (artifacts ?? []).map(observe),
    remedy: UNTIMED_REMEDY,
  })
}

/** Names the unproven obligation when an offered artifact exists but cannot be dated. */
export function untimedArtifactRefusal(
  floorKind: string,
  artifacts: readonly ValidatedArtifactEvidence[] | undefined,
): string | null {
  if (floorKind !== 'recorded-artifact') return null
  const proof = recordedArtifactProof(artifacts)
  const untimed = (artifacts ?? []).find((entry) => entry.artifact.exists && entry.artifact.untimed)
  if (proof.kind !== 'unproven' || !untimed) return null
  return `floor recorded-artifact is unproven: missing ${proof.missing.join(', ')}; ${untimed.artifact.ref} cannot be dated (${untimed.artifact.untimed}); ${proof.remedy}`
}
