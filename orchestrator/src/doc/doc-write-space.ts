// concern: document-write-space

import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import type { DocWriteTarget } from './doc-authoritative-read.ts'

export function hostedDocWriteDestination(target: DocWriteTarget, address: string) {
  if (target.doc && !target.spaceId)
    throw new RefusalError(
      refusal(
        'doc.hosted-write-no-space',
        `refusing hosted write for ${address}: the read target names no space`,
        { kind: 'edit', text: `read ${address} from a hosted space, then retry the write` },
      ),
    )
  return target.spaceId
}
