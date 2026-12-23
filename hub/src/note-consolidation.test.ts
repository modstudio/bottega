import { expect, test } from 'bun:test'
import {
  consolidateProposedClasses,
  NOTE_CLASS_GROUP_CAP,
  validateConsolidation,
} from './note-consolidation.ts'
import { type NoteProposal, rankNoteClasses, type SeedClass } from './note-curation-decisions.ts'

const seed: SeedClass[] = [
  { code: 'C1', name: 'One', definition: 'one' },
  { code: 'C2', name: 'Two', definition: 'two' },
]
const proposal = (label: string, name: string): NoteProposal => ({
  label,
  class: { proposed: { name, definition: `def ${name}` } },
  duplicate_of: null,
  still_holds: 'yes',
  reason: 'r',
  source: 'curator',
})
const seeded = (label: string): NoteProposal => ({
  label,
  class: { seed: 'C1' },
  duplicate_of: null,
  still_holds: 'yes',
  reason: 'r',
  source: 'jev',
})
const note = (label: string) => ({
  record_id: label,
  label,
  project: 'alpha',
  text: label,
  sightings: 1,
  created_at: '2026-01-01',
})

const names300 = Array.from({ length: 300 }, (_, index) => `name ${index}`)
const proposals300 = names300.map((name, index) => proposal(`alpha#${index}`, name))
const notes300 = proposals300.map(({ label }) => note(label))

const groupedReply = {
  mappings: names300.map((name, index) =>
    index % 50 === 0
      ? { name, kind: 'none', value: '', definition: '' }
      : index % 3 === 0
        ? { name, kind: 'seed', value: 'C2', definition: '' }
        : {
            name,
            kind: 'group',
            value: `group ${index % 9}`,
            definition: `definition ${index % 9}`,
          },
  ),
}

test('300 proposed names mapped onto 9 groups plus 2 seeds stay within the cap', async () => {
  const result = await consolidateProposedClasses(
    '/tmp/alpha',
    [seeded('alpha#s'), ...proposals300],
    seed,
    async () => ({ runId: 'r1', reply: groupedReply }),
  )
  expect(result.stopped).toBeNull()
  const ranking = rankNoteClasses([...notes300, note('alpha#s')], result.proposals, seed)
  expect(ranking.length).toBeLessThanOrEqual(NOTE_CLASS_GROUP_CAP)
  expect(ranking.length).toBeGreaterThan(seed.length)
})

test('the prompt includes the first non-empty definition for every proposed name', async () => {
  let prompt = ''
  await consolidateProposedClasses(
    '/tmp/alpha',
    [proposal('alpha#1', 'Shared'), proposal('alpha#2', 'Shared'), proposal('alpha#3', 'Other')],
    seed,
    async (_cwd, sent) => {
      prompt = sent
      return {
        runId: 'r1',
        reply: {
          mappings: [
            { name: 'Shared', kind: 'none', value: '', definition: '' },
            { name: 'Other', kind: 'none', value: '', definition: '' },
          ],
        },
      }
    },
  )
  expect(prompt).toContain('- Shared — def Shared (2 notes)')
  expect(prompt).toContain('- Other — def Other (1 notes)')
})

test('a name mapped to none leaves the ranking and stays in the record mapping', async () => {
  const result = await consolidateProposedClasses('/tmp/alpha', proposals300, seed, async () => ({
    runId: 'r1',
    reply: groupedReply,
  }))
  expect(result.proposals.some(({ label }) => label === 'alpha#0')).toBeFalse()
  expect(result.mappings.find(({ name }) => name === 'name 0')?.kind).toBe('none')
  expect(result.mappings).toHaveLength(300)
})

test('a refused reply ranks seed proposals only and names the reason', async () => {
  const overCap = {
    mappings: names300.map((name, index) => ({
      name,
      kind: 'group',
      value: `group ${index}`,
      definition: 'd',
    })),
  }
  const result = await consolidateProposedClasses(
    '/tmp/alpha',
    [seeded('alpha#s'), ...proposals300],
    seed,
    async () => ({ runId: 'r1', reply: overCap }),
  )
  expect(result.stopped).toContain('over the cap of 15')
  expect(result.mappings).toEqual([])
  expect(result.proposals.map(({ label }) => label)).toEqual(['alpha#s'])
})

test('a failed call ranks seed proposals only', async () => {
  const result = await consolidateProposedClasses(
    '/tmp/alpha',
    [seeded('alpha#s'), proposal('alpha#1', 'x')],
    seed,
    async () => {
      throw new Error('r9: run failed')
    },
  )
  expect(result.stopped).toBe('r9: run failed')
  expect(result.proposals.map(({ label }) => label)).toEqual(['alpha#s'])
})

test('no call is made when nothing proposed a new class', async () => {
  let calls = 0
  const result = await consolidateProposedClasses(
    '/tmp/alpha',
    [seeded('alpha#s')],
    seed,
    async () => {
      calls++
      return { runId: 'r1', reply: { mappings: [] } }
    },
  )
  expect(calls).toBe(0)
  expect(result.proposals).toHaveLength(1)
})

test('a seed at or over the cap refuses before dispatch and names the epic condition', async () => {
  let calls = 0
  const fullSeed = Array.from({ length: NOTE_CLASS_GROUP_CAP }, (_, index) => ({
    code: `C${index + 1}`,
    name: `Class ${index + 1}`,
    definition: `definition ${index + 1}`,
  }))
  const result = await consolidateProposedClasses(
    '/tmp/alpha',
    [seeded('alpha#s'), proposal('alpha#1', 'x')],
    fullSeed,
    async () => {
      calls++
      return { runId: 'r1', reply: { mappings: [] } }
    },
  )
  expect(calls).toBe(0)
  expect(result.proposals.map(({ label }) => label)).toEqual(['alpha#s'])
  expect(result.stopped).toBe(
    'the class epic holds 15 open classes, at or over the cap of 15; close or merge classes under the epic before consolidation can run',
  )
})

test('validation refuses a missing, duplicated or unknown-seed mapping', () => {
  const names = ['a', 'b']
  const base = { names, seed, cap: 15 }
  const entry = (name: string, kind: string, value = '') => ({ name, kind, value, definition: 'd' })
  expect(
    validateConsolidation({ ...base, reply: { mappings: [entry('a', 'none')] } }),
  ).toMatchObject({ ok: false, reason: expect.stringContaining('unmapped') })
  expect(
    validateConsolidation({
      ...base,
      reply: { mappings: [entry('a', 'none'), entry('a', 'none'), entry('b', 'none')] },
    }),
  ).toMatchObject({ ok: false, reason: expect.stringContaining('more than once') })
  expect(
    validateConsolidation({
      ...base,
      reply: { mappings: [entry('a', 'seed', 'C9'), entry('b', 'none')] },
    }),
  ).toMatchObject({ ok: false, reason: expect.stringContaining('C9') })
  expect(
    validateConsolidation({
      ...base,
      reply: { mappings: [entry('a', 'seed', 'C1'), entry('b', 'none')] },
    }),
  ).toMatchObject({ ok: true })
  expect(validateConsolidation({ ...base, reply: 'nope' })).toMatchObject({ ok: false })
})

test('seeds count toward the cap', () => {
  const entry = (name: string, value: string) => ({ name, kind: 'group', value, definition: 'd' })
  const names = ['a', 'b']
  expect(
    validateConsolidation({
      names,
      seed,
      cap: 3,
      reply: { mappings: [entry('a', 'g1'), entry('b', 'g2')] },
    }),
  ).toMatchObject({ ok: false })
  expect(
    validateConsolidation({
      names,
      seed,
      cap: 3,
      reply: { mappings: [entry('a', 'g1'), entry('b', 'g1')] },
    }),
  ).toMatchObject({ ok: true })
})
