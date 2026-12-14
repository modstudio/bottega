import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { HOOK_REFUSALS } from '../../../shared/hook-refusals.ts'
import { renderGrantForm } from '../../../shared/override-vocabulary.ts'

const HOOKS = join(import.meta.dir, '..', '..', 'hooks')

/** The grant command the Python hook helper prints for one code and subject. */
function pythonGrantCommand(code: string, subjectId: string): string {
  const result = Bun.spawnSync(
    [
      'python3',
      '-I',
      '-c',
      'import sys; sys.path.insert(0, sys.argv[1]); import hook_override; print(hook_override.grant_command(sys.argv[2], sys.argv[3]), end="")',
      HOOKS,
      code,
      subjectId,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  expect(result.stderr.toString()).toBe('')
  return result.stdout.toString()
}

test('the Python hook helper and the TypeScript renderer print the same grant form', () => {
  const passable = HOOK_REFUSALS.filter((entry) => entry.subjectKind !== null)
  expect(passable.length).toBeGreaterThan(0)
  for (const entry of passable)
    for (const subjectId of ['/repo', "/my repo/it's", '<session id>'])
      expect(pythonGrantCommand(entry.code, subjectId)).toBe(
        renderGrantForm({
          bin: PLATFORM_SLUG,
          code: entry.code,
          subjectKind: entry.subjectKind!,
          subjectId,
        }),
      )
})
