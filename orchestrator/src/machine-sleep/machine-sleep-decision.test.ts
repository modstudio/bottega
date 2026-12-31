import { describe, expect, test } from 'bun:test'
import {
  decideMachineSleep,
  MACHINE_SLEEP_FACT_NAMES,
  type MachineSleepFact,
  type SleepRegistryEntry,
  sessionsKeepingAwake,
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

describe('sessionsKeepingAwake', () => {
  const nowMs = Date.parse('2026-12-11T12:00:00.000Z')
  const count = (registry: SleepRegistryEntry[], ids = ['a']) =>
    sessionsKeepingAwake({ presenceIds: ids, registry, nowMs, idleMinutes: 30 })

  test('a busy session counts', () => {
    expect(count([{ sessionId: 'a', status: 'busy', statusUpdatedAt: 0 }])).toEqual(['a'])
  })

  test('an idle session with a fresh status update counts', () => {
    expect(
      count([{ sessionId: 'a', status: 'idle', statusUpdatedAt: nowMs - 29 * 60_000 }]),
    ).toEqual(['a'])
  })

  test('an idle session with a stale or missing status update does not count', () => {
    expect(
      count([{ sessionId: 'a', status: 'idle', statusUpdatedAt: nowMs - 31 * 60_000 }]),
    ).toEqual([])
    expect(count([{ sessionId: 'a', status: 'idle', statusUpdatedAt: null }])).toEqual([])
  })

  test('a session with no registry entry or an unknown state counts', () => {
    expect(count([])).toEqual(['a'])
    expect(count([{ sessionId: 'a', status: null, statusUpdatedAt: 0 }])).toEqual(['a'])
  })

  test('a waiting session counts at the idle cutoff or when its wait time is missing', () => {
    const cutoff = nowMs - 30 * 60_000
    expect(count([{ sessionId: 'a', status: 'waiting', statusUpdatedAt: cutoff }])).toEqual(['a'])
    expect(count([{ sessionId: 'a', status: 'waiting', statusUpdatedAt: cutoff - 1 }])).toEqual([])
    expect(count([{ sessionId: 'a', status: 'waiting', statusUpdatedAt: null }])).toEqual(['a'])
  })

  test('a leftover entry from a closed process does not hide a busy session in either order', () => {
    const busy: SleepRegistryEntry = { sessionId: 'a', status: 'busy', statusUpdatedAt: nowMs }
    const leftover: SleepRegistryEntry = { sessionId: 'a', status: 'waiting', statusUpdatedAt: 0 }
    expect(count([busy, leftover])).toEqual(['a'])
    expect(count([leftover, busy])).toEqual(['a'])
    expect(count([leftover, leftover])).toEqual([])
  })
})
