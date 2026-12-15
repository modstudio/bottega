import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseForOverrideArgs,
  requireForOverrideCode,
  rulingBindingRefusal,
} from './override-binding.ts'

test('--for-override is taken out of the arguments and validated', () => {
  expect(parseForOverrideArgs(['a', '--for-override', 'database.runs-in-flight', 'b'])).toEqual({
    argv: ['a', 'b'],
    code: 'database.runs-in-flight',
  })
  expect(parseForOverrideArgs(['--for-override=doc.word-limit']).code).toBe('doc.word-limit')
  expect(parseForOverrideArgs(['a']).code).toBeNull()
  expect(() => parseForOverrideArgs(['--for-override', 'nope'])).toThrow(
    /refusal-override\.unknown-code/,
  )
  expect(() => requireForOverrideCode('')).toThrow(/refusal-override\.unknown-code/)
  expect(() =>
    parseForOverrideArgs(['--for-override=doc.word-limit', '--for-override=doc.form-missing']),
  ).toThrow(/only once/)
})

test('a ruling bound to another code is refused, and an unbound or matching one is not', () => {
  expect(rulingBindingRefusal('7', null, 'doc.word-limit')).toBeNull()
  expect(rulingBindingRefusal('7', 'doc.word-limit', 'doc.word-limit')).toBeNull()
  expect(rulingBindingRefusal('7', 'doc.word-limit', 'doc.form-missing')?.code).toBe(
    'refusal-override.ruling-bound-elsewhere',
  )
})

const SRC = fileURLToPath(new URL('..', import.meta.url))

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return sources(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [path] : []
  })
}

/**
 * Class guard for DEV-2902: a user-only override code passes only on a ruling the user gave, and
 * the one place that decides it is `resolveUserRuling` in `refusal-override-request.ts`. No other
 * file of the override concern may read the answerer kind or the user kind, and only that file
 * may mint an override request of type user.
 */
test('only resolveUserRuling reads the user answerer kind inside the override concern', () => {
  const readers = sources(join(SRC, 'refusal-override'))
    .filter((path) =>
      /answerer_kind|ANSWERER_KIND_OPERATOR|answererKind/.test(readFileSync(path, 'utf8')),
    )
    .map((path) => relative(SRC, path))
  expect(readers).toEqual(['refusal-override/refusal-override-request.ts'])
})

test('a request of type user is built only from a resolved ruling', () => {
  const minters = sources(SRC)
    .filter((path) => /'bypass' : 'user'/.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path))
  expect(minters).toEqual(['refusal-override/refusal-override-request.ts'])
})

test('resolveUserRuling checks the answerer kind and the code binding', () => {
  const text = readFileSync(join(SRC, 'refusal-override/refusal-override-request.ts'), 'utf8')
  const body = text.slice(text.indexOf('async function resolveUserRuling'))
  expect(body).toContain('ANSWERER_KIND_OPERATOR')
  expect(body).toContain('rulingBindingRefusal')
})
