// concern: hosted-board-cache-render
/** Renders one selected hosted cache row without knowing cache storage. */

import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { renderBoardNotice } from './board-render.ts'
import { originText } from './board-store.ts'
import type { BoardTag } from './board-tags.ts'
import { renderBoardQuestion, renderBoardReply } from './board-thread-render.ts'

export function renderCachedHostedMessage(
  message: HostedBoardMessage,
  tags: BoardTag[],
  rows: HostedBoardMessage[],
  worker: boolean,
): string {
  if (message.kind === 'reply') {
    const root = rows.find((candidate) => candidate.id === message.threadRootId)
    return renderBoardReply({
      id: message.id,
      origin: originText(message.origin),
      rootId: message.threadRootId ?? 'unknown',
      rootTitle: root?.title ?? '',
      audience: root?.audienceDescription,
      body: message.body,
    })
  }
  if (message.kind === 'question')
    return renderBoardQuestion({
      id: message.id,
      origin: originText(message.origin),
      title: message.title ?? '',
      audience: message.audienceDescription,
      body: message.body,
      expiresAt: message.expiresAt ?? '',
      tags: tags.filter((tag) => tag.origin === 'sender').map((tag) => `${tag.kind}:${tag.value}`),
    })
  return renderBoardNotice({
    id: message.id,
    kind: message.kind,
    purpose: message.purpose ?? 'information',
    authorKind: message.origin.kind,
    authorSession: message.authorSession,
    authorHarness: message.origin.harness,
    authorProject: message.origin.project,
    authorRunId: message.origin.runId,
    title: message.title ?? '',
    audience: message.audienceDescription,
    body: message.body,
    expiresAt: message.expiresAt ?? '',
    ackRequired: message.ackRequired,
    tags: tags.filter((tag) => tag.origin === 'sender'),
    worker,
  })
}
