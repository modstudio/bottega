import { expect, test } from 'bun:test'
import { scriptRuntimeRegistrationFindings } from './check-script-runtime-registration.ts'

test('flags an offender that imports the default database without registration', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/offender.ts': "import { db } from '../orchestrator/src/database/db.ts'\nvoid db()",
    }),
  ).toEqual(['scripts/offender.ts'])
})

test('accepts a script that registers the standard runtime', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/registered.ts': [
        "import { db } from '../orchestrator/src/database/db.ts'",
        "import { registerStandardRuntime } from '../orchestrator/src/runtime/runtime-registration.ts'",
        'registerStandardRuntime()',
        'void db()',
      ].join('\n'),
    }),
  ).toEqual([])
})

test('accepts a script that uses a read-only opener', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/read-only.ts': [
        "import { openReadOnlyDatabase } from '../orchestrator/src/database/db.ts'",
        'void openReadOnlyDatabase()',
      ].join('\n'),
    }),
  ).toEqual([])
})

test('ignores a type-only default-store import', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/types.ts': [
        "import type { Database } from '../orchestrator/src/database/db.ts'",
        "import { type Project } from '../orchestrator/src/project/projects.ts'",
        'void ({} as Database)',
        'void ({} as Project)',
      ].join('\n'),
    }),
  ).toEqual([])
})

test('does not accept a registration name in a comment or string', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/comment.ts': [
        "import { db } from '../orchestrator/src/database/db.ts'",
        '// registerStandardRuntime()',
        "const remedy = 'registerStandardRuntime()'",
        'void db()',
        'void remedy',
      ].join('\n'),
    }),
  ).toEqual(['scripts/comment.ts'])
})

test('flags a dynamic default-store import without registration', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'scripts/dynamic.ts':
        "const database = await import('../orchestrator/src/database/db.ts')\nvoid database.db()",
      'scripts/undecidable.ts':
        "const database = await import(root + '/orchestrator/src/database/db.ts')",
    }),
  ).toEqual(['scripts/dynamic.ts', 'scripts/undecidable.ts'])
})

test('resolves default-store imports from orchestrator scripts', () => {
  expect(
    scriptRuntimeRegistrationFindings({
      'orchestrator/scripts/offender.ts': "import { db } from '../src/database/db.ts'\nvoid db()",
    }),
  ).toEqual(['orchestrator/scripts/offender.ts'])
})
