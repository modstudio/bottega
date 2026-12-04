// concern: workflow required sections floor
/** Decides whether the met recorded-artifact floor carries all required headings. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { missingRequiredHeadings } from './workflow-required-headings.ts'

type SectionsFloor = { kind: string; sections?: readonly string[] }
type SectionsEvidence = {
  artifacts?: readonly {
    artifact: { ref: string; exists: boolean; attachedText?: { body: string } }
  }[]
}

const attachRemedy = () =>
  `attach a text carrying the required headings with \`${PLATFORM_SLUG} workflow attach --cursor <cursor> --file <path>\``

export function requiredSectionsFloorRefusal(
  met: readonly SectionsFloor[],
  evidence: SectionsEvidence,
): string | null {
  const floor = met.find(
    (candidate) => candidate.kind === 'recorded-artifact' && candidate.sections?.length,
  )
  if (!floor || met.some((candidate) => candidate !== floor)) return null
  const sections = floor.sections!
  const artifacts = evidence.artifacts ?? []
  if (artifacts.some((entry) => entry.artifact.ref !== 'attached-text'))
    return `this step requires an attached text carrying the headings: ${sections.join(', ')}; ${attachRemedy()}`
  const attached = artifacts.filter(
    (entry) => entry.artifact.ref === 'attached-text' && entry.artifact.exists,
  )
  if (!attached.length) return null
  const missingByText = attached.map((entry) =>
    missingRequiredHeadings(entry.artifact.attachedText?.body ?? '', sections),
  )
  if (missingByText.some((missing) => missing.length === 0)) return null
  return `the attached text is missing required headings: ${missingByText[0]!.join(', ')}; ${attachRemedy()}`
}
