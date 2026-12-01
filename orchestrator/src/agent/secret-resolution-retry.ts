// concern: secret-resolution-retry
/** Applies one bounded transient-retry policy to secrets resolved at use time. */

import type { readEnvValuesWithHosted } from '../../../shared/env-source.ts'
import {
  classifySecretResolutionFailure,
  isTransientSecretResolutionFailure,
  type SecretResolutionFailureClassification,
  secretResolutionFailure,
} from '../../../shared/secret-resolution-failure.ts'

export type SecretResolutionRetryDecision =
  | { retry: true; delayMs: number }
  | { retry: false; retriesExhausted: boolean }

export const SECRET_RESOLUTION_MAX_ATTEMPTS = 6
const SECRET_RESOLUTION_INITIAL_RETRY_DELAY_MS = 2_000
const SECRET_RESOLUTION_MAX_RETRY_DELAY_MS = 15_000

/** Pure policy: retry only transient hosted failures, up to the shared attempt bound. */
export function decideSecretResolutionRetry(
  failure: SecretResolutionFailureClassification | null,
  attemptNumber: number,
  randomValue: number,
): SecretResolutionRetryDecision {
  const transient = isTransientSecretResolutionFailure(failure)
  if (!transient || attemptNumber < 1) return { retry: false, retriesExhausted: false }
  if (attemptNumber >= SECRET_RESOLUTION_MAX_ATTEMPTS)
    return { retry: false, retriesExhausted: true }
  const baseDelayMs = Math.min(
    SECRET_RESOLUTION_MAX_RETRY_DELAY_MS,
    SECRET_RESOLUTION_INITIAL_RETRY_DELAY_MS * 2 ** (attemptNumber - 1),
  )
  return {
    retry: true,
    delayMs: Math.floor(baseDelayMs * (0.8 + randomValue * 0.4)),
  }
}

/** Resolve one named secret and render its owner-specific refusal around the shared retry loop. */
export async function resolveSecretWithRetry(input: {
  name: string
  refusalPrefix: string
  resolver: typeof readEnvValuesWithHosted
  sleep: (delayMs: number) => Promise<void>
  random: () => number
  exhaustedRetryCommand: string
}): Promise<string | undefined> {
  for (let attempt = 1; attempt <= SECRET_RESOLUTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return (await input.resolver([input.name]))[input.name]
    } catch (error) {
      const retry = decideSecretResolutionRetry(
        classifySecretResolutionFailure(error),
        attempt,
        input.random(),
      )
      if (retry.retry) {
        await input.sleep(retry.delayMs)
        continue
      }
      const failure = secretResolutionFailure(error, {
        ...(retry.retriesExhausted
          ? { exhaustedRetryCommand: input.exhaustedRetryCommand }
          : {}),
      })
      if (failure) throw new Error(`${input.refusalPrefix}: ${failure}`)
      throw error
    }
  }
}
