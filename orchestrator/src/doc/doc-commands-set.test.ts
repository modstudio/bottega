import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { DOC_SET_COMMAND, effectiveDocSetTitle, missingDocSetArguments } from './doc-commands.ts'

test('doc set refusals name every unmet argument and the full command', () => {
  const cases = [
    [{}, ['slug', '--scope', '--title', '--reason']],
    [
      { slug: 'new', scope: 'project', creating: true },
      ['--title', '--reason'],
    ],
    [{ slug: 'existing', scope: 'project', creating: false }, ['--reason']],
  ] as const
  for (const [input, missing] of cases) {
    expect(missingDocSetArguments(input)).toEqual(missing)
    for (const argument of missing) expect(DOC_SET_COMMAND).toContain(argument)
  }
})

test('doc set requires a title only when no stored title exists', () => {
  expect(effectiveDocSetTitle(undefined, undefined)).toBeUndefined()
  expect(effectiveDocSetTitle(undefined, 'Stored title')).toBe('Stored title')
  expect(effectiveDocSetTitle('New title', 'Stored title')).toBe('New title')
})

test('the ten doc write-path class-measure signatures are absent', () => {
  const sources = {
    commands: readFileSync(new URL('doc-commands.ts', import.meta.url), 'utf8'),
    docs: readFileSync(new URL('docs.ts', import.meta.url), 'utf8'),
    lint: readFileSync(new URL('doc-lint.ts', import.meta.url), 'utf8'),
    lintAdapter: readFileSync(new URL('doc-lint-adapter.ts', import.meta.url), 'utf8'),
    tree: readFileSync(new URL('doc-write-tree.ts', import.meta.url), 'utf8'),
    canonLint: readFileSync(new URL('../canon/canon-lint.ts', import.meta.url), 'utf8'),
    canon: readFileSync(new URL('../canon/canon.ts', import.meta.url), 'utf8'),
    commandRegistration: readFileSync(new URL('../commands/docs.ts', import.meta.url), 'utf8'),
    prose: readFileSync(new URL('../../../shared/prose/prose-lint.ts', import.meta.url), 'utf8'),
  }
  const signatures = [
    [sources.commands, 'title === undefined || !reason?.trim()'],
    [sources.docs, "prior?.delivery ??\n    'inject'"],
    [sources.canon, "'orchestrator/package.json',\n    'hub/package.json'"],
    [sources.canonLint, 'file.text.split(/\\r?\\n/).flatMap'],
    [sources.lint, "doc.kind === 'article' ? ''"],
    [sources.tree, "if (input.scope !== 'canon') return undefined"],
    [sources.commands, 'listedLintedDocs(flags, lintStoredDoc)'],
    [sources.prose, 'const prose = proseOnly(line)\n'],
    [sources.commandRegistration, "o('--k <value>')"],
    [sources.lintAdapter, 'selectedTree?.project.name'],
  ] as const
  for (const [source, signature] of signatures) expect(source).not.toContain(signature)
})
