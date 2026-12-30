import { expect, test } from 'bun:test'
import { renderFriction } from './render.ts'
import { assembleFriction, frictionRequest, frictionWeeks } from './report.ts'

test('the reporting week rolls over at Eastern Monday midnight after daylight saving changes', () => {
  const input = frictionRequest.parse({ at: '2026-11-02T04:59:59Z' })
  const weeks = frictionWeeks(input)
  expect(weeks.map((week) => week.start)).toEqual([
    '2026-09-28',
    '2026-10-05',
    '2026-10-12',
    '2026-10-19',
    '2026-10-26',
  ])
  expect(frictionWeeks({ ...input, at: '2026-11-02T05:00:00Z' }).at(-1)).toEqual({
    start: '2026-11-02',
    partial: true,
  })
})

test('empty measured weeks have no rate and unread weeks have no counts', () => {
  const input = frictionRequest.parse({ at: '2026-12-30T12:00:00Z', weeks: 1 })
  const space = { spaceId: 'one', slug: 'one' }
  const empty = assembleFriction(input, [{ ...space, data: { counts: [], machines: [] } }])
  const failed = assembleFriction(input, [{ ...space, error: 'timeout' }])
  expect(empty.measures[0]?.rows[0]?.cells[0]).toMatchObject({ raw: 0, work: 0, rate: null })
  expect(renderFriction(empty)).toContain('0 / 0 (n/a)')
  const notes = empty.measures.find((group) => group.measure === 'notes')!
  expect(notes.note).toContain('are not split by project or machine (no machine recorded)')
  expect(renderFriction(empty)).toContain(notes.note!)
  expect(failed.measures[0]?.rows[0]?.cells).toEqual([
    { reason: 'unavailable' },
    { reason: 'unavailable' },
  ])
  expect(renderFriction(failed)).toContain('Space one unavailable. timeout')
  expect(empty.measures.find((group) => group.measure === 'stuck')?.rows[0]?.cells[0]).toEqual({
    reason: 'n/a',
  })
})

test('a project filter outside the platform reports notes as unavailable in text and JSON', () => {
  const input = frictionRequest.parse({
    at: '2026-12-30T12:00:00Z',
    weeks: 1,
    project: 'another-project',
  })
  const result = assembleFriction(input, [
    { spaceId: 'one', slug: 'one', data: { counts: [], machines: [] } },
  ])
  const explanation = 'Notes are outside the selected project.'
  expect(renderFriction(result)).toContain(explanation)
  expect(JSON.parse(JSON.stringify(result)).measures).toContainEqual(
    expect.objectContaining({
      measure: 'notes',
      note: explanation,
      rows: [
        expect.objectContaining({ cells: [{ reason: 'unavailable' }, { reason: 'unavailable' }] }),
      ],
    }),
  )
})
