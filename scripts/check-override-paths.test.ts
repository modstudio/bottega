import { expect, test } from 'bun:test'
import { overridePathFindings, overridePathViolations } from './check-override-paths.ts'

const POLICY = 'orchestrator/src/refusal-override/refusal-override-policy.ts'
const policy = {
  [POLICY]: `const NON_HOOK_PASSABLE_CODES = ['module.passable'] as const`,
}
const commandFile = (body: string, file = 'orchestrator/src/commands/example.ts') => ({
  ...policy,
  [file]: `import { Command } from 'commander'\nconst program = new Command()\n${body}`,
})

test('a second override flag fails and the same flag inside an allowance file passes', () => {
  const body = `program.option('--force-inject <reason>', 'x')`
  expect(overridePathFindings(commandFile(body)).options).toHaveLength(1)
  expect(
    overridePathFindings(commandFile(body, 'orchestrator/src/commands/removed-run-flags.ts'))
      .options,
  ).toEqual([])
})

test('the o helper, hidden Option and MCP input keys are found', () => {
  const found = overridePathFindings({
    ...commandFile(`const x = [o('--allow-incomplete'), new Option('--bypass-x')]`),
    'orchestrator/src/mcp/example.ts': `const shape = { force_inject: z.string().optional(), reason: z.string() }`,
  })
  expect(found.options.map((finding) => finding.name).sort()).toEqual([
    '--allow-incomplete',
    '--bypass-x',
    '--force-inject',
  ])
})

test('a plain --force and attribution flags pass', () => {
  const body = `program.option('--force', 'x').option('--from-operator').option('--operator <n>')`
  expect(overridePathFindings(commandFile(body)).options).toEqual([])
})

test('a second override command fails outside the override entry', () => {
  const body = `program.command('override')`
  expect(overridePathFindings(commandFile(body)).options).toHaveLength(1)
  expect(
    overridePathFindings(commandFile(body, 'orchestrator/src/commands/override.ts')).options,
  ).toEqual([])
})

test('a passable code needs a remedy argument', () => {
  const build = (call: string) =>
    overridePathFindings({
      ...policy,
      'orchestrator/src/example.ts': `import { refusal } from '../../shared/refusal.ts'\n${call}`,
    }).remedies
  expect(build(`refusal('module.passable', 'no remedy')`)).toHaveLength(1)
  expect(build(`refusal('module.passable', 'with', [remedy])`)).toEqual([])
  expect(build(`refusal('module.other', 'not passable')`)).toEqual([])
})

test('the ratchet refuses a rise and an unrecorded fall', () => {
  const findings = overridePathFindings(commandFile(`program.option('--force-x')`))
  expect(overridePathViolations(findings, { count: 1 })).toEqual([])
  expect(overridePathViolations(findings, { count: 0 })).toEqual([
    'override path count rose from 0 to 1; the baseline may only fall',
  ])
  expect(overridePathViolations(findings, { count: 2 })).toEqual([
    'override path baseline may only shrink; lower count in scripts/quality/override-paths.json from 2 to 1',
  ])
})
