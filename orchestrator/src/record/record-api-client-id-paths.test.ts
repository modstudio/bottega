import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const RAW_ID_INTERPOLATION = /\$\{\s*(?:input\.id|id|[A-Za-z_$][\w$]*(?:id|Id))\s*\}/

test('raw id interpolation matcher recognizes unencoded id path segments', () => {
  const samples = [
    '/v1/docs/${id}',
    '/v1/board/${rootId}/replies',
    '/v1/subjects/${input.id}',
    '/v1/docs/${recordPathSegment(id)}',
  ]

  expect(samples.map((line) => RAW_ID_INTERPOLATION.test(line))).toEqual([true, true, true, false])
})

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
