// concern: architecture-manifest
/** Hosted board reach module allowlist, split from the record manifest at its file ceiling. */
import { dirname, normalize } from 'node:path'

const file = 'orchestrator/src/record/record-board-reach.ts'

export const recordBoardReachModules = [
  {
    file,
    allowed: [
      'bun',
      '../../../shared/record/tenant.ts',
      '../../../shared/record-timestamp.ts',
      './record-board-contract.ts',
      './record-board-tx.ts',
      './record-cursor.ts',
    ].map((target) => (target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target)),
  },
]
