import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { LIFECYCLE_STAGE_STATUSES, LIFECYCLE_STAGES } from '../lifecycle-stages.ts'

const migration = readFileSync(
  new URL('./migrations/20261215224554_dev_2906_lifecycle/migration.sql', import.meta.url),
  'utf8',
)

function valuesInConstraint(name: string): string[] {
  const match = migration.match(
    new RegExp(`CONSTRAINT "${name}" CHECK \\([^\\n]+ IN \\(([^)]+)\\)`),
  )
  if (!match?.[1]) throw new Error(`${name} values were not found in the generated migration`)
  return [...match[1].matchAll(/'([^']+)'/g)].map((value) => value[1]!)
}

test('generated lifecycle CHECK lists equal the shared constants', () => {
  expect(valuesInConstraint('lifecycle_stage_attempt_stage_check')).toEqual([...LIFECYCLE_STAGES])
  expect(valuesInConstraint('lifecycle_stage_attempt_status_check')).toEqual(
    [...LIFECYCLE_STAGE_STATUSES],
  )
})
