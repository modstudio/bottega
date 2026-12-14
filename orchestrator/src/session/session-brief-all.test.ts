import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { briefAllOpenSessions } from './session-brief-all.ts'
import type { SessionBriefStepResult } from './session-brief-step.ts'

const result = (overrides: Partial<SessionBriefStepResult> = {}): SessionBriefStepResult => ({
  briefed: [],
  missing: [],
  elapsedMs: 25,
  diagnostic: null,
  ...overrides,
})

describe('brief all open sessions', () => {
  test('refuses every running run before writing a brief while asking runs do not enter the selector', async () => {
    let briefCalls = 0
    await expect(
      briefAllOpenSessions({
        runningRunIds: () => new Set(['run-b', 'run-a']),
        readBriefMinutes: () => 5,
        brief: async () => {
          briefCalls += 1
          return result()
        },
      }),
    ).rejects.toThrow(
      `cannot brief all open sessions while runs are running: run-a, run-b\nremedy: announce with ${PLATFORM_SLUG} board post, wait for the runs or stop one with ${PLATFORM_SLUG} run stop <run>, then retry ${PLATFORM_SLUG} session brief --all`,
    )
    expect(briefCalls).toBe(0)

    await expect(
      briefAllOpenSessions({
        runningRunIds: () => new Set(),
        readBriefMinutes: () => 5,
        brief: async (input) => {
          expect(input).toEqual({
            boundMs: 300_000,
            retryCommand: `${PLATFORM_SLUG} session brief --all`,
          })
          return result({ briefed: ['asking-session'] })
        },
      }),
    ).resolves.toEqual({
      lines: ['session asking-session: briefed', 'session brief step: 25ms elapsed'],
      exitCode: 0,
    })
  })

  test('prints each outcome and fails when a brief is missing', async () => {
    const report = await briefAllOpenSessions({
      runningRunIds: () => new Set(),
      readBriefMinutes: () => 3,
      brief: async () =>
        result({
          briefed: ['one'],
          missing: [
            {
              session: 'two',
              reason: `writer failed\nremedy: retry ${PLATFORM_SLUG} session brief --all`,
            },
          ],
          elapsedMs: 1_250,
        }),
    })

    expect(report).toEqual({
      lines: [
        'session one: briefed',
        `session two: missing: writer failed; remedy: retry ${PLATFORM_SLUG} session brief --all`,
        'session brief step: 1250ms elapsed',
      ],
      exitCode: 1,
    })
  })

  test('reports no open sessions and treats a diagnostic as failure', async () => {
    const noSessions = await briefAllOpenSessions({
      runningRunIds: () => new Set(),
      readBriefMinutes: () => 5,
      brief: async () => result(),
    })
    expect(noSessions).toEqual({
      lines: ['no open sessions to brief', 'session brief step: 25ms elapsed'],
      exitCode: 0,
    })

    const diagnostic = await briefAllOpenSessions({
      runningRunIds: () => new Set(),
      readBriefMinutes: () => 5,
      brief: async () => result({ diagnostic: 'registry unreadable\nremedy: repair it' }),
    })
    expect(diagnostic).toEqual({
      lines: [
        'session brief diagnostic: registry unreadable; remedy: repair it',
        'session brief step: 25ms elapsed',
      ],
      exitCode: 1,
    })
  })
})
