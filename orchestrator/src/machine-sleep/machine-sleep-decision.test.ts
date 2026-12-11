import { describe, expect, test } from 'bun:test'
import {
  decideMachineSleep,
  MACHINE_SLEEP_FACT_NAMES,
  type MachineSleepFact,
} from './machine-sleep-decision.ts'

const NOW = Date.parse('2026-12-09T12:00:00.000Z')
const clearFacts = (): MachineSleepFact[] =>
  MACHINE_SLEEP_FACT_NAMES.map((name) => ({ name, state: 'clear' }))

describe('machine sleep idle decision', () => {
  for (const name of MACHINE_SLEEP_FACT_NAMES) {
    test(`${name} keeps the machine awake`, () => {
      const facts = clearFacts()
      facts.find((fact) => fact.name === name)!.state = 'active'
      expect(
        decideMachineSleep({ facts, lastBusyAtMs: NOW - 60 * 60_000, nowMs: NOW, idleMinutes: 30 }),
      ).toMatchObject({ verdict: 'keep', fact: name })
    })

    test(`unreadable ${name} is reported`, () => {
      const facts = clearFacts()
      Object.assign(facts.find((fact) => fact.name === name)!, {
        state: 'unreadable',
        detail: `${name} read failed`,
      })
      expect(
        decideMachineSleep({ facts, lastBusyAtMs: NOW - 60 * 60_000, nowMs: NOW, idleMinutes: 30 }),
      ).toEqual({ verdict: 'report', fact: name, reason: `${name} read failed` })
    })
  }

  test('a run-less machine sleeps after the idle window regardless of sessions or questions', () => {
    expect(MACHINE_SLEEP_FACT_NAMES).toEqual(['live runs', 'capacity waits', 'architect presence'])
    expect(
      decideMachineSleep({
        facts: clearFacts(),
        lastBusyAtMs: NOW - 31 * 60_000,
        nowMs: NOW,
        idleMinutes: 30,
      }),
    ).toMatchObject({ verdict: 'sleep' })
  })

  test('sleeps at the configured idle boundary', () => {
    expect(
      decideMachineSleep({
        facts: clearFacts(),
        lastBusyAtMs: NOW - 30 * 60_000,
        nowMs: NOW,
        idleMinutes: 30,
      }),
    ).toMatchObject({ verdict: 'sleep' })
    expect(
      decideMachineSleep({
        facts: clearFacts(),
        lastBusyAtMs: NOW - 30 * 60_000 + 1,
        nowMs: NOW,
        idleMinutes: 30,
      }),
    ).toMatchObject({ verdict: 'keep', fact: 'idle window' })
  })

  test('an unreadable last-busy stamp is reported', () => {
    expect(
      decideMachineSleep({
        facts: clearFacts(),
        lastBusyAtMs: 'unreadable',
        nowMs: NOW,
        idleMinutes: 30,
      }),
    ).toMatchObject({ verdict: 'report', fact: 'last-busy stamp' })
  })
})
