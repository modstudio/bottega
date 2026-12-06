import { expect, test } from 'bun:test'
import { recordRouteReadFailures, type RecordRouteRead } from './check-record-route-reads.ts'

const point: RecordRouteRead = { route: 'GET /v1/point', kind: 'point' }
const list: RecordRouteRead = {
  route: 'GET /v1/list',
  kind: 'list',
  cap: 'LIST_PAGE_LIMIT',
  cursor: 'after',
}

test('a GET route without a read classification is refused', () => {
  expect(recordRouteReadFailures(['GET /v1/new'], [], new Set())).toEqual([
    'unclassified GET route GET /v1/new',
  ])
})

test('a list whose server cap does not resolve to an export is refused', () => {
  expect(recordRouteReadFailures([list.route], [list], new Set())).toEqual([
    'GET /v1/list page cap LIST_PAGE_LIMIT is not exported',
  ])
  expect(recordRouteReadFailures([list.route], [list], new Set(['LIST_PAGE_LIMIT']))).toEqual([])
})

test('adding an unbounded list route is refused while existing baseline entries remain accepted', () => {
  const unbounded: RecordRouteRead = {
    route: 'GET /v1/legacy-list',
    kind: 'unbounded',
    reason: 'legacy response has no cursor',
  }
  expect(
    recordRouteReadFailures([point.route, unbounded.route], [point, unbounded], new Set()),
  ).toEqual([])
  expect(
    recordRouteReadFailures(
      [point.route, unbounded.route],
      [point, unbounded],
      new Set(),
      new Set([unbounded.route]),
    ),
  ).toEqual(['new unbounded list route GET /v1/legacy-list'])
})
