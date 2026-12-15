// concern: continuation-message
/** Binds the operator's continuation text to the exact prompt handed to a coordinator. */

import { createHash } from 'node:crypto'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

export type ContinuationMessageBinding = {
  sha256: string
  bytes: number
}

export function continuationMessageBinding(message: string): ContinuationMessageBinding {
  return {
    sha256: createHash('sha256').update(message).digest('hex'),
    bytes: Buffer.byteLength(message),
  }
}

export function optionalContinuationMessageBinding(
  message: string | undefined,
): ContinuationMessageBinding | undefined {
  return message === undefined ? undefined : continuationMessageBinding(message)
}

function continuationPromptCarriesMessage(
  prompt: string,
  binding: ContinuationMessageBinding,
): boolean {
  const promptBytes = Buffer.from(prompt)
  if (binding.bytes > promptBytes.length) return false
  const messageBytes = promptBytes.subarray(promptBytes.length - binding.bytes)
  return createHash('sha256').update(messageBytes).digest('hex') === binding.sha256
}

const continuationPromptMissingMessage = () =>
  new RefusalError(
    refusal(
      'continuation-message.prompt-missing-message',
      'continuation prompt does not contain the recorded continuation message verbatim; refusing before launch',
      {
        kind: 'edit',
        text: `continue the run again with \`${PLATFORM_SLUG} run continue <id> --file <message file>\` so the prompt carries the message verbatim`,
      },
    ),
  )

const continuationBindingMismatch = () =>
  new RefusalError(
    refusal(
      'continuation-message.binding-mismatch',
      'continuation message binding does not match the hash persisted on the turn; refusing before launch',
      {
        kind: 'edit',
        text: `continue the run again with \`${PLATFORM_SLUG} run continue <id> --file <message file>\` so a new turn records the message it sends`,
      },
    ),
  )

function assertContinuationPromptCarriesMessage(
  prompt: string,
  binding: ContinuationMessageBinding | undefined,
): void {
  if (!binding || continuationPromptCarriesMessage(prompt, binding)) return
  throw continuationPromptMissingMessage()
}

export function assertContinuationPromptCarriesPersistedMessage(
  prompt: string,
  persistedSha256: string | null,
  binding: ContinuationMessageBinding | undefined,
): void {
  if (persistedSha256 === null && binding === undefined) return
  if (persistedSha256 !== binding?.sha256) {
    throw continuationBindingMismatch()
  }
  assertContinuationPromptCarriesMessage(prompt, binding)
}
