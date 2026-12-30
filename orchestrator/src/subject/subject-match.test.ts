import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import type { SubjectOutput } from '../../../shared/subjects.ts'
import { resolveHostedSubject } from './subject-match.ts'

const at = '2026-01-01T00:00:00.000Z'
const subject = (name: string, retiredAt: string | null = null): SubjectOutput => ({
  id: newRecordId(),
  project: 'fixture',
  name,
  definition: name,
  position: 0,
  parentId: null,
  state: retiredAt ? 'retired' : 'active',
  retiredAt,
  createdAt: at,
  updatedAt: at,
})

test('a name finds only the active subject and an id also finds a retired one', () => {
  const retired = subject('Topic', at)
  const active = subject('Topic')
  expect(resolveHostedSubject('fixture', 'Topic', [retired, active])).toBe(active)
  expect(resolveHostedSubject('fixture', retired.id, [retired, active])).toBe(retired)
  expect(() => resolveHostedSubject('fixture', 'Topic', [retired])).toThrow(
    'cannot resolve subject "Topic" in project fixture',
  )
})

test('a name shared by two active subjects is refused', () => {
  const rows = [subject('Topic'), subject('Topic')]
  expect(() => resolveHostedSubject('fixture', 'Topic', rows)).toThrow('cannot resolve subject')
})
