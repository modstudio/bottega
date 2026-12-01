// concern: note class hand-label validation
/** Validates blind note_class rows without reading stores, clocks, or the environment. */

export type NoteClassLabelRow = {
  label: string
  text: string
  class: string
}

type NoteClassLabelBadRow = {
  label: string
  reason: string
}

type NoteClassLabelOutcome = {
  subjectRef: string
  labelChoice: string
}

export type NoteClassLabelValidation =
  | { kind: 'valid'; outcomes: NoteClassLabelOutcome[]; skipped: number }
  | { kind: 'invalid'; badRows: NoteClassLabelBadRow[] }

export type NoteClassLabelParse =
  | { kind: 'parsed'; rows: NoteClassLabelRow[] }
  | { kind: 'invalid-shape'; problems: string[] }

export function parseNoteClassLabelRows(value: unknown): NoteClassLabelParse {
  if (!Array.isArray(value))
    return { kind: 'invalid-shape', problems: ['the top-level value is not an array'] }
  const problems: string[] = []
  const rows: NoteClassLabelRow[] = []
  for (const [index, valueRow] of value.entries()) {
    if (!valueRow || typeof valueRow !== 'object' || Array.isArray(valueRow)) {
      problems.push(`row ${index + 1} is not an object`)
      continue
    }
    const row = valueRow as Record<string, unknown>
    const badFields = ['label', 'text', 'class'].filter((field) => typeof row[field] !== 'string')
    if (badFields.length) {
      problems.push(`row ${index + 1} has non-string ${badFields.join(', ')}`)
      continue
    }
    rows.push({ label: row.label as string, text: row.text as string, class: row.class as string })
  }
  return problems.length ? { kind: 'invalid-shape', problems } : { kind: 'parsed', rows }
}

function repeatedLabelReason(
  firstRowsByLabel: Map<string, number>,
  label: string,
  rowNumber: number,
): string | null {
  const firstRow = firstRowsByLabel.get(label)
  if (firstRow !== undefined) return `label repeats row ${firstRow}`
  firstRowsByLabel.set(label, rowNumber)
  return null
}

export function validateNoteClassLabels(
  rows: readonly NoteClassLabelRow[],
  declaredCodes: ReadonlySet<string>,
  noteRecordIdsByLabel: ReadonlyMap<string, string>,
): NoteClassLabelValidation {
  const firstRowsByLabel = new Map<string, number>()
  const badRows: NoteClassLabelBadRow[] = []
  const outcomes: NoteClassLabelOutcome[] = []
  let skipped = 0

  for (const [index, row] of rows.entries()) {
    const reasons: string[] = []
    const repeatReason = repeatedLabelReason(firstRowsByLabel, row.label, index + 1)
    if (row.class === '' && !repeatReason) {
      skipped++
      continue
    }
    if (repeatReason) reasons.push(repeatReason)
    if (row.class === '') {
      badRows.push({ label: row.label, reason: reasons.join('; ') })
      continue
    }
    const subjectRef = noteRecordIdsByLabel.get(row.label)
    if (!subjectRef) reasons.push('label names no note')
    if (!declaredCodes.has(row.class)) reasons.push(`class '${row.class}' is not declared`)
    if (reasons.length) {
      badRows.push({ label: row.label, reason: reasons.join('; ') })
      continue
    }
    outcomes.push({ subjectRef: subjectRef!, labelChoice: row.class })
  }

  return badRows.length ? { kind: 'invalid', badRows } : { kind: 'valid', outcomes, skipped }
}
