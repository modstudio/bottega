import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { repeatable } from '../../shared/cli-repeat-guard.ts'
import { requestedSpace } from '../../shared/command-space.ts'
import { notePoint } from '../../shared/note-point.ts'
import { TYPESAFE_CREDENTIAL_SET_COMMAND } from '../../shared/typed-question/client.ts'
import { NOTE_SHAPE } from '../../shared/write-shape.ts'
import { projectOf } from './attribute.ts'
import { requireDatabase } from './db.ts'
import {
  acknowledgeNote,
  createHostedNoteReferenceResolver,
  createNote,
  curateNotes,
  curatorEnabled,
  dropNote,
  mergeNote,
  noteSessionId,
  parseExplicitNoteAnchor,
  relinkNote,
  setCuratorEnabled,
  staleNotes,
} from './note.ts'
import { readNoteClasses } from './note-classes.ts'
import {
  type NoteClassAnswersOptions,
  noteClassAnswersCommand,
  noteClassifyCommand,
  noteClassLabelCommand,
} from './note-classification-cli.ts'
import {
  commandNoteReference,
  type NoteCommandSpace,
  noteCommandSpace,
  refuseOutsideNoteSpace,
} from './note-command-space.ts'
import { recordNoteDuplicateDistinct } from './note-duplicate-question.ts'
import { evaluateNotes } from './note-evaluate.ts'
import { promoteNoteCommand } from './note-promote-cli.ts'
import { pushNotes } from './note-push.ts'
import { listProjectSlimNotes } from './note-read.ts'
import { projects } from './projects.ts'
import { showTask } from './task.ts'
import { taskCreationDestination } from './tracker-new.ts'
import { hubTypedQuestionBacktestCommand, hubTypedQuestionCommand } from './typed-question-cli.ts'

type NoteOptions = {
  actionable?: boolean
  anchorJson?: string
  area?: string
  automated?: boolean
  disable?: boolean
  dryRun?: boolean
  enable?: boolean
  json?: boolean
  kept?: boolean
  limit?: string
  new?: boolean
  project?: string
  promotedTo?: string
  reference?: string
  reason?: string
  sameAs?: string
  scheduled?: boolean
  session?: string[]
  stale?: boolean
  task?: string
  title?: string
  days?: string
  skipCurate?: boolean
  revision?: string
}

const NOTE_LIST_DEFAULT_LIMIT = 50

const repeat = (value: string, previous: string[] = []) => [...previous, value]
const repeatCommaSeparated = (value: string, previous: string[] = []) => [
  ...previous,
  ...value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean),
]
const open = () => requireDatabase()
const resolveReference = createHostedNoteReferenceResolver()
const reference = (value: string, project?: string) =>
  resolveReference(value, project ?? projectOf(process.cwd()))

async function commandReference(value: string, project?: string, space?: NoteCommandSpace) {
  return space
    ? (await commandNoteReference(space, value, project ?? projectOf(process.cwd()))).record_id
    : reference(value, project)
}

async function noteCreationOptions(project?: string) {
  if (requestedSpace() !== undefined && project) refuseOutsideNoteSpace(project)
  const space = await noteCommandSpace()
  return (
    space && {
      hosted: space.hosted,
      checkProject(project: string) {
        refuseOutsideNoteSpace(project)
        space.checkProject(project)
      },
      space,
    }
  )
}

function explicitNoteAnchor(value: string | undefined): Parameters<typeof createNote>[0]['anchor'] {
  return value ? parseExplicitNoteAnchor(JSON.parse(value)) : undefined
}

async function listNoteCommand(text: string | undefined, options: NoteOptions): Promise<void> {
  const sessions = [...(options.session ?? [])]
  if (options.kept && !sessions.length && noteSessionId()) sessions.push(noteSessionId()!)
  const session = sessions.length ? sessions : undefined
  if (requestedSpace() !== undefined && options.project) refuseOutsideNoteSpace(options.project)
  const space = await noteCommandSpace()
  if (options.project) space?.checkProject(options.project)
  const result = await noteListRows(text, options, session, space?.hosted)
  if (options.json) console.log(JSON.stringify(result.notes))
  else if (!result.notes.length) console.log('no notes')
  else {
    for (const row of result.notes) console.log(noteListLine(row))
    if (result.total > result.notes.length)
      console.log(
        `showing ${result.notes.length} of ${result.total} notes; pass --limit <n> to see more`,
      )
  }
}

export async function noteListRows(
  text: string | undefined,
  options: NoteOptions,
  session: string[] | undefined,
  hosted?: Parameters<typeof listProjectSlimNotes>[0]['hosted'],
) {
  const explicitLimit = options.limit === undefined ? undefined : Number(options.limit)
  const filtered = Boolean(options.promotedTo || options.reference)
  return listProjectSlimNotes({
    project: options.project,
    stale: options.stale ? true : undefined,
    session,
    kept: Boolean(options.kept),
    actionable: Boolean(options.actionable),
    promotedTo: options.promotedTo,
    reference: options.reference,
    text,
    limit: explicitLimit ?? (options.json || filtered ? undefined : NOTE_LIST_DEFAULT_LIMIT),
    hosted,
  })
}

async function keepNoteCommand(ids: string[], project?: string): Promise<void> {
  const session = noteSessionId()
  if (!session) throw new Error(`${PLATFORM_SLUG} note keep requires a session environment`)
  const space = await noteCommandSpace()
  const targets = space
    ? await Promise.all(ids.map((id) => commandReference(id, project, space)))
    : ids
  for (const id of targets) {
    const result = await acknowledgeNote(space ? id : await reference(id, project), session, {
      hosted: space?.hosted,
    })
    console.log(noteKeepLine(result.note, result.alreadyAcknowledged))
  }
}

async function staleNoteCommand(): Promise<void> {
  const space = await noteCommandSpace()
  const result = await staleNotes(
    space ? { hosted: space.hosted, selectedProjects: space.projects() } : undefined,
  )
  for (const row of result.reasons) console.log(noteStaleLine(row))
  console.log(
    `${result.marked} marked stale; ${result.annotated} annotated; ${result.restored} restored; ${result.deleted} deleted`,
  )
}

async function curateNoteCommand(scheduled: boolean): Promise<void> {
  const results = await curateNotes(scheduled)
  if (scheduled && !curatorEnabled()) {
    console.log('note curator is disabled')
    return
  }
  for (const result of results) console.log(`${result.project}: ${result.result}`)
}

function curatorNoteCommand(options: NoteOptions): void {
  if (Boolean(options.enable) === Boolean(options.disable)) {
    console.log(`note curator is ${curatorEnabled() ? 'enabled' : 'disabled'}`)
    return
  }
  console.log(`note curator ${setCuratorEnabled(Boolean(options.enable)) ? 'enabled' : 'disabled'}`)
}

async function evaluateNoteCommand(options: NoteOptions): Promise<void> {
  open()
  const selection = await noteCommandSpace()
  selection?.checkProject(options.project!)
  await evaluateNotes(options.project!, {
    hosted: selection?.hosted,
    skipCurate: Boolean(options.skipCurate),
    emit: (summary) => console.log(summary),
  })
}

async function classesNoteCommand(options: NoteOptions): Promise<void> {
  const selection = await noteCommandSpace()
  selection?.checkProject(options.project!)
  console.log(
    await readNoteClasses({
      project: options.project!,
      revision: options.revision,
      space: selection?.spaceId,
    }),
  )
}

async function newNoteCommand(text: string, options: NoteOptions): Promise<void> {
  const same = options.sameAs
  const selection = await noteCreationOptions(options.project)
  if (options.project) selection?.checkProject(options.project)
  let result = await createNote(
    {
      text,
      area: options.area,
      sameAs: same ? await commandReference(same, options.project, selection?.space) : undefined,
      forceNew: Boolean(options.new),
      answersPairs: !options.automated,
      anchor: explicitNoteAnchor(options.anchorJson),
      project: options.project,
    },
    selection,
  )
  if (!result.note) result = await resolveDuplicateNote(text, options, result, selection)
  if (!result.note) return
  if (result.outside) return writeOutsideNoteResult(result.note, result.candidates, options.json)
  if (options.json) console.log(JSON.stringify(noteFiledJson(result.note, result.candidates)))
  else {
    for (const candidate of result.candidates) {
      console.log(`near ${noteCandidateLine(candidate)}`)
      console.log(noteAnswerLine(candidate.label, result.note.label))
    }
    for (const line of noteFiledOutput(result.note)) console.log(line)
  }
}

function writeOutsideNoteResult(
  note: {
    record_id: string
    number: number
    label: string
    sightings: number
    project: string
  },
  candidates: Parameters<typeof noteFiledJson>[1],
  json: boolean | undefined,
): void {
  if (json) console.log(JSON.stringify(noteFiledJson(note, candidates)))
  else {
    for (const line of noteFiledOutput(note)) console.log(line)
    console.log(`filed ${note.project}#${note.number} as an outside note`)
  }
}

async function resolveDuplicateNote(
  text: string,
  options: NoteOptions,
  result: Awaited<ReturnType<typeof createNote>>,
  selection?: Awaited<ReturnType<typeof noteCreationOptions>>,
): Promise<Awaited<ReturnType<typeof createNote>>> {
  if (options.json) {
    console.log(JSON.stringify(noteFiledJson(null, result.candidates)))
    return result
  }
  const lines = result.candidates.map(noteCandidateLine)
  if (!process.stdin.isTTY)
    throw new Error(
      `possible duplicate notes:\n${lines.join('\n')}\nPass --same-as <LABEL|UUID|NUMBER> or --new.`,
    )
  console.log(`possible duplicate notes:\n${lines.join('\n')}`)
  const answer = prompt(NOTE_DUPLICATE_PROMPT)?.trim() ?? ''
  const filed =
    answer && answer !== 'new'
      ? await createNote(
          {
            text,
            area: options.area,
            sameAs: await commandReference(answer, options.project, selection?.space),
            answersPairs: !options.automated,
            project: options.project,
          },
          selection,
        )
      : answer === 'new'
        ? await createNote(
            {
              text,
              area: options.area,
              forceNew: true,
              answersPairs: !options.automated,
              project: options.project,
            },
            selection,
          )
        : result
  if (!filed.note) throw new Error('note not filed')
  return filed
}

function registerNoteRelinkCommand(note: Command): void {
  note
    .command('relink <reference>')
    .description("move this note's attachment to another task")
    .requiredOption('--task <key>', 'attach the note to this task')
    .requiredOption('--reason <text>', 'record why the attachment moved')
    .option('--project <name>', 'resolve the note in this project')
    .action(async (noteReference, options: NoteOptions) => {
      open()
      const space = await noteCommandSpace()
      const row = await relinkNote(
        await commandReference(noteReference, options.project, space),
        options.task!,
        options.reason!,
        { hosted: space?.hosted },
      )
      console.log(row.promoted_task)
    })
}

function registerNoteReferenceCommands(note: Command): void {
  registerNoteRelinkCommand(note)
  note
    .command('distinct <a> <b>')
    .description('record that two notes are related but distinct')
    .option('--project <name>', 'resolve both notes in this project')
    .action(async (a, b, options: NoteOptions) => {
      open()
      const space = await noteCommandSpace()
      const live =
        space &&
        (await Promise.all(
          [a, b].map((value) =>
            commandNoteReference(space, value, options.project ?? projectOf(process.cwd())),
          ),
        ))
      const recorded = await recordNoteDuplicateDistinct(
        live?.[0]?.record_id ?? (await reference(a, options.project)),
        live?.[1]?.record_id ?? (await reference(b, options.project)),
        undefined,
        live,
      )
      if (recorded) console.log('notes recorded as distinct')
      else {
        console.error(
          `no note-duplicate answer is available, so the distinct ruling was not recorded; run ${TYPESAFE_CREDENTIAL_SET_COMMAND} and retry`,
        )
        process.exitCode = 1
      }
    })
  note
    .command('same <target> <source>')
    .description('merge another sighting into an existing note')
    .option('--project <name>', 'resolve both notes in this project')
    .action(async (target, source, options: NoteOptions) => {
      open()
      const space = await noteCommandSpace()
      const row = await mergeNote(
        await commandReference(target, options.project, space),
        await commandReference(source, options.project, space),
        { hosted: space?.hosted },
      )
      console.log(noteSameLine(row))
      if (!row.answerRecorded) {
        console.error(
          `the notes are merged; no note-duplicate answer is available, so this pair's ruling was not recorded. To record later rulings, run ${TYPESAFE_CREDENTIAL_SET_COMMAND}`,
        )
      }
    })
  note
    .command('keep <references...>')
    .description('acknowledge notes for the current session')
    .option('--project <name>', 'resolve the notes in this project')
    .action(async (references, options: NoteOptions) => {
      open()
      await keepNoteCommand(references, options.project)
    })
  registerNoteDispositionCommands(note)
}

function registerNoteDispositionCommands(note: Command): void {
  note
    .command('promote <reference>')
    .description('promote a note to current task work')
    .option('--title <text>', 'title the created task')
    .option('--task <key>', 'link the note to this existing task')
    .option('--project <name>', 'resolve the note in this project')
    .action(async (noteReference, options: NoteOptions) => {
      open()
      const space = await noteCommandSpace()
      const row = await promoteNoteCommand(
        await commandReference(noteReference, options.project, space),
        {
          task: options.task,
          taskFlagPresent: options.task !== undefined,
          title: options.title,
          titleFlagPresent: options.title !== undefined,
        },
        space?.hosted,
      )
      const project = projects().find((candidate) => candidate.name === row.project)
      const linkedDone =
        options.task !== undefined &&
        project !== undefined &&
        taskCreationDestination(project) !== 'tracker' &&
        (await showTask(row.promoted_task!, { project: row.project })).task.status_category ===
          'done'
      console.log(linkedDone ? `${row.promoted_task} (done)` : `${row.promoted_task}`)
    })
  note
    .command('drop <reference>')
    .description('drop a note with a recorded reason')
    .option('--reason <reason>', 'record why the note is dropped')
    .option('--project <name>', 'resolve the note in this project')
    .action(async (noteReference, options: NoteOptions) => {
      open()
      if (!options.reason)
        throw new Error(`${PLATFORM_SLUG} note drop <LABEL|UUID|NUMBER> --reason "..."`)
      const space = await noteCommandSpace()
      console.log(
        noteDropLine(
          await dropNote(
            await commandReference(noteReference, options.project, space),
            options.reason,
            { hosted: space?.hosted },
          ),
        ),
      )
    })
}

function registerNoteClassificationCommands(note: Command): void {
  note
    .command('classify')
    .description('ask a declared note_class version over actionable project notes')
    .requiredOption('--version <n>', 'select a declared note_class version')
    .option('--project <name>', 'classify actionable notes for this project')
    .action((options: { version: string; project?: string }) => {
      open()
      return noteClassifyCommand(options)
    })
  note
    .command('class-answers')
    .description('read current answers for a declared note_class version')
    .requiredOption('--version <n>', 'select a declared note_class version')
    .option('--project <name>', 'read answers for this project')
    .option('--json', 'write the answers as JSON')
    .option('--sample', 'write a blind labeling sample and its key')
    .option('--seed <value>', 'seed the deterministic sample draw')
    .option('--out <directory>', 'write blind.json and key.json in this directory')
    .option('--per-class <n>', 'draw up to this many answers per class', '15')
    .option('--none <n>', 'draw up to this many none answers', '60')
    .addOption(
      repeatable(
        new Option('--include <labels>', 'include these comma-separated note labels')
          .argParser(repeatCommaSeparated)
          .default([]),
      ),
    )
    .action((options: NoteClassAnswersOptions) => {
      open()
      return noteClassAnswersCommand(options)
    })
  note
    .command('class-label')
    .description('record hand labels for a declared note_class version')
    .requiredOption('--version <n>', 'select a declared note_class version')
    .requiredOption('--file <path>', 'read filled blind.json rows from this file')
    .action((options: { version: string; file: string }) => {
      open()
      return noteClassLabelCommand(options)
    })
}

function registerNoteMaintenanceCommands(note: Command): void {
  registerNoteClassificationCommands(note)
  note
    .command('evaluate')
    .description('evaluate duplicate pairs across a project note backlog')
    .requiredOption('--project <name>', 'evaluate actionable notes for this project')
    .option('--skip-curate', 'run only the pair and cluster stages')
    .action(evaluateNoteCommand)
  note
    .command('classes')
    .description('rank classes from a project note evaluation')
    .requiredOption('--project <name>', 'read the note evaluation for this project')
    .option('--revision <id>', 'read one named document revision')
    .action(classesNoteCommand)
  note
    .command('typed-question')
    .description('report typed-question outcomes and operating cost')
    .option('--days <value>', 'limit answers to this many days')
    .option('--json', 'write the report as JSON')
    .action((options: NoteOptions) => {
      open()
      hubTypedQuestionCommand(
        { days: options.days, json: Boolean(options.json) },
        { log: (value) => console.log(value) },
      )
    })
    .command('backtest')
    .description('replay a note typed-question version over hand-labeled subjects')
    .requiredOption('--version <n>', 'select a declared question version')
    .option('--question <id>', 'select note_duplicate or note_class', 'note_duplicate')
    .option('--against <n>', 'compare note_class against this declared version')
    .option('--seed <value>', 'seed the note_class fit and held-out split')
    .option('--project <name>', 'backtest labels for this project')
    .addOption(
      repeatable(
        new Option('--include <labels>', 'include these labels in the unbiased-share estimate')
          .argParser(repeatCommaSeparated)
          .default([]),
      ),
    )
    .option('--json', 'write the report as JSON')
    .action(
      (options: {
        version: string
        question: string
        against?: string
        seed?: string
        project?: string
        include: string[]
        json?: boolean
      }) => {
        open()
        return hubTypedQuestionBacktestCommand(
          { ...options, json: Boolean(options.json) },
          { log: (value) => console.log(value) },
        )
      },
    )
  note
    .command('stale')
    .description('mark vanished anchors and reap eligible notes')
    .action(async () => {
      open()
      await staleNoteCommand()
    })
  note
    .command('curate')
    .description('ask the curator to propose dispositions for open notes')
    .option('--scheduled', 'honor the curator enablement setting')
    .action(async (options: NoteOptions) => {
      open()
      await curateNoteCommand(Boolean(options.scheduled))
    })
  note
    .command('curator')
    .description('show or change scheduled note curation')
    .option('--enable', 'enable scheduled note curation')
    .option('--disable', 'disable scheduled note curation')
    .action((options: NoteOptions) => {
      open()
      curatorNoteCommand(options)
    })
  note
    .command('push')
    .description('migrate and verify the local note cache across every space')
    .option('--dry-run', 'report local counts without writing hosted notes')
    .action(async (options: NoteOptions) => {
      open()
      const result = await pushNotes({ dryRun: Boolean(options.dryRun) })
      console.log(JSON.stringify(result, null, 2))
      if (result.match === false) process.exitCode = 1
    })
}

export function registerNoteCommands(program: Command): void {
  const note = program.command('note [text...]').action((text: string[]) => {
    throw forgottenNewHint(text.join(' '))
  })
  note
    .command('new <text>')
    .description(
      `file a new observation or another sighting; the text is ${NOTE_SHAPE}. Over-shape, secret-shaped or misspelled text is refused, and the refusal names the fix, as in ${PLATFORM_SLUG} note new $'The gate times out\\n\\nSeen in run 12.'`,
    )
    .option('--project <name>', 'file the note for this project')
    .option('--same-as <reference>', 'record a sighting of this existing note')
    .option('--new', 'file a distinct note despite possible duplicates')
    .option('--automated', 'a program is filing: record no answer about duplicate pairs')
    .option('--area <area>', 'classify the note under this area')
    .option('--anchor-json <json>', 'use this explicit provenance anchor')
    .option('--json', 'write the filed note and candidates as JSON')
    .action(async (text, options: NoteOptions) => {
      open()
      await newNoteCommand(text, options)
    })
  note
    .command('list')
    .argument('[text]', 'list only notes whose text contains this text')
    .description('list notes from the local record')
    .option('--project <X>', 'limit notes to this project')
    .option('--stale', 'list only stale notes')
    .option('--promoted-to <key>', 'list notes promoted to this task key')
    .option('--reference <label|id>', 'find a note by label or record id')
    .addOption(
      repeatable(
        new Option('--session <ID>', 'limit notes to this session').argParser(repeat).default([]),
      ),
    )
    .option('--actionable', 'list notes ready for disposition')
    .option('--kept', 'list notes acknowledged by the selected sessions')
    .option('--limit <n>', 'limit the number of notes shown')
    .option('--json', 'write the note rows as JSON')
    .option('--new', 'treat list as note text and show the filing remedy')
    .action(async (text: string | undefined, options: NoteOptions) => {
      if (options.new) throw listAsTextHint()
      open()
      await listNoteCommand(text, options)
    })
  registerNoteReferenceCommands(note)
  registerNoteMaintenanceCommands(note)
}

const forgottenNewHint = (text: string) =>
  new Error(
    `${PLATFORM_SLUG} note new <text> [--same-as LABEL|UUID|NUMBER|--new]; to file the text "${text}", put new before it`,
  )

const listAsTextHint = () =>
  new Error(
    `to file the text "list", use: ${PLATFORM_SLUG} note new "list" [--new|--same-as LABEL|UUID|NUMBER]`,
  )

export function noteFiledOutput(note: {
  label: string
  sightings: number
  record_id: string | null
}): string[] {
  return [
    `note ${note.label} filed; ${note.sightings} sighting${note.sightings === 1 ? '' : 's'}`,
    ...(note.record_id ? [`record ${note.record_id}`] : []),
  ]
}

export const NOTE_DUPLICATE_PROMPT = "Enter a note label for the same finding, or 'new':"
export const noteListLine = (note: {
  label: string
  sightings: number
  text: string
  stale_at?: string | null
  stale_reason?: string | null
}) =>
  `${note.label.padEnd(20)} x${note.sightings}  ${notePoint(note.text)}${
    !note.stale_at && note.stale_reason ? `  anchor gone: ${note.stale_reason}` : ''
  }`
export const noteKeepLine = (note: { label: string }, already: boolean) =>
  `note ${note.label} ${already ? 'already kept' : 'kept'} for this session`
export const noteSameLine = (note: { label: string; sightings: number }) =>
  `note ${note.label} now has ${note.sightings} sightings`
export const noteDropLine = (note: { label: string; stale_reason: string | null }) =>
  `note ${note.label} dropped: ${note.stale_reason}`
export const noteStaleLine = (note: { label: string; reason: string }) =>
  `note ${note.label}: ${note.reason}`
export const noteCandidateLine = (note: {
  label: string
  score: number
  text: string
  probability?: number
}) =>
  note.probability === undefined
    ? `${note.label} score ${note.score.toFixed(3)}  ${notePoint(note.text)}`
    : `${note.label} probability ${note.probability.toFixed(2)}  ${notePoint(note.text)}`

/** How to answer a shown pair; both commands need both notes, so only after filing. */
const noteAnswerLine = (existing: string, filed: string) =>
  `  same: ${PLATFORM_SLUG} note same ${existing} ${filed}; distinct: ${PLATFORM_SLUG} note distinct ${existing} ${filed}`

export function noteFiledJson(
  note: {
    record_id: string
    number: number
    label: string
    sightings: number
  } | null,
  candidates: {
    record_id: string
    number: number
    label: string
    text: string
    score: number
    probability?: number
  }[],
) {
  return {
    record_id: note?.record_id ?? null,
    number: note?.number ?? null,
    label: note?.label ?? null,
    sightings: note?.sightings ?? null,
    candidates,
  }
}
