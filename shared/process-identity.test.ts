import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { pidAlive, processObservationError, processSignalOutcome } from './process-identity.ts'

const ROOT = resolve(import.meta.dir, '..')
const PRODUCTION_ROOTS = ['hub/src', 'orchestrator/hooks', 'orchestrator/src', 'shared']
const SCRUBBED_ENV_KEYS = ['LANG', 'LC_ALL', 'PATH']

type SourceFile = { path: string; source: string }

function productionSources(): SourceFile[] {
  const files: SourceFile[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        visit(path)
        continue
      }
      if (!entry.isFile() || !['.py', '.ts'].includes(extname(path))) continue
      if (entry.name.endsWith('.test.ts') || entry.name.startsWith('test_')) continue
      files.push({ path: relative(ROOT, path), source: readFileSync(path, 'utf8') })
    }
  }
  for (const root of PRODUCTION_ROOTS) visit(join(ROOT, root))
  return files
}

function exactScrubbedEnvironment(source: string): boolean {
  const env = /(?:env\s*:|env\s*=)\s*\{([^}]*)\}/s.exec(source)?.[1]
  if (!env) return false
  const keys = [...env.matchAll(/(?:^|,)\s*([A-Z_][A-Z0-9_]*)\s*:/g)]
    .map((match) => match[1])
    .sort()
  return (
    keys.length === SCRUBBED_ENV_KEYS.length &&
    keys.every((key, index) => key === SCRUBBED_ENV_KEYS[index])
  )
}

function unsafeCommandReaders({ path, source }: SourceFile): string[] {
  const findings: string[] = []
  const arrays = source.matchAll(/\[(?:[^\[\]]|\[[^\[\]]*\])*\]/gs)
  for (const match of arrays) {
    const argv = match[0]
    if (!/^\[\s*['"](?:\/bin\/)?ps['"]\s*,/.test(argv)) continue
    if (!/(?:command|args)=/.test(argv)) continue
    if (/['"]-?[^'"]*ww[^'"]*['"]/.test(argv)) continue
    const followingCall = source.slice(match.index, match.index + argv.length + 400)
    if (exactScrubbedEnvironment(followingCall)) continue
    const line = source.slice(0, match.index).split('\n').length
    findings.push(`${path}:${line}: ps prints command text without -ww or a scrubbed environment`)
  }
  return findings
}

test('a successful process observation outranks a raced timeout flag', () => {
  expect(
    processObservationError('example command', 20_000, {
      exitCode: 0,
      signalCode: null,
      exitedDueToTimeout: true,
      stderr: '',
    }),
  ).toBeNull()
})

test('a process signal outcome distinguishes delivery, absence, denial, and unknown errors', () => {
  expect(processSignalOutcome()).toBe('delivered')
  expect(processSignalOutcome(Object.assign(new Error('no such process'), { code: 'ESRCH' }))).toBe(
    'absent',
  )
  expect(
    processSignalOutcome(Object.assign(new Error('operation not permitted'), { code: 'EPERM' })),
  ).toBe('denied')
  expect(
    processSignalOutcome(Object.assign(new Error('invalid argument'), { code: 'EINVAL' })),
  ).toBe('unknown')
})

test('the current process is alive', () => {
  expect(pidAlive(process.pid)).toBe(true)
})

test('pid 1 exists even when the operating system denies signaling it', () => {
  expect(pidAlive(1)).toBe(true)
})

test('an absent pid is dead', () => {
  expect(pidAlive(null)).toBe(false)
  expect(pidAlive(0)).toBe(false)
})

describe('full-width ps command readers', () => {
  test('rejects inherited or partially scrubbed environments', () => {
    expect(
      unsafeCommandReaders({
        path: 'unsafe.ts',
        source: `run(['ps', '-p', String(pid), '-o', 'command='], { stdout: 'pipe' })`,
      }),
    ).toHaveLength(1)
    expect(
      unsafeCommandReaders({
        path: 'partial.ts',
        source: `run(['ps', '-axo', 'pid=,args='], { env: { PATH: '', LC_ALL: 'C' } })`,
      }),
    ).toHaveLength(1)
  })

  test('accepts unlimited width or exactly the locale-scrubbed environment', () => {
    expect(
      unsafeCommandReaders({
        path: 'wide.py',
        source: `subprocess.run(["ps", "-ww", "-axo", "pid=,args="])`,
      }),
    ).toEqual([])
    expect(
      unsafeCommandReaders({
        path: 'scrubbed.ts',
        source: `run(['ps', '-o', 'command=', '-p', String(pid)], { env: { PATH: process.env.PATH ?? '', LC_ALL: 'C', LANG: 'C' } })`,
      }),
    ).toEqual([])
  })

  test('production command readers are unlimited or environment-scrubbed', () => {
    expect(productionSources().flatMap(unsafeCommandReaders)).toEqual([])
  })
})
