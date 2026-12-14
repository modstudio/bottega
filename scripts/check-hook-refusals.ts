#!/usr/bin/env bun
// Class guard for hook refusals: a hook that can refuse is classified in shared/hook-refusals.json,
// a passable one names the override entry in its own text, and no hook keeps an override path of its own.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { HOOK_REFUSALS, type HookRefusal, hasGrantForm } from '../shared/hook-refusals.ts'

const startedAt = performance.now()
const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')

const HOOK_DIRECTORIES = ['orchestrator/hooks', '.githooks'] as const

/** Files in a hook directory that are tests, fixtures or helper modules and never answer a harness or git. */
const NOT_A_HOOK = new Set([
  'orchestrator/hooks/hook_emission.py',
  'orchestrator/hooks/hook_override.py',
  'orchestrator/hooks/process_heartbeat_shell.py',
  'orchestrator/hooks/heartbeat_decision_fixture.py',
  'orchestrator/hooks/orch-heartbeat.sh',
])

const REFUSES = [
  /permissionDecision["']?\s*[:=]\s*["']deny["']/,
  /["']decision["']\s*:\s*["']block["']/,
  /^\s*exit [12]\b/m,
  /sys\.exit\(1\)/,
  /^\s*return 1\b/m,
]
// BOTTEGA_ALLOWED_GIT_REF names the one branch a worker may update; it widens nothing and is no override.
const OWN_OVERRIDE_PATH = /\b[A-Z]+_ALLOW(?!ED_GIT_REF)\w*/
const NAMES_THE_ENTRY = ['entry_line', 'override grant']

export function isHookFile(path: string): boolean {
  const name = path.split('/').pop() ?? ''
  if (NOT_A_HOOK.has(path) || name.startsWith('test_') || name.endsWith('.json')) return false
  if (name.endsWith('.test.ts') || name.endsWith('.pyc') || name.startsWith('.')) return false
  return true
}

function classificationFindings(
  path: string,
  text: string,
  classified: readonly HookRefusal[],
): string[] {
  const findings: string[] = []
  if (REFUSES.some((pattern) => pattern.test(text)) && classified.length === 0)
    findings.push(
      `${path}: can refuse but is not classified in shared/hook-refusals.json; add an entry with a subjectKind and remedy, or with a reason and no subjectKind`,
    )
  for (const entry of classified) findings.push(...entryFindings(path, text, entry))
  return findings
}

function entryFindings(path: string, text: string, entry: HookRefusal): string[] {
  if (!hasGrantForm(entry))
    return entry.reason?.trim()
      ? []
      : [`${entry.code}: an entry with no subjectKind needs a one-line reason`]
  const findings: string[] = []
  if (!entry.subjectKind || !entry.remedy)
    findings.push(`${entry.code}: a passable entry needs a subjectKind and a remedy template`)
  if (!text.includes(entry.code) || !NAMES_THE_ENTRY.some((marker) => text.includes(marker)))
    findings.push(
      `${path}: ${entry.code} is passable but the hook text does not name the override entry; print entry_line(${JSON.stringify(entry.code)}, <subject>)`,
    )
  return findings
}

function registryFindings(
  files: Readonly<Record<string, string>>,
  entries: readonly HookRefusal[],
): string[] {
  const seen = new Set<string>()
  return entries.flatMap((entry) => {
    const found: string[] = []
    if (seen.has(entry.code)) found.push(`${entry.code}: duplicate registry code`)
    seen.add(entry.code)
    if (!files[entry.hook] && !existsSync(`${root}/${entry.hook}`))
      found.push(`${entry.code}: hook file ${entry.hook} does not exist`)
    return found
  })
}

/** Findings for one set of hook files against one registry; pure so a fixture can prove each rule. */
export function hookRefusalFindings(
  files: Readonly<Record<string, string>>,
  entries: readonly HookRefusal[],
): string[] {
  const perFile = Object.entries(files).flatMap(([path, text]) => [
    ...(OWN_OVERRIDE_PATH.test(text)
      ? [
          `${path}: a hook keeps an override path of its own; read the override entry (hook_override.py) instead`,
        ]
      : []),
    ...classificationFindings(
      path,
      text,
      entries.filter((entry) => entry.hook === path),
    ),
  ])
  return [...perFile, ...registryFindings(files, entries)]
}

function hookFiles(): Record<string, string> {
  return Object.fromEntries(
    HOOK_DIRECTORIES.flatMap((directory) =>
      readdirSync(`${root}/${directory}`, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => `${directory}/${entry.name}`)
        .filter(isHookFile)
        .map((path) => [path, readFileSync(`${root}/${path}`, 'utf8')] as const),
    ),
  )
}

if (import.meta.main) {
  const findings = hookRefusalFindings(hookFiles(), HOOK_REFUSALS)
  for (const finding of findings) console.error(finding)
  if (findings.length) process.exit(1)
  console.log(`hook refusals guard: ${(performance.now() - startedAt).toFixed(1)}ms`)
}
