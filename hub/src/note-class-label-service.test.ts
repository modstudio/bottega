import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../shared/record-id.ts'
import { db, writeTransaction } from './db.ts'
import { readNewestNoteClassHandLabels, recordNoteClassLabels } from './note-class-label-service.ts'

function labelFile(rows: unknown): { directory: string; file: string } {
  const directory = mkdtempSync(join(tmpdir(), 'note-class-label-'))
  const file = join(directory, 'blind.json')
  writeFileSync(file, JSON.stringify(rows))
  return { directory, file }
}

function note(label: string, recordId: string) {
  const separator = label.lastIndexOf('#')
  return {
    record_id: recordId,
    label,
    number: Number(label.slice(separator + 1)),
    project: label.slice(0, separator),
    text: `text for ${label}`,
    sightings: 1,
    created_at: '2026-01-01',
    last_seen_at: '2026-01-01',
    stale_at: null,
    stale_reason: null,
    promoted_task: null,
  }
}

function dependencies(notes: ReturnType<typeof note>[], times: string[], recordIds: string[]) {
  return {
    listNotes: async () => ({ notes, total: notes.length }),
    now: () => times.shift()!,
    recordId: () => recordIds.shift()!,
    write: <T>(action: (database: Database) => T) => writeTransaction(action),
  }
}

test('an invalid file lists every bad row and writes nothing', async () => {
  const firstId = newRecordId()
  const secondId = newRecordId()
  const labels = [note(`labels-${firstId}#1`, firstId), note(`labels-${firstId}#2`, secondId)]
  const { directory, file } = labelFile([
    { label: labels[0]!.label, text: labels[0]!.text, class: 'C404' },
    { label: `labels-${firstId}#404`, text: 'missing', class: 'C1' },
    { label: labels[1]!.label, text: labels[1]!.text, class: 'C1' },
    { label: labels[1]!.label, text: labels[1]!.text, class: '' },
  ])
  try {
    await expect(
      recordNoteClassLabels(
        3,
        file,
        dependencies(labels, ['2026-01-01T00:00:00Z'], [newRecordId()]),
      ),
    ).rejects.toThrow(
      new RegExp(
        `${labels[0]!.label}: class 'C404' is not declared[\\s\\S]*labels-${firstId}#404: label names no note[\\s\\S]*${labels[1]!.label}: label repeats row 3`,
      ),
    )
    expect(
      db()
        .query<{ count: number }, [string, string]>(
          `SELECT count(*) AS count FROM typed_question_outcome
           WHERE question_id='note_class' AND subject_ref IN (?,?)`,
        )
        .get(firstId, secondId),
    ).toEqual({ count: 0 })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('valid files write filled rows, count skips, and newest relabels govern', async () => {
  const firstId = newRecordId()
  const secondId = newRecordId()
  const labels = [note(`labels-${firstId}#1`, firstId), note(`labels-${firstId}#2`, secondId)]
  const first = labelFile([
    { label: labels[0]!.label, text: labels[0]!.text, class: 'C1' },
    { label: labels[1]!.label, text: labels[1]!.text, class: '' },
  ])
  const second = labelFile([{ label: labels[0]!.label, text: labels[0]!.text, class: 'C10' }])
  try {
    const deps = dependencies(
      labels,
      ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'],
      [newRecordId(), newRecordId()],
    )
    expect(await recordNoteClassLabels(3, first.file, deps)).toEqual({ written: 1, skipped: 1 })
    expect(await recordNoteClassLabels(3, second.file, deps)).toEqual({ written: 1, skipped: 0 })
    expect(
      db()
        .query<
          {
            question_id: string
            question_version: number
            subject_ref: string
            label_choice: string
            label: number
            source: string
          },
          [string]
        >(
          `SELECT question_id,question_version,subject_ref,label_choice,label,source
           FROM typed_question_outcome WHERE subject_ref=? ORDER BY created_at`,
        )
        .all(firstId),
    ).toEqual([
      {
        question_id: 'note_class',
        question_version: 3,
        subject_ref: firstId,
        label_choice: 'C1',
        label: 1,
        source: 'hand-label',
      },
      {
        question_id: 'note_class',
        question_version: 3,
        subject_ref: firstId,
        label_choice: 'C10',
        label: 1,
        source: 'hand-label',
      },
    ])
    expect(readNewestNoteClassHandLabels(3, db())).toContainEqual({
      subjectRef: firstId,
      labelChoice: 'C10',
    })
  } finally {
    rmSync(first.directory, { recursive: true, force: true })
    rmSync(second.directory, { recursive: true, force: true })
  }
})

test('newest hand-label reads break timestamp ties by record id', () => {
  const subjectRef = newRecordId()
  const suffix = newRecordId()
  writeTransaction((database) => {
    const insert = database.query(
      `INSERT INTO typed_question_outcome
       (record_id,question_id,question_version,subject_ref,label_choice,label,source,created_at)
       VALUES (?,'note_class',3,?,?,1,'hand-label','2026-01-03T00:00:00Z')`,
    )
    insert.run(`tie-a-${suffix}`, subjectRef, 'C1')
    insert.run(`tie-z-${suffix}`, subjectRef, 'C13')
  })
  expect(readNewestNoteClassHandLabels(3, db())).toContainEqual({
    subjectRef,
    labelChoice: 'C13',
  })
})
