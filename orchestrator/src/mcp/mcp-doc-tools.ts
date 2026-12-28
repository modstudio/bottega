import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { CONTEXT_ITEM_KINDS } from '../../../shared/context-item-vocabulary.ts'
import {
  DOC_AUDIENCES,
  DOC_FORMS,
  DOC_KINDS,
  DOC_STATUSES,
  effectiveDocSummary,
  normalizeDocAudiences,
  normalizeDocCheckedAgainstCommit,
  normalizeDocSourceFiles,
  normalizeDocSummary,
} from '../../../shared/docs.ts'
import { REVISION_CONFLICT_CODE } from '../../../shared/revision-conflict-code.ts'
import { checkDoc, repoRootForDoc } from '../canon/canon.ts'
import type { CanonLintInputCollector } from '../canon/canon-files.ts'
import { db } from '../database/db.ts'
import {
  clearTaskContext,
  dropContextItem,
  getContext,
  setContextItem,
} from '../doc/context-service.ts'
import {
  readDoc as authoritativeDoc,
  readDocForAudience as authoritativeDocForAudience,
  readDocMetadata as authoritativeDocMetadata,
  readDocRevision as getDocRevision,
  readDocForWrite,
  readDocRevisions,
} from '../doc/doc-authoritative-read.ts'
import { removeReadDoc } from '../doc/doc-removal-service.ts'
import { DocRevisionConflictError } from '../doc/doc-revision-conflict.ts'
import { docWriteMissRefusal } from '../doc/doc-write-miss.ts'
import { resolveDocWriteSpace } from '../doc/doc-write-space.ts'
import { type SelectedDocWriteTree, withDocWriteTreeRemedy } from '../doc/doc-write-tree.ts'
import { setDoc, setDocStatus, signedInDocOwner, storedDocWarnings } from '../doc/docs.ts'
import { resolveDocRevisionIdentifier } from '../identity/doc-revision-identity.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { registerMcpDocConsumeTool } from './mcp-doc-consume-tool.ts'
import { decideMcpDocWrite } from './mcp-doc-write.ts'

const text = (value: unknown) => ({
  content: [
    { type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value) },
  ],
})
const audiencesSchema = z
  .array(z.enum(DOC_AUDIENCES))
  .nonempty()
  .refine(
    (values) => new Set(values).size === values.length,
    'audiences must not contain duplicates',
  )
  .transform(normalizeDocAudiences)

export function rethrowMcpDocWriteError(error: unknown): never {
  const conflict =
    error instanceof RecordApiRequestError && error.code === REVISION_CONFLICT_CODE
      ? {
          condition: error.condition,
          reason: error.reason,
          currentRevision: error.currentRevision,
        }
      : error instanceof DocRevisionConflictError
        ? error
        : null
  if (!conflict || conflict.currentRevision === null) throw error
  const currentRevision = conflict.currentRevision
  if (conflict.reason === 'already-exists')
    throw new Error(
      `${conflict.condition}; read it with get_doc, then pass expected_revision ${currentRevision} to overwrite it`,
    )
  if (conflict.reason === 'stale-revision')
    throw new Error(
      `${conflict.condition}; pass expected_revision ${currentRevision}; re-read with get_doc and re-apply the edit`,
    )
  throw error
}

async function withMcpDocWriteRemedy<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (error) {
    rethrowMcpDocWriteError(error)
  }
}

type DocWriteTreeSelector = (input: {
  scope: string
  subject: string | null
  cwd?: string
}) => SelectedDocWriteTree | undefined

const checkedAgainstCommitSchema = z
  .string()
  .transform(normalizeDocCheckedAgainstCommit)
  .nullable()
  .optional()

const articleFieldSchemaShape = {
  form: z.enum(DOC_FORMS).nullable().optional(),
  article_subject: z.string().min(1).nullable().optional(),
  related_subjects: z.array(z.string().min(1)).optional(),
  source_files: z.array(z.string()).transform(normalizeDocSourceFiles).optional(),
  checked_against_commit: checkedAgainstCommitSchema,
  summary: z.string().transform(normalizeDocSummary).nullable().optional(),
}

function setDocToolPayload(
  doc: Awaited<ReturnType<typeof setDoc>>,
  body: string,
  tree: string | undefined,
  collectCanonLintInput: CanonLintInputCollector,
) {
  const root = repoRootForDoc(doc, tree)
  return {
    ...doc,
    lintFindings: storedDocWarnings(doc),
    warnings: root
      ? checkDoc(body, {
          repoRoot: root,
          trackedFiles: new Set(collectCanonLintInput(root).trackedPaths),
        })
      : [],
    tree,
  }
}

async function docToolOwner(user: boolean | undefined, subject: string | null | undefined) {
  if (user && subject !== undefined) throw new Error('user cannot be used with subject')
  return user ? await signedInDocOwner() : null
}

function registerDocRevisionTool(server: McpServer): void {
  server.registerTool(
    'get_doc_revision',
    {
      description: 'Get one operator document revision, including its body.',
      inputSchema: z.object({
        id: z.union([z.number().int().positive(), z.string().uuid()]),
        user: z.boolean().optional(),
      }),
    },
    async ({ id, user }) => {
      const revision = await getDocRevision(
        await resolveDocRevisionIdentifier(db(), id),
        user ? await signedInDocOwner() : null,
      )
      if (!revision) throw new Error(`no doc revision ${id}`)
      return text(revision)
    },
  )
}

type DocToolPorts = {
  selectDocWriteTree: DocWriteTreeSelector
  collectCanonLintInput: CanonLintInputCollector
}

function registerReadDocTools(server: McpServer): void {
  server.registerTool(
    'list_docs',
    {
      description: 'List operator document metadata without bodies. Use get_doc to fetch one body.',
      inputSchema: z.object({
        scope: z.string().optional().describe('Exact scope match.'),
        subject: z.string().nullable().optional().describe('Exact subject match.'),
        scopes: z.array(z.string()).optional().describe('Exact match against any of these scopes.'),
        match: z
          .string()
          .optional()
          .describe('Case-insensitive substring match on title, slug, or subject.'),
        body_match: z
          .string()
          .optional()
          .describe('Case-insensitive substring match on body; bodies stay omitted.'),
        updated_at_order: z
          .enum(['asc', 'desc'])
          .optional()
          .describe('Order by updated_at; omit for scope, subject, slug order.'),
        user: z.boolean().optional(),
        audience: z.enum(DOC_AUDIENCES).optional(),
        status: z.enum(DOC_STATUSES).optional(),
        kind: z.enum(DOC_KINDS).optional(),
        article_subject: z.string().min(1).optional(),
      }),
    },
    async ({
      scope,
      subject,
      scopes,
      match,
      body_match,
      updated_at_order,
      user,
      audience,
      status,
      kind,
      article_subject,
    }) => {
      const owner = await docToolOwner(user, subject)
      return text(
        await authoritativeDocMetadata({
          scope: user ? 'canon' : scope,
          subject: user ? null : subject,
          scopes,
          match,
          bodyMatch: body_match,
          updatedAtOrder: updated_at_order,
          owner,
          audience,
          status,
          kind,
          articleSubject: article_subject,
        }),
      )
    },
  )
  server.registerTool(
    'get_doc',
    {
      description: 'Get one operator document.',
      inputSchema: z.object({
        scope: z.string().optional(),
        subject: z.string().nullable().optional(),
        slug: z.string(),
        user: z.boolean().optional(),
        audience: z.enum(DOC_AUDIENCES).optional(),
      }),
    },
    async ({ scope, subject, slug, user, audience }) => {
      const owner = await docToolOwner(user, subject)
      if (!user && !scope) throw new Error('scope is required unless user is true')
      const resolvedScope = user ? 'canon' : scope!
      const doc = audience
        ? await authoritativeDocForAudience(
            resolvedScope,
            user ? null : subject,
            slug,
            audience,
            owner,
          )
        : await authoritativeDoc(resolvedScope, user ? null : subject, slug, owner)
      if (!doc) throw new Error(`no ${resolvedScope} doc "${slug}"`)
      return text({ ...doc, ...effectiveDocSummary(doc.summary, doc.body) })
    },
  )
}

const setDocInputSchema = z.object({
  scope: z.string(),
  subject: z.string().nullable().optional(),
  slug: z.string(),
  title: z.string(),
  body: z.string(),
  delivery: z.enum(['inject', 'demand']).optional(),
  audiences: audiencesSchema.optional(),
  parent: z.string().trim().min(1).nullable().optional(),
  position: z.number().int().optional(),
  featured: z.boolean().optional(),
  status: z.enum(DOC_STATUSES).optional(),
  kind: z.enum(DOC_KINDS).optional(),
  ...articleFieldSchemaShape,
  replacement: z.string().trim().min(1).nullable().optional(),
  reason: z
    .string({ error: 'reason is required: explain why this operator doc is changing' })
    .trim()
    .min(1, 'reason is required: explain why this operator doc is changing'),
  author: z.string().trim().min(1).optional(),
  expected_revision: z.string().trim().min(1).optional(),
  cwd: z.string().trim().min(1).optional(),
  space: z.string().trim().min(1).optional(),
})

function registerSetDocTool(server: McpServer, ports: DocToolPorts): void {
  server.registerTool(
    'set_doc',
    {
      description: 'Create or replace an operator document.',
      inputSchema: setDocInputSchema,
    },
    async ({
      scope,
      subject,
      slug,
      title,
      body,
      delivery,
      audiences,
      parent,
      position,
      featured,
      status,
      kind,
      form,
      article_subject,
      related_subjects,
      source_files,
      checked_against_commit,
      summary,
      replacement,
      reason,
      author,
      expected_revision,
      cwd,
      space,
    }) => {
      const refusal = decideMcpDocWrite('set_doc', scope)
      if (refusal) throw new Error(refusal)
      const selectedSpace = await resolveDocWriteSpace('set_doc', space)
      const target = await readDocForWrite(scope, subject, slug, null, selectedSpace)
      const canonTree = ports.selectDocWriteTree({
        scope,
        subject: target.doc?.subject ?? subject ?? null,
        cwd,
      })
      const doc = await withMcpDocWriteRemedy(() =>
        withDocWriteTreeRemedy(canonTree, 'cwd', () =>
          setDoc(
            {
              scope,
              subject,
              slug,
              title,
              body,
              delivery,
              audiences,
              parentSlug: parent,
              position,
              featured,
              status,
              kind,
              form,
              articleSubject: article_subject,
              relatedSubjects: related_subjects,
              sourceFiles: source_files,
              checkedAgainstCommit: checked_against_commit,
              summary,
              replacementSlug: replacement,
              reason,
              author,
              expectedRevision: expected_revision,
              canonTree,
              collectCanonLintInput: ports.collectCanonLintInput,
            },
            selectedSpace,
            target,
          ),
        ),
      )
      return text(setDocToolPayload(doc, body, canonTree?.root, ports.collectCanonLintInput))
    },
  )
}

function registerSetDocStatusTool(server: McpServer): void {
  server.registerTool(
    'set_doc_status',
    {
      description: 'Change an existing document status without rewriting its body.',
      inputSchema: z.object({
        scope: z.string(),
        subject: z.string().nullable().optional(),
        slug: z.string(),
        status: z.enum(DOC_STATUSES),
        replacement: z.string().trim().min(1).nullable().optional(),
        reason: z.string().trim().min(1),
        author: z.string().trim().min(1).optional(),
        expected_revision: z.string().trim().min(1).optional(),
        space: z.string().trim().min(1).optional(),
      }),
    },
    async ({
      scope,
      subject,
      slug,
      status,
      replacement,
      reason,
      author,
      expected_revision,
      space,
    }) => {
      const refusal = decideMcpDocWrite('set_doc', scope)
      if (refusal) throw new Error(refusal)
      const selectedSpace = await resolveDocWriteSpace('set_doc_status', space)
      return text(
        await withMcpDocWriteRemedy(() =>
          setDocStatus(
            scope,
            subject,
            slug,
            status,
            replacement,
            {
              reason,
              author,
              expectedRevision: expected_revision,
            },
            null,
            selectedSpace,
          ),
        ),
      )
    },
  )
}

function registerRemoveDocTool(server: McpServer, ports: DocToolPorts): void {
  server.registerTool(
    'remove_doc',
    {
      description: 'Remove an operator document.',
      inputSchema: z.object({
        scope: z.string(),
        subject: z.string().nullable().optional(),
        slug: z.string(),
        reason: z
          .string({ error: 'reason is required: explain why this operator doc is being removed' })
          .trim()
          .min(1, 'reason is required: explain why this operator doc is being removed'),
        author: z.string().trim().min(1).optional(),
        expected_revision: z.string().trim().min(1).optional(),
        cwd: z.string().trim().min(1).optional(),
        space: z.string().trim().min(1).optional(),
      }),
    },
    async ({ scope, subject, slug, reason, author, expected_revision, cwd, space }) => {
      const refusal = decideMcpDocWrite('remove_doc', scope)
      if (refusal) throw new Error(refusal)
      const selectedSpace = await resolveDocWriteSpace('remove_doc', space)
      const target = await readDocForWrite(scope, subject, slug, null, selectedSpace)
      if (!target.doc)
        throw new Error(docWriteMissRefusal(scope, subject, slug, null, selectedSpace))
      const canonTree = ports.selectDocWriteTree({ scope, subject: target.doc.subject, cwd })
      const removed = await withMcpDocWriteRemedy(() =>
        withDocWriteTreeRemedy(canonTree, 'cwd', () =>
          removeReadDoc(target, {
            reason,
            author,
            expectedRevision: expected_revision,
            canonTree,
            collectCanonLintInput: ports.collectCanonLintInput,
          }),
        ),
      )
      return text({ removed, tree: canonTree?.root })
    },
  )
}

function registerConsumeAndRevisionTools(server: McpServer): void {
  registerMcpDocConsumeTool(server)

  server.registerTool(
    'list_doc_revisions',
    {
      description:
        'List revision metadata for one operator document, newest first; bodies are omitted.',
      inputSchema: z.object({
        scope: z.string().optional(),
        subject: z.string().nullable().optional(),
        slug: z.string(),
        user: z.boolean().optional(),
      }),
    },
    async ({ scope, subject, slug, user }) => {
      if (user && subject !== undefined) throw new Error('user cannot be used with subject')
      if (!user && !scope) throw new Error('scope is required unless user is true')
      return text(
        await readDocRevisions(
          user ? 'canon' : scope!,
          user ? null : (subject ?? null),
          slug,
          user ? await signedInDocOwner() : null,
        ),
      )
    },
  )

  registerDocRevisionTool(server)
}

function registerContextTools(server: McpServer): void {
  const holder = { task: z.string().optional(), session: z.string().uuid().optional() }
  server.registerTool(
    'get_context',
    { description: 'Get the context items for one holder.', inputSchema: z.object(holder) },
    async (input) => text(await getContext(input)),
  )
  server.registerTool(
    'set_context_item',
    {
      description:
        'Create or revise one context item. Kinds: ruling, position, fact, pointer, handoff. A handoff is what the next session on a task needs; it takes a task holder and the id handoff, holds at most 4000 characters, is replaced on each write and is removed when the task closes.',
      inputSchema: z.object({
        ...holder,
        id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]*$/)
          .max(64),
        kind: z.enum(CONTEXT_ITEM_KINDS),
        source: z.string().trim().min(1),
        body: z.string(),
        expected_revision: z.string().optional(),
      }),
    },
    async ({ expected_revision, ...input }) => {
      const result = await setContextItem({ ...input, expectedRevision: expected_revision })
      return text(JSON.stringify(result))
    },
  )
  server.registerTool(
    'drop_context_item',
    {
      description:
        'Remove one context item. A ruling is refused (context.ruling-drop) until an override with a reason is recorded; the refusal names the grant.',
      inputSchema: z.object({
        ...holder,
        id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]*$/)
          .max(64),
        expected_revision: z.string().optional(),
      }),
    },
    async ({ expected_revision, ...input }) => {
      const result = await dropContextItem({ ...input, expectedRevision: expected_revision })
      if (!result.removed && !result.alreadyAbsent)
        throw new Error(`no context item ${result.holder}/${result.id}`)
      return text(result)
    },
  )
  server.registerTool(
    'clear_context',
    {
      description:
        'Remove every context item except rulings from one task holder; drop_context_item deletes one ruling.',
      inputSchema: z.object({ task: z.string() }),
    },
    async (input) => text(await clearTaskContext(input)),
  )
}

export function registerDocTools(server: McpServer, ports: DocToolPorts): void {
  registerReadDocTools(server)
  registerSetDocTool(server, ports)
  registerSetDocStatusTool(server)
  registerRemoveDocTool(server, ports)
  registerConsumeAndRevisionTools(server)
  registerContextTools(server)
}
