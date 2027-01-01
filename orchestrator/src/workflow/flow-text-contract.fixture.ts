import type { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import * as databaseModule from '../database/db.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { identity } from '../record/record-api-identity.fixture.ts'
import { resolveCarriedAttachments } from '../run/run-carried-attachments.ts'
import { open, seedDefinitions, setupHosted } from './flow-command-contract.fixture.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { showWorkflowText, workflowTextAttachmentToken } from './workflow-text.ts'
import { showWorkflowTextCommand } from './workflow-text-commands.ts'

const session = 'flow-text-owner'
const destination = { destinationSpaceId: '' }
const legacy = { cursor: 3151, stepSlug: 'legacy-step', body: 'Text saved on an old cursor.' }
type Pin = Parameters<typeof seedDefinitions>[1]
type LegacyText = typeof legacy & { id: string }
export type HostedFlowTextFixture = {
  spaceId: string
  readTaskFlowText: NonNullable<RecordTaskFlowClient['readTaskFlowText']>
  seedLegacyText: (pin: Pin, text: LegacyText) => void
}

function seedLegacyText(d: Database, pin: Pin, text: LegacyText) {
  const cursorId = newRecordId()
  const at = new Date().toISOString()
  d.run(
    `INSERT INTO workflow_cursor
       (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,
        instance_id,workflow_version_record_id,catalogue_version_record_id,args,ordinal,
        step_slug,state,closed,total_steps,created_at,updated_at,enforcement,revision)
     VALUES (?,?,'fixture',?,'flow-commands','default','','',?,?,'{}',0,?,'done','[]',1,?,?,'floors',1)`,
    [
      cursorId,
      text.cursor,
      fixtureProjectRecordId(d),
      pin.workflowVersionId,
      pin.catalogueVersionId,
      text.stepSlug,
      at,
      at,
    ],
  )
  d.run(
    `INSERT INTO workflow_step_text (record_id,cursor_record_id,step_ordinal,step_slug,body,created_at)
     VALUES (?,?,1,?,?,?)`,
    [text.id, cursorId, text.stepSlug, text.body, at],
  )
}

type FlowTextContract = {
  client: () => RecordLifecycleClient
  projectId: () => string
  seed: () => Pin
  local?: () => Database
  hosted?: HostedFlowTextFixture
}

async function withFlowText(
  input: FlowTextContract,
  key: string,
  use: (
    fixture: Awaited<ReturnType<typeof saveFlowText>> & { d: Database; pin: Pin },
  ) => Promise<void>,
): Promise<void> {
  const d = input.local?.() ?? migratedTestDatabase()
  try {
    const record = input.client()
    const projectId = input.projectId()
    const pin = input.seed()
    d.run("UPDATE project SET name='fixture', stack='bun' WHERE record_id=?", [
      fixtureProjectRecordId(d),
    ])
    seedDefinitions(d, pin)
    if (input.hosted)
      setupHosted(d, projectId, { ...record, readTaskFlowText: input.hosted.readTaskFlowText }, [])
    await use({ d, pin, ...(await saveFlowText(record, projectId, pin, key)) })
  } finally {
    if (input.hosted) installRecordApiClient(null)
    if (!input.local) d.close()
  }
}

export function flowTextContract(input: FlowTextContract) {
  const withText = (key: string, use: Parameters<typeof withFlowText>[2]) =>
    withFlowText(input, key, use)

  test('shows live and moved flow text by reference beside old cursor text', async () => {
    await withText('DEV-3151-FLOW-TEXT', async ({ d, pin, changeId, number, text, move }) => {
      const oldText = { id: newRecordId(), ...legacy }
      if (input.hosted) input.hosted.seedLegacyText(pin, oldText)
      else seedLegacyText(d, pin, oldText)
      const reads = taskFlowReadStore(d)
      expect(await showWorkflowText(text.id, d)).toEqual({
        kind: 'live',
        id: text.id,
        cursor: number,
        stepSlug: text.stepSlug,
        body: text.body,
      })
      expect(await reads.textByRecordId(text.id)).toEqual({
        cursor_record_id: changeId,
        step_ordinal: text.stepOrdinal,
        step_slug: text.stepSlug,
        body: text.body,
      })
      expect(await reads.textAttachmentByRecordId(text.id)).toMatchObject({
        id: text.id,
        cursor_record_id: changeId,
        created_at: text.createdAt,
      })
      const owner = input.hosted ? { space: input.hosted.spaceId } : { project: 'fixture' }
      expect(await reads.textOwner(text.id)).toEqual(owner)
      const documentReference = 'DEV-3151-FLOW-TEXT/1'
      await move(documentReference)
      expect(await reads.textOwner(text.id)).toEqual(owner)
      expect(await reads.textOwner(oldText.id)).toEqual(owner)
      expect(await reads.textOwner(newRecordId())).toBeNull()
      expect(await showWorkflowText(text.id, d)).toEqual({
        kind: 'redirect',
        id: text.id,
        documentReference,
      })
      expect(await reads.textCopy(text.id)).toMatchObject({
        cursor_record_id: changeId,
        task_document_reference: documentReference,
      })
      expect(await showWorkflowText(oldText.id, d)).toEqual({ kind: 'live', ...oldText })
    })
  })

  test('checks a requested space against the owner of flow text', async () => {
    await withText('DEV-3151-TEXT-SPACE', async ({ d, text, move }) => {
      d.run('UPDATE project SET settings=? WHERE name=?', ['{"space":"space-a"}', 'fixture'])
      const memory = createMemoryRecordApiClient()
      installRecordApiClient({
        ...memory,
        whoami: async () => ({
          ...identity,
          memberships: [
            ...identity.memberships,
            { ...identity.memberships[0]!, space_id: 'space-b', slug: 'space-b' },
          ],
        }),
        ...(input.hosted && {
          readTaskFlowText: async (id: string) => {
            const found = await input.hosted!.readTaskFlowText(id)
            return found && { ...found, space_id: 'space-a' }
          },
        }),
      })
      const shown: unknown[] = []
      const opened = spyOn(databaseModule, 'db').mockReturnValue(d)
      const show = (space: string) =>
        withRequestedSpace(space, () =>
          showWorkflowTextCommand(
            ['workflow', 'text', 'show', workflowTextAttachmentToken(text.id)],
            (value) => shown.push(value),
          ),
        )
      try {
        for (const kind of ['live', 'redirect']) {
          await show('space-a')
          expect(shown.at(-1)).toMatchObject({ kind, id: text.id })
          await expect(show('space-b')).rejects.toThrow('retry with --space space-a')
          if (kind === 'live') await move('DEV-3151-TEXT-SPACE/1')
        }
      } finally {
        opened.mockRestore()
        installRecordApiClient(null)
      }
    })
  })

  test('carries the body of flow text cited by a specification', async () => {
    await withText('DEV-3151-CARRIED-TEXT', async ({ d, text }) => {
      const token = workflowTextAttachmentToken(text.id)
      const section = await resolveCarriedAttachments(
        [{ label: 'spec', text: `Use the evidence in ${token}.` }],
        { readAttachment: (reference) => showWorkflowText(reference, d) },
      )
      expect(section).toContain(`${token} — cursor `)
      expect(section).toContain(text.body)
    })
  })
}

async function saveFlowText(
  record: RecordLifecycleClient,
  projectId: string,
  pin: Pin,
  key: string,
) {
  const change = await open(record, projectId, pin, session, {}, key)
  const { id: changeId, number } = change
  if (number === null) throw new Error('fixture flow has no number')
  const {
    items: [attempt],
  } = await record.listLifecycleAttempts({ changeId: change.id }, destination)
  const fence = { session, epoch: change.epoch }
  const text = {
    id: newRecordId(),
    target: attempt!.id,
    stepOrdinal: 1,
    stepSlug: 'first',
    body: 'The flow carries the evidence needed to implement this change.',
    createdAt: new Date().toISOString(),
  }
  await record.moveLifecycleFlow(change.id, { ...fence, texts: { add: [text] } }, destination)
  return {
    changeId,
    number,
    text,
    move: (documentReference: string) =>
      record.moveLifecycleFlow(
        change.id,
        {
          ...fence,
          texts: { remove: [text.id] },
          copies: [
            {
              id: newRecordId(),
              target: text.target,
              workflowTextRecordId: text.id,
              taskDocumentReference: documentReference,
              copiedAt: text.createdAt,
            },
          ],
        },
        destination,
      ),
  }
}
