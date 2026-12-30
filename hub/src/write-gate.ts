// concern: hub write gate
/** The refusals a note, task comment or filed issue report earns where it is written: shape, secret-shaped text and prose. Each refusal is counted. Must not know a store or a surface. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { proseGate } from '../../shared/prose/prose-gate.ts'
import { refusal, renderRefusal } from '../../shared/refusal.ts'
import { secretShapedRefusal } from '../../shared/secret-shaped.ts'
import { withTaskWritingGuide } from '../../shared/task-writing-guide.ts'
import { refusalCodeLine } from '../../shared/write-refusal-key.ts'
import {
  NOTE_SHAPE,
  noteShapeRule,
  TASK_COMMENT_MAX,
  taskCommentRule,
} from '../../shared/write-shape.ts'
import { refusalPass } from './refusal-pass-port.ts'
import { writeGatePort } from './write-gate-port.ts'

function refuse(code: string, message: string): never {
  writeGatePort().recordRefusal(code)
  const line = refusalCodeLine(code)
  throw new Error(message.includes(line) ? message : `${message}\n${line}`)
}

function assertNoSecret(surface: string, leading: string, text: string): void {
  const message = secretShapedRefusal(leading, text)
  if (message) refuse(`${surface}.secret-text`, message)
}

/** A gate that itself fails never blocks the write. */
async function assertProse(
  surface: string,
  field: string,
  text: string,
  prior: string | null,
): Promise<void> {
  let result: Awaited<ReturnType<typeof proseGate>>
  try {
    const { enabled, displayName } = writeGatePort().prose()
    result = await proseGate([{ field, text, prior }], { enabled, displayName })
  } catch (error) {
    console.error(
      `Spelling and grammar check did not run: ${error instanceof Error ? error.message : String(error)}`,
    )
    return
  }
  if (result.refusal) refuse(`${surface}.prose`, result.refusal)
  for (const notice of result.notices) console.error(notice)
}

/** Returns the shape codes an override passed. */
export async function assertNoteText(text: string): Promise<string[]> {
  assertNoSecret('note', 'the note', text)
  const rule = noteShapeRule(text)
  const passed =
    rule && refusalPass().pass('note.text-shape', { kind: 'note', id: text.slice(0, 80) })
      ? ['note.text-shape']
      : []
  if (rule && !passed.length)
    refuse(
      'note.text-shape',
      renderRefusal(
        refusal('note.text-shape', `refusing the note write: ${rule}`, [
          {
            kind: 'edit',
            text: `${PLATFORM_SLUG} note new "<text>", where the text is ${NOTE_SHAPE}`,
          },
          refusalPass().remedy('note.text-shape'),
        ]),
      ),
    )
  await assertProse('note', 'note', text, null)
  return passed
}

/** `prior` is the text an edit replaces, so that only what the edit introduces is judged for prose. */
export async function assertCommentText(
  key: string,
  body: string,
  prior: string | null = null,
): Promise<void> {
  assertNoSecret('task.comment', 'the comment', body)
  const rule = taskCommentRule(body)
  if (rule && !refusalPass().pass('task.comment-shape', { kind: 'task', id: key }))
    refuse(
      'task.comment-shape',
      withTaskWritingGuide([
        renderRefusal(
          refusal('task.comment-shape', `refusing the comment write: ${rule}`, [
            {
              kind: 'edit',
              text: `${PLATFORM_SLUG} task comment ${key} "<one event with pointers, at most ${TASK_COMMENT_MAX} characters>"`,
            },
            refusalPass().remedy('task.comment-shape'),
          ]),
        ),
      ])[0]!,
    )
  await assertProse('task.comment', 'comment', body, prior)
}

export async function assertFiledReportText(
  body: string,
  prior: string | null = null,
): Promise<void> {
  assertNoSecret('task.report', 'the filed issue report', body)
  await assertProse('task.report', 'report', body, prior)
}
