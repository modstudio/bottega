import { expect, test } from 'bun:test'
import { relativePathsSet } from './recipe-relative-paths.ts'

const project = { path: '/p', settings: { worktree: { recipePath: 'p.jsonc' } } }
const load = (relativePaths: boolean) =>
  (() => ({ ok: true, errors: [], recipe: { relativePaths } })) as unknown as Parameters<
    typeof relativePathsSet
  >[1]

test('reports whether any registered tracked recipe sets relativePaths', () => {
  expect(relativePathsSet([project], load(true))).toBe(true)
  expect(relativePathsSet([project], load(false))).toBe(false)
  expect(relativePathsSet([], load(true))).toBe(false)
  expect(relativePathsSet([{ ...project, settings: {} }], load(true))).toBe(false)
})
