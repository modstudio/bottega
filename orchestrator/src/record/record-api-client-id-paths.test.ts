import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RAW_ID_INTERPOLATION = /\$\{\s*(?:input\.id|[A-Za-z_$][\w$]*(?:id|Id))\s*\}/

test('record API request paths encode every id-named path interpolation', () => {
  const files = readdirSync(import.meta.dir).filter(
    (name) =>
      name.startsWith('record-api-client') && name.endsWith('.ts') && !name.endsWith('.test.ts'),
  )
  const findings = files.flatMap((file) =>
    readFileSync(join(import.meta.dir, file), 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        line.includes('/') && RAW_ID_INTERPOLATION.test(line)
          ? [{ file, line: index + 1, rule: 'wrap id path segments with recordPathSegment' }]
          : [],
      ),
  )

  expect(findings).toEqual([])
})
