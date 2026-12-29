// concern: doc consume command
/** Applies and presents one document consume, delegating resume handoff through a port. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { documentCommandTarget, typedDocumentSpace } from './doc-command-space.ts'
import { resolveConsumeDocTarget } from './doc-consume-target.ts'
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
  const selectedSpace = await typedDocumentSpace()
  const selected = selectedSpace
    ? await documentCommandTarget(input.scope, input.subject, slug, null, selectedSpace)
    : await resolveConsumeDocTarget(input.scope, input.subject, slug)
  const finishHandoff = await input.handoff.prepare(selected.doc)
  const result = await consumeDoc(
    input.scope,
    input.subject,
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
