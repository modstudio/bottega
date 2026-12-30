import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { taskShapeContractText } from '../../../shared/task-shape-contract.ts'
import { reportTaskShapeCopies } from './task-shape-copy-doctor.ts'

const root = mkdtempSync(join(tmpdir(), 'task-shape-copy-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function project(name: string, copy: string | null, protocol = 'array-mcp' as const) {
  const path = join(root, name)
  mkdirSync(path, { recursive: true })
  if (copy !== null) writeFileSync(join(path, 'task-shape.json'), copy)
  return { name, path, settings: { tracker: { protocol } } }
}

function report(projects: Parameters<typeof reportTaskShapeCopies>[0]) {
  const lines: string[] = []
  const codes: number[] = []
  reportTaskShapeCopies(projects, {
    log: (line) => lines.push(line),
    exitCode: (code) => codes.push(code),
  })
  return { lines, codes }
}

describe('task shape copy doctor', () => {
  const current = taskShapeContractText()

  test('a current copy is silent, whatever its layout', () => {
    const reordered = Object.fromEntries(Object.entries(JSON.parse(current)).reverse())
    const result = report([project('reformatted', JSON.stringify(reordered))])
    expect(result).toEqual({ lines: [], codes: [] })
  })

  test('a missing, edited or unreadable copy is reported with the export command', () => {
    const projects = [
      project('missing', null),
      project('edited', current.replace('"formatVersion": 2', '"formatVersion": 0')),
      project('broken', '{'),
    ]
    const { lines, codes } = report(projects)
    expect(lines.map((line) => line.match(/^task shape {5}(\w+) — (\w+):/)?.slice(1))).toEqual([
      ['MISSING', 'missing'],
      ['DIFFERS', 'edited'],
      ['UNREADABLE', 'broken'],
    ])
    for (const [index, line] of lines.entries())
      expect(line).toContain(`task shape export --out ${projects[index]!.path}/task-shape.json`)
    expect(codes).toEqual([1, 1, 1])
  })

  test('a project whose tasks are in the built-in tracker, or none, needs no copy', () => {
    const hub = { ...project('hub', null), settings: { tracker: { protocol: 'hub' as const } } }
    const none = { ...project('none', null), settings: {} }
    expect(report([hub, none]).lines).toEqual([])
  })
})
