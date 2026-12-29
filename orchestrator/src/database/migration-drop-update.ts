// concern: migration drop preflight for machine update
/** Owns the lifetime of a recorded drop pass around the migration child. */

import { recordRequestedPass } from '../refusal-override/refusal-override-pass.ts'
import { spendRefusalOverride } from '../refusal-override/refusal-override-spend.ts'
import { withSynchronousDatabaseForMigrationStep } from './db.ts'
import {
  describeMigrationDrop,
  dropOverrideSubject,
  liveRowsRefusal,
  MIGRATION_LIVE_ROWS,
} from './migration-drop-check.ts'
import type { MigrationDropResult } from './migration-drop-decision.ts'
import { runWithCleanupAsync } from './migration-guard-cleanup.ts'

export async function withMigrationDropPreflight(
  drops: readonly MigrationDropResult[],
  presentation: { log(value: string): void },
  apply: () => Promise<void>,
): Promise<void> {
  for (const drop of drops) {
    if (drop.state === 'undecided') presentation.log(describeMigrationDrop(drop))
  }
  const blocked = drops.filter((drop) => drop.state === 'blocked')
  if (!blocked.length) return apply()

  const subject = dropOverrideSubject(blocked)
  const recorded = withSynchronousDatabaseForMigrationStep((database) =>
    recordRequestedPass(MIGRATION_LIVE_ROWS, subject, database),
  )
  if (!recorded) {
    const first = blocked[0]!.migration
    const passable = !drops.some((drop) => drop.state === 'undecided' && drop.migration === first)
    throw liveRowsRefusal(drops, passable)
  }
  await runWithCleanupAsync(apply, () => {
    withSynchronousDatabaseForMigrationStep((database) =>
      spendRefusalOverride(database, {
        code: MIGRATION_LIVE_ROWS,
        subjectKind: subject.kind,
        subjectId: subject.id,
      }),
    )
  })
}
