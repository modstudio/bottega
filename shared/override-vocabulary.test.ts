import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import {
  OVERRIDE_FLAGS,
  overrideFlagDeclaration,
  REMOVED_OVERRIDE_FLAGS,
  renderGrantForm,
  renderOverrideEntry,
  renderOverrideRemedy,
  renderRemovedFlagRefusal,
} from './override-vocabulary.ts'

const BIN = PLATFORM_SLUG

test('the four flags declare themselves in the form the command line reads', () => {
  expect(OVERRIDE_FLAGS.map(overrideFlagDeclaration)).toEqual([
    '--override <code>',
    '--reason <text>',
    '--ruling <question-id>',
    '--disposition <how>',
  ])
})

test('the entry form names the flags in order and leaves out what is absent', () => {
  expect(renderOverrideEntry({ bin: BIN, code: 'x.y' })).toBe(
    `${BIN} --override x.y --reason <why>`,
  )
  expect(
    renderOverrideEntry({
      bin: BIN,
      code: '<code>',
      ruling: 'optional',
      disposition: 'optional',
      followedBy: '<command>',
    }),
  ).toBe(
    `${BIN} --override <code> --reason <why> [--ruling <question id>] [--disposition <false-positive|disproportionate>] <command>`,
  )
  expect(
    renderOverrideEntry({ code: 'x.y', ruling: 'required', followedBy: 'run start ...' }),
  ).toBe('--override x.y --reason <why> --ruling <question id> run start ...')
})

test('the grant form quotes a real subject id and leaves a placeholder bare', () => {
  const input = { bin: BIN, code: 'hook.x', subjectKind: 'checkout' }
  expect(renderGrantForm({ ...input, subjectId: "/my repo/it's" })).toBe(
    `${BIN} --override hook.x --reason <why the refusal does not apply> override grant --code hook.x --subject-kind checkout --subject-id '/my repo/it'\\''s'`,
  )
  expect(renderGrantForm({ ...input, subjectId: '<id>' }).endsWith('--subject-id <id>')).toBe(true)
})

test('the remedy carries the argv form, and the grant form when a subject is named', () => {
  const argv = renderOverrideRemedy({ bin: BIN, code: 'doc.word-limit' })
  expect(argv).toBe(
    `rerun with ${BIN} --override doc.word-limit --reason <why the refusal does not apply> before the command; add --ruling <question id> when the user confirmed it, or --disposition <false-positive|disproportionate> when the refusal is wrong or out of proportion`,
  )
  const subject = { kind: 'doc', id: 'project/p/a' }
  expect(renderOverrideRemedy({ bin: BIN, code: 'doc.word-limit', subject })).toBe(
    `${argv}; for a caller with no command line, run ${renderGrantForm({ bin: BIN, code: 'doc.word-limit', subjectKind: 'doc', subjectId: 'project/p/a' })}, then retry the call`,
  )
})

test('every removed row names a verb, a flag, a passed code and a refusal code', () => {
  for (const row of REMOVED_OVERRIDE_FLAGS) {
    expect(row.verbs.length).toBeGreaterThan(0)
    expect(row.flag.startsWith('--')).toBe(true)
    expect(row.passes).toMatch(/^[a-z-]+\.[a-z-]+$/)
    expect(row.refusalCode.endsWith('-removed')).toBe(true)
  }
})

test('a removed-flag refusal counts its flags, names the code and shows the example its row asks for', () => {
  const row = (flag: string) => REMOVED_OVERRIDE_FLAGS.find((entry) => entry.flag === flag)!
  const remedy = 'rerun with the entry form'
  const turn = REMOVED_OVERRIDE_FLAGS.filter((entry) => entry.verbs.includes('run continue'))
  expect(renderRemovedFlagRefusal({ bin: BIN, verb: 'run continue', used: turn, remedy })).toEqual({
    code: 'run.override-unbound-removed',
    condition:
      'refusing --override-unbound and --from-operator on run continue: they were removed and pass nothing',
    remedy: `${remedy}; for example ${BIN} --override dispatch.unbound-run --reason <why> --ruling <question id> run continue ...`,
  })
  expect(
    renderRemovedFlagRefusal({
      bin: BIN,
      verb: 'task new',
      used: [row('--allow-duplicate [reason]')],
      remedy,
    }),
  ).toEqual({
    code: 'task.allow-duplicate-removed',
    condition: 'refusing --allow-duplicate on task new: it was removed and passes nothing',
    remedy: `${remedy}; for example ${BIN} --override task.possible-duplicate --reason <why> task new ...`,
  })
  expect(
    renderRemovedFlagRefusal({
      bin: BIN,
      verb: 'doc set',
      used: [row('--force-inject <value>')],
      remedy,
    }).remedy,
  ).toBe(remedy)
})
