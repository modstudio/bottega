import { expect, test } from 'bun:test'
import { overridePathFindings, overridePathViolations } from './check-override-paths.ts'

const CODES = new Set(['module.passable'])
const find = (files: Record<string, string>) => overridePathFindings(files, CODES)
const commandFile = (body: string, file = 'orchestrator/src/commands/example.ts') => ({
  [file]: `import { Command } from 'commander'\nconst program = new Command()\n${body}`,
})

test('a second override flag fails and the same flag inside an allowance file passes', () => {
  const body = `program.option('--force-inject <reason>', 'x')`
  expect(find(commandFile(body)).options).toHaveLength(1)
  expect(find(commandFile(body, 'orchestrator/src/commands/removed-run-flags.ts')).options).toEqual(
    [],
  )
})

test('the o helper, hidden Option and MCP input keys are found', () => {
  const found = find({
    ...commandFile(`const x = [o('--allow-incomplete'), new Option('--bypass-x')]`),
    'orchestrator/src/mcp/example.ts': `const shape = { force_inject: z.string().optional(), reason: z.string() }`,
  })
  expect(found.options.map((finding) => finding.name).sort()).toEqual([
    '--allow-incomplete',
    '--bypass-x',
    '--force-inject',
  ])
})

test('an alias-prefixed literal and a local builder call are option definitions', () => {
  const body = `program.option('-f, --force-x <v>', 'x')\nprogram.addOption(collectedOption('--bypass-y', 'y', []))`
  expect(
    find(commandFile(body))
      .options.map((finding) => finding.name)
      .sort(),
  ).toEqual(['--bypass-y', '--force-x'])
})

test('an option literal outside the command files is not an option definition', () => {
  const files = { 'orchestrator/src/example.ts': `run('--force-x')` }
  expect(find(files).options).toEqual([])
})

test('an option reports its own line inside a chain', () => {
  const body = `program\n  .command('migrate')\n  .option('--force-x <v>', 'x')`
  expect(find(commandFile(body)).options[0]?.line).toBe(5)
})

test('MCP input keys are found under ask and the tracker mcp file', () => {
  const shape = `const shape = { force_inject: z.string() }`
  const found = find({ 'orchestrator/src/ask/a.ts': shape, 'hub/src/mcp.ts': shape })
  expect(found.options).toHaveLength(2)
})

test('a plain --force and attribution flags pass', () => {
  const body = `program.option('--force', 'x').option('--from-operator').option('--operator <n>')`
  expect(find(commandFile(body)).options).toEqual([])
})

test('an allowance file still fails on a second override command', () => {
  const body = `program.command('override')`
  expect(
    find(commandFile(body, 'orchestrator/src/commands/removed-run-flags.ts')).options,
  ).toHaveLength(1)
})

test('a second override command fails outside the override entry', () => {
  const body = `program.command('override')`
  expect(find(commandFile(body)).options).toHaveLength(1)
  expect(find(commandFile(body, 'orchestrator/src/commands/override.ts')).options).toEqual([])
  expect(
    find(commandFile(body, 'orchestrator/src/commands/removed-pr-commands.ts')).options,
  ).toEqual([])
})

test('a passable code needs the override remedy', () => {
  const build = (call: string) =>
    find({
      'orchestrator/src/example.ts': `import { refusal } from '../../shared/refusal.ts'\n${call}`,
    }).remedies
  expect(build(`refusal('module.passable', 'no remedy')`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', 'fix the line')`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', [remedy])`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', overrideRemedy('module.passable'))`)).toEqual([])
  expect(
    build(`refusal('module.passable', 'with', refusalPass().remedy('module.passable'))`),
  ).toEqual([])
  expect(build(`refusal('module.other', 'not passable')`)).toEqual([])
})

test('the ratchet refuses a rise and an unrecorded fall', () => {
  const findings = find(commandFile(`program.option('--force-x')`))
  expect(overridePathViolations(findings, { count: 1 })).toEqual([])
  expect(overridePathViolations(findings, { count: 0 })).toEqual([
    'override path count rose from 0 to 1; the baseline may only fall',
  ])
  expect(overridePathViolations(findings, { count: 2 })).toEqual([
    'override path baseline may only shrink; lower count in scripts/quality/override-paths.json from 2 to 1',
  ])
})

test('the removed forceInject identifier is found in production and allowed in the removed-flag registry', () => {
  const body = `export const input = { forceInject: 'x' }`
  expect(find({ 'orchestrator/src/doc/example.ts': body }).options).toHaveLength(1)
  expect(find({ 'orchestrator/src/commands/removed-bypass-flags.ts': body }).options).toEqual([])
  expect(find({ 'orchestrator/src/doc/example.test.ts': body }).options).toEqual([])
})
