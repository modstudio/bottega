import { describe, expect, test } from 'bun:test'
import {
  RUN_ARTIFACT_PUBLICATION_GRACE_MS,
  shouldWaitForRunArtifacts,
} from './run-artifact-wait.ts'

describe('run artifact publication wait', () => {
  const nowMs = 100_000
  const recentPublication = nowMs - RUN_ARTIFACT_PUBLICATION_GRACE_MS + 1

  test('does not hold a terminal row that never began publishing', () => {
    expect(
      shouldWaitForRunArtifacts({
        terminal: true,
        publishingStartedAtMs: null,
        completionPresent: false,
        nowMs,
        graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
      }),
    ).toBe(false)
  })

  test('holds a terminal row publishing inside the grace window', () => {
    expect(
      shouldWaitForRunArtifacts({
        terminal: true,
        publishingStartedAtMs: recentPublication,
        completionPresent: false,
        nowMs,
        graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
      }),
    ).toBe(true)
  })

  test('releases a terminal row when publication is marked complete', () => {
    expect(
      shouldWaitForRunArtifacts({
        terminal: true,
        publishingStartedAtMs: recentPublication,
        completionPresent: true,
        nowMs,
        graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
      }),
    ).toBe(false)
  })

  test('releases a terminal row after the grace window', () => {
    expect(
      shouldWaitForRunArtifacts({
        terminal: true,
        publishingStartedAtMs: nowMs - RUN_ARTIFACT_PUBLICATION_GRACE_MS,
        completionPresent: false,
        nowMs,
        graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
      }),
    ).toBe(false)
  })

  test('does not change the wait state of a non-terminal row', () => {
    expect(
      shouldWaitForRunArtifacts({
        terminal: false,
        publishingStartedAtMs: recentPublication,
        completionPresent: false,
        nowMs,
        graceMs: RUN_ARTIFACT_PUBLICATION_GRACE_MS,
      }),
    ).toBe(false)
  })
})
