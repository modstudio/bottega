import { z } from 'zod'
import { startBounded } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { NoteAnchorWire } from '../../../shared/note-anchor.ts'
import { type BottegaEntry, bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { strictlyAuthenticatedWorkerRun } from '../ask/worker-auth.ts'
import { db } from '../database/db.ts'
import { projectAt } from '../project/projects.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'

const noteRowsSchema = z.array(
  z.object({
    record_id: z.string().uuid(),
    label: z.string().min(1),
    text: z.string(),
    stale_at: z.string().nullable(),
    stale_reason: z.string().nullable(),
    promoted_task: z.string().nullable(),
    created_at: z.string(),
    last_seen_at: z.string(),
  }),
)

export type HubNote = z.infer<typeof noteRowsSchema>[number]
export type HubNoteOutput = (args: string[], cwd: string) => Promise<string>
export type HubNoteReadOptions = { cwd: string; output?: HubNoteOutput }

export type FiledNoteAnchor = NoteAnchorWire

async function spawnOutput(entry: BottegaEntry, args: string[], cwd: string): Promise<string> {
  const child = await startBounded([...bottegaEntryArgv(entry), ...args], {
    budget: 'self-cli',
    cwd,
    env: { ...process.env },
  })
  const { stdout, stderr, exitCode } = child
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || stdout.trim() || `${PLATFORM_SLUG} exited ${exitCode}`)
  }
  return stdout
}

export async function hubOutput(args: string[], cwd = process.cwd()): Promise<string> {
  return spawnOutput(PLATFORM_SLUG, args, cwd)
}

type FileNoteInput = { text: string; project?: string; same_as?: string; new?: boolean }

type FileNoteArgsOptions = {
  anchor?: FiledNoteAnchor
  space?: string
  /** An agent passed new or same_as itself, so the filing answers duplicate pairs. */
  answersPairs?: boolean
}

/** `--automated` unless a tool says its agent chose, so a new program caller answers nothing. */
export function fileNoteArgs(input: FileNoteInput, options: FileNoteArgsOptions = {}): string[] {
  const { anchor, answersPairs, space } = options
  return [
    'note',
    'new',
    ...(space === undefined ? [] : ['--space', space]),
    input.text,
    ...(input.project ? ['--project', input.project] : []),
    ...(input.same_as ? ['--same-as', String(input.same_as)] : input.new ? ['--new'] : []),
    ...(anchor ? ['--anchor-json', JSON.stringify(anchor)] : []),
    ...(answersPairs ? [] : ['--automated']),
    '--json',
  ]
}

export async function fileNote(
  input: FileNoteInput,
  options: { cwd?: string } & FileNoteArgsOptions = {},
) {
  if (input.same_as && input.new) throw new Error('same_as and new are mutually exclusive')
  let cwd = options.cwd ?? process.cwd()
  const runMarker = process.env.BOTTEGA_RUN_ID
  const runId = runMarker ? resolveRunIdentifier(db(), runMarker) : null
  const token = process.env.BOTTEGA_RUN_TOKEN ?? ''
  if (options.cwd === undefined && runId && strictlyAuthenticatedWorkerRun(runId, token)) {
    const worker = db()
      .query<{ launch_cwd: string | null }, [string]>(
        'SELECT launch_cwd FROM run WHERE record_id=?',
      )
      .get(runId)
    if (worker?.launch_cwd) cwd = worker.launch_cwd
  }
  if (!projectAt(cwd)) throw new Error(`cannot file note: no registered project contains ${cwd}`)
  const output = await hubOutput(fileNoteArgs(input, options), cwd)
  return parseFiledNoteOutput(output.trim())
}

export function parseFiledNoteOutput(output: string) {
  const parsed = z
    .object({
      record_id: z.string().uuid().nullable(),
      number: z.number().int().positive().nullable(),
      label: z.string().min(1).nullable(),
      sightings: z.number().int().positive().nullable(),
      candidates: z.array(
        z.object({
          record_id: z.string().uuid(),
          label: z.string().min(1),
          score: z.number(),
          text: z.string(),
        }),
      ),
    })
    .parse(JSON.parse(output) as unknown)
  const candidateNotes = parsed.candidates.map((candidate) => ({
    recordId: candidate.record_id,
    label: candidate.label,
  }))
  return {
    output: parsed.label
      ? `note ${parsed.label} filed; ${parsed.sightings} sighting${parsed.sightings === 1 ? '' : 's'}\nrecord ${parsed.record_id}`
      : `possible duplicate notes: ${parsed.candidates.map((candidate) => candidate.label).join(', ')}`,
    noteRecordId: parsed.record_id,
    noteLabel: parsed.label,
    candidateNotes,
  }
}

export async function listHubNotes(
  project: string,
  options: HubNoteReadOptions,
): Promise<HubNote[]> {
  const list = async (stale: boolean) => {
    const output = await (options.output ?? hubOutput)(
      ['note', 'list', '--project', project, ...(stale ? ['--stale'] : []), '--json'],
      options.cwd,
    )
    return noteRowsSchema.parse(JSON.parse(output) as unknown)
  }
  const [live, stale] = await Promise.all([list(false), list(true)])
  return [...live, ...stale]
}

export async function listHubNotesPromotedTo(
  project: string,
  key: string,
  options: HubNoteReadOptions,
): Promise<HubNote[]> {
  const output = await (options.output ?? hubOutput)(
    ['note', 'list', '--project', project, '--promoted-to', key, '--json'],
    options.cwd,
  )
  return noteRowsSchema.parse(JSON.parse(output) as unknown)
}

export async function findHubNote(
  project: string | undefined,
  reference: string,
  options: HubNoteReadOptions,
): Promise<HubNote | null> {
  const output = await (options.output ?? hubOutput)(
    [
      'note',
      'list',
      ...(project ? ['--project', project] : []),
      '--reference',
      reference,
      '--json',
    ],
    options.cwd,
  )
  const normalized = reference.toLowerCase()
  return (
    noteRowsSchema
      .parse(JSON.parse(output) as unknown)
      .find(
        (candidate) =>
          candidate.record_id.toLowerCase() === normalized ||
          candidate.label.toLowerCase() === normalized,
      ) ?? null
  )
}

export async function hubNoteLabel(recordId: string, options: HubNoteReadOptions): Promise<string> {
  const note = await findHubNote(undefined, recordId, options)
  if (!note || note.record_id !== recordId)
    throw new Error(`hub cannot resolve note ${recordId}; run \`${PLATFORM_SLUG} note list\``)
  return note.label
}
