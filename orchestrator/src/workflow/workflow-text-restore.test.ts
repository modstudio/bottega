import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyStepTextRestore, previewStepTextRestore } from './workflow-text-restore.ts'
import type { StepTextRecordPorts } from './workflow-text-restore-record.ts'

const TEXT = '01990000-0000-7000-8000-000000030711'
const BODY = 'the text\n'
const STEP_COPY = {
  id: '01990000-0000-7000-8000-000000030712',
  project: 'fixture',
  task_key: 'DEV-1',
  number: 2,
  role: null as string | null,
  title: `attached-text:${TEXT} write`,
  body: BODY,
}

let root: string
let runs = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'step-text-restore-ports-'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** One released text with its copy; each test changes what the ports answer. */
function scene() {
  const state = {
    document: { ...STEP_COPY },
    held: null as string | null,
    removed: [] as string[],
    written: [] as string[],
    gone: false,
    removalError: null as string | null,
    write: (body: string) => {
      state.held = body
    },
  }
  const record: StepTextRecordPorts = {
    link: async () => ({ documentReference: 'DEV-1/2', stageRecordId: 'stage', copiedAt: 'at' }),
    heldBody: async () => state.held,
    stage: async () => ({ project: 'fixture', stage: { stepSlugs: ['write'] } }),
    write: async ({ body }) => {
      state.written.push(body)
      state.write(body)
    },
    unreachable: () => false,
  }
  const documents = {
    async export(into: string) {
      mkdirSync(into)
      if (state.gone || state.removed.length) return
      writeFileSync(join(into, 'document.json'), JSON.stringify(state.document))
    },
    async remove({ id }: { id: string }) {
      if (state.removalError) throw new Error(state.removalError)
      state.removed.push(id)
    },
  }
  const directory = join(root, String(++runs))
  const ports = { record, documents }
  return {
    state,
    preview: () => previewStepTextRestore(ports, directory),
    apply: async () => {
      await Bun.sleep(2)
      return applyStepTextRestore(join(directory, 'list.json'), ports)
    },
  }
}

const mismatch = 'kept: 1\nkept DEV-1/2: the restored text does not read back equal to the document'

test('a text that reads back different keeps the document', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.write = () => {
    state.held = 'the text'
  }
  expect(await apply()).toBe(mismatch)
  expect(state.removed).toEqual([])
})

test('a text that is absent after the write keeps the document', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.write = () => {}
  expect(await apply()).toBe(mismatch)
  expect(state.removed).toEqual([])
})

test('a refused write keeps the document and prints the refusal', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.write = () => {
    throw new Error('stage is closed')
  }
  expect(await apply()).toBe(
    'kept: 1\nkept DEV-1/2: the record refused the restore: stage is closed',
  )
  expect(state.removed).toEqual([])
})

test('a document that stopped being a step copy is kept, not reported removed', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.document.role = 'research'
  expect(await apply()).toBe(
    'kept: 1\nkept DEV-1/2: the document is not a step copy: it has the role research',
  )
  state.document = { ...STEP_COPY, title: 'Findings' }
  expect(await apply()).toContain('kept DEV-1/2: the document is not a step copy: its title')
  expect(state.removed).toEqual([])
})

test('a prefixed title that does not parse is listed and kept', async () => {
  const { state, preview, apply } = scene()
  state.document.title = 'attached-text:not-an-id'
  expect(await preview()).toContain('keep: 1\nkeep DEV-1/2: the document is not a step copy')
  expect(await apply()).toContain('kept: 1\nkept DEV-1/2: the document is not a step copy')
  expect(state.removed).toEqual([])
})

test('a restored text whose document cannot be removed says so, and a rerun removes it', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.removalError = 'task doc rm failed'
  expect(await apply()).toBe(
    'restored, not removed: 1\nrestored, not removed DEV-1/2: task doc rm failed',
  )
  state.removalError = null
  expect(await apply()).toBe('removed: 1')
  expect(state.removed).toEqual([STEP_COPY.id])
})

const changed =
  'kept: 1\nkept DEV-1/2: the document changed since the preview; run the preview again'

test('a body changed since the preview keeps the document and writes nothing', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.document.body = 'another text\n'
  expect(await apply()).toBe(changed)
  expect(state.written).toEqual([])
  expect(state.removed).toEqual([])
})

test('a step slug changed since the preview keeps the document and writes nothing', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.document.title = `attached-text:${TEXT} score`
  expect(await apply()).toBe(changed)
  expect(state.written).toEqual([])
  expect(state.removed).toEqual([])
})

test('a kept entry stays kept with its reason when its document is gone', async () => {
  const { state, preview, apply } = scene()
  state.document.title = 'attached-text:not-an-id'
  await preview()
  state.gone = true
  expect(await apply()).toContain('kept: 1\nkept DEV-1/2: the document is not a step copy')
})

test('a gone document is already removed only when the record holds its text', async () => {
  const { state, preview, apply } = scene()
  await preview()
  state.gone = true
  expect(await apply()).toBe(
    'kept: 1\nkept DEV-1/2: the document is gone and the record does not hold its text',
  )
  state.held = BODY
  expect(await apply()).toBe('already removed: 1')
  expect(state.written).toEqual([])
})
