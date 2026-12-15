// concern: doc consume command
/** Applies and presents one document consume, delegating resume handoff through a port. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readDoc, readDocForWrite } from './doc-authoritative-read.ts'
import { resolveDocWriteSpace } from './doc-write-space.ts'
import { type ConsumedDoc, consumeDoc, type Doc } from './docs.ts'

type PreparedConsumeDocHandoff = (doc: ConsumedDoc) => Promise<{ lines: string[] }>
export type ConsumeDocHandoff = {
  prepare(doc: Doc | null): Promise<PreparedConsumeDocHandoff>
}

type ConsumeFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
}

export async function handleDocConsumeCommand(input: {
  sub: string
  argv: string[]
  scope: string | undefined
  /** Absent when the caller named no subject; the store resolves the only match. */
  subject: string | null | undefined
  flags: ConsumeFlags
  log(...values: unknown[]): void
  handoff: ConsumeDocHandoff
}): Promise<boolean> {
  if (input.sub !== 'consume') return false
  const slug = input.argv[2]
  if (!slug || !input.scope)
    throw new Error(
      `${PLATFORM_SLUG} doc consume <slug> --scope S [--subject X] [--expect REVISION]`,
    )
  const selectedSpace = await resolveDocWriteSpace('doc consume', input.flags.flag('space'))
  const resolved =
    input.subject === undefined ? await readDoc(input.scope, undefined, slug, null) : null
  if (input.subject === undefined && !resolved) {
    throw new Error(
      `cannot resolve ${input.scope}/_/${slug}; pass --subject <value> from '${PLATFORM_SLUG} doc get ${slug} --scope ${input.scope} --json'`,
    )
  }
  const subject = input.subject === undefined ? resolved!.subject : input.subject
  const selected = await readDocForWrite(input.scope, subject, slug, null, selectedSpace)
  const finishHandoff = await input.handoff.prepare(selected.doc)
  const result = await consumeDoc(
    input.scope,
    subject,
    slug,
    {
      reason: input.flags.flag('reason') ?? 'consumed by session',
      author: input.flags.flag('author'),
      expectedRevision: input.flags.flag('expect'),
    },
    selected,
    selectedSpace,
  )
  const handoff = await finishHandoff(result)
  if (input.flags.has('json')) input.log(JSON.stringify({ ...result, handoff }))
  else {
    input.log(
      result.already_consumed
        ? `already consumed ${result.scope}/${result.subject ?? '_'}/${result.slug}`
        : `consumed ${result.scope}/${result.subject ?? '_'}/${result.slug}`,
    )
    for (const line of handoff.lines) input.log(line)
  }
  return true
}
