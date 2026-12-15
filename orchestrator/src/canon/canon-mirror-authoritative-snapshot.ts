import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  activeReviewFunnelPolicy,
  type VersionedReviewFunnelPolicy,
} from '../review-funnel/review-funnel-policy.ts'
import {
  type CanonMirrorRevisionSnapshot,
  canonMirrorRevisionSnapshot,
} from './canon-mirror-revisions.ts'
import { storedRepositoryCanonRows } from './canon-stored-rows.ts'

export type CanonMirrorRows = Awaited<ReturnType<typeof storedRepositoryCanonRows>>

export type CanonMirrorAuthoritativeSnapshot = {
  rows: CanonMirrorRows
  revisions: CanonMirrorRevisionSnapshot
  reviewPolicy: VersionedReviewFunnelPolicy
}

export type { VersionedReviewFunnelPolicy }

export async function canonMirrorAuthoritativeSnapshot(
  project: string,
): Promise<CanonMirrorAuthoritativeSnapshot> {
  try {
    const [rows, revisions, reviewPolicy] = await Promise.all([
      storedRepositoryCanonRows(project),
      canonMirrorRevisionSnapshot(project),
      activeReviewFunnelPolicy(),
    ])
    return { rows, revisions, reviewPolicy }
  } catch (cause) {
    throw new RefusalError(
      refusal(
        'canon.mirror-authoritative-read-failed',
        `refusing canon mirror before taking the worktree lock: authoritative canon could not be read: ${String((cause as Error).message ?? cause)}`,
        { kind: 'edit', text: 'verify record access and retry canon mirror' },
      ),
    )
  }
}
