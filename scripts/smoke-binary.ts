import { Database } from 'bun:sqlite'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { hostedApiFetch } from '../shared/bounded-fetch.ts'
import { startBounded } from '../shared/bounded-process.ts'
import { MCP_SERVER_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../shared/brand.ts'
import { newRecordId } from '../shared/record-id.ts'
import { BOTTEGA_ENTRY_PROTOCOL } from '../shared/self-spawn.ts'
import { buildHostBinary } from './build-binary.ts'
import { FAKE_HARNESS_SCRIPT } from './fake-harness.ts'
import { run, stripInheritedOverrides } from './release-support.ts'
import {
  SMOKE_RECORD_SPACE,
  SMOKE_RECORD_TOKEN,
  SMOKE_TASK_KEY,
  SMOKE_TASK_PREFIX,
  serveSmokeRecord,
} from './smoke-record.ts'

const scratch = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-smoke-`))
let recordApiUrl: string | undefined
let securityBin: string | undefined
let harnessBin: string | undefined
let mcpRecord: string | undefined
let mcpState: string | undefined
let recordApiEnabled = false

function smokeEnvironment(stateHome: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    XDG_CONFIG_HOME: join(stateHome, 'config'),
    ...(securityBin
      ? {
          PATH: [harnessBin, securityBin, '/usr/bin', '/bin'].filter(Boolean).join(':'),
        }
      : {}),
    ...(mcpRecord ? { SMOKE_MCP_RECORD: mcpRecord } : {}),
    ...(mcpState ? { SMOKE_MCP_STATE: mcpState } : {}),
  }
  stripInheritedOverrides(env)
  env.BOTTEGA_STATE_HOME = stateHome
  env.CLAUDE_CODE_SESSION_ID = 'DEV-997-binary-smoke'
  env.BOTTEGA_EMBED_URL = 'http://127.0.0.1:1/v1/embeddings'
  env.BOTTEGA_RERANK_URL = 'http://127.0.0.1:1/v1/rerank'
  env.BOTTEGA_RECORD_API_URL = recordApiEnabled ? recordApiUrl : undefined
  if (recordApiEnabled) env.BOTTEGA_KEYSTORE = 'file'
  delete env.BOTTEGA_HOSTED_URL
  delete env.BOTTEGA_HUB_DB
  return env
}

async function smoke(
  executable: string,
  args: string[],
  stateHome: string,
  expectedOutput?: string,
  expectedExit = 0,
  cwd?: string,
): Promise<string> {
  const rendered = [executable, ...args].join(' ')
  const child = await startBounded([executable, ...args], {
    budget: 'self-cli',
    cwd,
    env: smokeEnvironment(stateHome),
  })
  const { stdout, stderr, exitCode } = child
  console.log(`$ ${rendered}`)
  if (stdout.trim()) console.log(stdout.trim())
  if (stderr.trim()) console.error(stderr.trim())
  console.log(`exit ${exitCode}`)
  if (exitCode !== expectedExit) {
    throw new Error(`${rendered} exited ${exitCode}, expected ${expectedExit}`)
  }
  const output = `${stdout}\n${stderr}`
  if (expectedOutput && !output.includes(expectedOutput)) {
    throw new Error(`${rendered} output did not include ${JSON.stringify(expectedOutput)}`)
  }
  return stdout
}

async function freePort(): Promise<number> {
  const reservation = createServer()
  await new Promise<void>((resolve, reject) => {
    reservation.once('error', reject)
    reservation.listen(0, '127.0.0.1', resolve)
  })
  const address = reservation.address()
  const port = typeof address === 'object' && address !== null ? address.port : undefined
  await new Promise<void>((resolve, reject) =>
    reservation.close((error) => (error ? reject(error) : resolve())),
  )
  if (port === undefined) throw new Error('could not reserve a smoke-test port')
  return port
}

async function smokeDashboard(executable: string, stateHome: string): Promise<void> {
  const port = await freePort()
  const args = ['dashboard', 'start', '--port', String(port)]
  const rendered = [executable, ...args].join(' ')
  const child = Bun.spawn([executable, ...args], {
    env: smokeEnvironment(stateHome),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  try {
    let response: Response | undefined
    let failure: unknown
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        response = await hostedApiFetch(`http://127.0.0.1:${port}/`)
        break
      } catch (error) {
        failure = error
        await Bun.sleep(50)
      }
    }
    if (!response) throw new Error(`${rendered} did not accept requests: ${String(failure)}`)
    const html = await response.text()
    if (response.status !== 200 || !/<[^>]+id=["']root["']/.test(html)) {
      throw new Error(`${rendered} returned ${response.status} without the app root element`)
    }
    const assetPath = html.match(/<script[^>]+src=["']([^"']+-[^"'/]+\.js)["']/)?.[1]
    if (!assetPath) throw new Error(`${rendered} index did not name a hashed JavaScript asset`)
    const asset = await hostedApiFetch(new URL(assetPath, `http://127.0.0.1:${port}/`))
    const contentType = asset.headers.get('content-type') ?? ''
    if (asset.status !== 200 || !contentType.includes('javascript')) {
      throw new Error(
        `${rendered} asset ${assetPath} returned ${asset.status} with ${JSON.stringify(contentType)}`,
      )
    }
    console.log(`$ ${rendered}`)
    console.log(`GET / ${response.status}; GET ${assetPath} ${asset.status} ${contentType}`)
    await smoke(executable, ['dashboard', 'stop', '--port', String(port)], stateHome)
    const exitCode = await Promise.race([
      child.exited,
      Bun.sleep(5_000).then(() => {
        throw new Error(`${rendered} did not exit after serve-stop`)
      }),
    ])
    if (exitCode !== 0) throw new Error(`${rendered} exited ${exitCode}, expected 0`)
    console.log(`server exit ${exitCode}`)
  } finally {
    child.kill()
    const [serverStdout, serverStderr] = await Promise.all([stdout, stderr])
    if (serverStdout.trim()) console.log(serverStdout.trim())
    if (serverStderr.trim()) console.error(serverStderr.trim())
  }
}

let recordApi: ReturnType<typeof Bun.serve> | null = null
try {
  const output = join(scratch, 'bin')
  const stateHome = join(scratch, 'state')
  securityBin = join(scratch, 'security-bin')
  mkdirSync(securityBin)
  const security = join(securityBin, 'security')
  writeFileSync(security, `#!/bin/sh\nprintf '%s' '${SMOKE_RECORD_TOKEN}'\n`)
  chmodSync(security, 0o755)
  harnessBin = join(scratch, 'harness-bin')
  mcpState = join(scratch, 'mcp-state')
  mcpRecord = join(scratch, 'mcp-argv.log')
  mkdirSync(harnessBin)
  mkdirSync(mcpState)
  const fakeHarness = FAKE_HARNESS_SCRIPT
  for (const harness of ['claude', 'codex']) {
    const executable = join(harnessBin, harness)
    writeFileSync(executable, fakeHarness)
    chmodSync(executable, 0o755)
  }
  recordApi = serveSmokeRecord('127.0.0.1', 'binary-smoke').server
  recordApiUrl = `http://127.0.0.1:${recordApi.port}`
  const binary = await buildHostBinary('v0.1.0', output)
  console.log(`binary size ${statSync(binary).size} bytes`)
  await smoke(binary, ['--version'], stateHome)
  await smoke(binary, ['--help'], stateHome)
  await smoke(
    binary,
    [...BOTTEGA_ENTRY_PROTOCOL['schema-check'].compiledArguments],
    stateHome,
    'strict schema ok',
  )
  if (existsSync(stateHome))
    throw new Error('help, version, and schema-check commands created the state directory')
  await smoke(binary, ['agent', 'jobs'], stateHome, 'implement')
  const agentList = await smoke(binary, ['agent', 'list'], stateHome)
  for (const builtIn of ['codex', 'grok']) {
    if (!agentList.split('\n').some((line) => line.startsWith(`${builtIn} `))) {
      throw new Error(`${PLATFORM_SLUG} agent list did not show built-in agent ${builtIn}`)
    }
  }
  await smoke(binary, ['task', 'list'], stateHome)
  if (!existsSync(join(stateHome, 'orchestrator', 'orchestrator.db'))) {
    throw new Error(`${PLATFORM_SLUG} agent jobs did not create the orchestrator store`)
  }
  if (!existsSync(join(stateHome, 'hub', 'hub.db'))) {
    throw new Error(`${PLATFORM_SLUG} task list did not create the hub store`)
  }
  await smoke(
    binary,
    [
      'task',
      'new',
      '--project',
      'tasks',
      '--title',
      'smoke',
      '--body',
      '## Objective\n\nSmoke.\n\n## Acceptance criteria\n\n- [ ] Listed.',
    ],
    stateHome,
    'TASK-1',
  )
  await smoke(binary, ['task', 'list', '--project', 'tasks'], stateHome, 'TASK-1')
  const sessionDirectory = join(stateHome, 'record')
  mkdirSync(sessionDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(sessionDirectory, 'session'), SMOKE_RECORD_TOKEN, { mode: 0o600 })
  recordApiEnabled = true
  const setupFacts = JSON.parse(
    await smoke(binary, ['machine', 'setup', 'facts', '--json'], stateHome),
  ) as { os?: unknown }
  if (!setupFacts.os)
    throw new Error(`${PLATFORM_SLUG} machine setup facts --json returned no os field`)
  const setupRepository = join(scratch, 'setup-repository')
  mkdirSync(setupRepository)
  writeFileSync(join(setupRepository, 'README.md'), 'setup binary smoke\n')
  await run(['git', 'init', '--initial-branch=main'], setupRepository)
  await run(['git', 'config', 'user.email', 'smoke@example.invalid'], setupRepository)
  await run(['git', 'config', 'user.name', 'Binary Smoke'], setupRepository)
  await run(['git', 'add', 'README.md'], setupRepository)
  await run(['git', 'commit', '-m', 'DEV-1015 setup smoke fixture'], setupRepository)
  const setupPlan = JSON.parse(
    await smoke(binary, ['machine', 'setup', 'plan', '--in', setupRepository, '--json'], stateHome),
  ) as { diff?: { kind?: string }[] }
  if (setupPlan.diff?.filter((action) => action.kind === 'add').length !== 1) {
    throw new Error(`${PLATFORM_SLUG} machine setup plan did not return exactly one add proposal`)
  }
  await smoke(binary, ['machine', 'setup', 'apply', '--in', setupRepository, '--yes'], stateHome)
  const mcpInvocations = readFileSync(mcpRecord, 'utf8').split('\n')
  const addInvocations = mcpInvocations.filter((line) => line.includes('\tmcp\tadd\t'))
  if (
    !addInvocations.some(
      (line) => line.startsWith('claude\t') && line.includes(`\t${MCP_SERVER_NAME}\t`),
    )
  ) {
    throw new Error(
      `${PLATFORM_SLUG} machine setup apply did not register ${MCP_SERVER_NAME} with Claude`,
    )
  }
  if (
    !addInvocations.some(
      (line) => line.startsWith('codex\t') && line.includes(`\t${MCP_SERVER_NAME}\t`),
    )
  ) {
    throw new Error(
      `${PLATFORM_SLUG} machine setup apply did not register ${MCP_SERVER_NAME} with Codex`,
    )
  }
  if (
    !addInvocations.some(
      (line) => line.startsWith('codex\t') && line.includes(`\t${WORKER_MCP_SERVER_NAME}\t`),
    )
  ) {
    throw new Error(
      `${PLATFORM_SLUG} machine setup apply did not register bottega-ask (${WORKER_MCP_SERVER_NAME}) with Codex`,
    )
  }
  if (!addInvocations.every((line) => line.includes(`\t${realpathSync(binary)}\t`))) {
    throw new Error(
      `${PLATFORM_SLUG} machine setup apply did not register the compiled binary command`,
    )
  }
  const setupProjects = JSON.parse(
    await smoke(binary, ['project', 'list', '--json'], stateHome),
  ) as { path?: string; settings?: { keyPrefixes?: string[] } }[]
  const setupProject = setupProjects.find(
    (project) => project.path === realpathSync(setupRepository),
  )
  if (!setupProject?.settings?.keyPrefixes?.length) {
    throw new Error(`${PLATFORM_SLUG} machine setup apply did not register a key prefix`)
  }
  const secondSetupPlan = JSON.parse(
    await smoke(binary, ['machine', 'setup', 'plan', '--in', setupRepository, '--json'], stateHome),
  ) as { questions?: unknown[] }
  if (secondSetupPlan.questions?.length !== 0) {
    throw new Error(
      `second ${PLATFORM_SLUG} machine setup plan returned questions for a configured project`,
    )
  }
  const secondSetup = JSON.parse(
    await smoke(
      binary,
      ['machine', 'setup', 'apply', '--in', setupRepository, '--yes', '--json'],
      stateHome,
    ),
  ) as { actions?: { status?: string }[] }
  if (
    !secondSetup.actions?.length ||
    secondSetup.actions.some((action) => action.status !== 'unchanged')
  ) {
    throw new Error(`second ${PLATFORM_SLUG} machine setup apply did not report unchanged`)
  }
  recordApiEnabled = false
  const orchestrator = new Database(join(stateHome, 'orchestrator', 'orchestrator.db'), {
    readonly: true,
  })
  try {
    const seen = orchestrator
      .query('SELECT 1 FROM session_seen WHERE session_id = ?')
      .get('DEV-997-binary-smoke')
    if (!seen) throw new Error(`${PLATFORM_SLUG} agent jobs did not stamp the invoking session`)
  } finally {
    orchestrator.close()
  }
  recordApiEnabled = true
  await smoke(binary, ['record', 'pull', '--only', 'runs'], stateHome, 'collected in')
  recordApiEnabled = false
  await smoke(
    binary,
    ['machine', 'reclaim', 'fixture-questions', '--dry-run'],
    stateHome,
    'no orphan fixture questions found',
  )
  await smoke(
    binary,
    ['doc', 'search', 'compiled-child-smoke'],
    stateHome,
    'embedding endpoint could not be established',
    1,
  )
  await smoke(
    binary,
    [...BOTTEGA_ENTRY_PROTOCOL['run-exec'].compiledArguments],
    stateHome,
    '/$bunfs/root/',
    1,
  )
  const probeRepository = join(scratch, 'probe-repository')
  mkdirSync(probeRepository)
  writeFileSync(join(probeRepository, 'README.md'), 'binary sandbox smoke\n')
  writeFileSync(join(probeRepository, 'fixture.sh'), '# shell fixture\n')
  writeFileSync(join(probeRepository, 'fixture.php'), '<?php\n// php fixture\n')
  writeFileSync(join(probeRepository, 'fixture.py'), '# python fixture\n')
  writeFileSync(join(probeRepository, 'fixture.ts'), '// TypeScript fixture\n')
  await run(['git', 'init', '--initial-branch=main'], probeRepository)
  await run(['git', 'config', 'user.email', 'smoke@example.invalid'], probeRepository)
  await run(['git', 'config', 'user.name', 'Binary Smoke'], probeRepository)
  await run(
    ['git', 'add', 'README.md', 'fixture.sh', 'fixture.php', 'fixture.py', 'fixture.ts'],
    probeRepository,
  )
  await run(['git', 'commit', '-m', 'DEV-997 binary smoke fixture'], probeRepository)
  const smokeStore = new Database(join(stateHome, 'orchestrator', 'orchestrator.db'))
  try {
    smokeStore
      .query(
        'INSERT INTO project (record_id, name, path, stack, canon, settings) VALUES (?, ?, ?, ?, 0, ?)',
      )
      .run(
        newRecordId(),
        'binary-smoke',
        realpathSync(probeRepository),
        'fixture',
        JSON.stringify({ trunk: 'main', keyPrefixes: [SMOKE_TASK_PREFIX] }),
      )
    const codexCaps = JSON.parse(
      (smokeStore.query('SELECT caps FROM agent WHERE name = ?').get('codex') as { caps: string })
        .caps,
    ) as Record<string, unknown>
    smokeStore
      .query('UPDATE agent SET caps = ?, probed_at = ?, probe_result = ? WHERE name = ?')
      .run(
        JSON.stringify({ ...codexCaps, replyFile: true }),
        new Date().toISOString(),
        '{"ok":true,"source":"compiled binary smoke fixture"}',
        'codex',
      )
  } finally {
    smokeStore.close()
  }
  await smoke(
    binary,
    ['gate', 'check', 'comments', '--project', 'binary-smoke', '--report'],
    stateHome,
  )
  await smoke(
    binary,
    ['workflow', 'probe', '--', 'git', 'status', '--short'],
    stateHome,
    undefined,
    0,
    probeRepository,
  )
  recordApiEnabled = true
  await smoke(binary, ['project', 'set', 'binary-smoke', '--space', SMOKE_RECORD_SPACE], stateHome)
  await smoke(
    binary,
    [
      'run',
      'start',
      'implement',
      '--key',
      SMOKE_TASK_KEY,
      '--agent',
      'codex',
      '--base',
      'main',
      '--follow',
      '--cwd',
      probeRepository,
      'Make the binary smoke fixture commit.',
    ],
    stateHome,
    undefined,
    0,
    probeRepository,
  )
  recordApiEnabled = false
  const writingWorktree = readFileSync(join(mcpState, 'writing-worktree'), 'utf8').trim()
  const writingHooks = resolve(readFileSync(join(mcpState, 'writing-hooks'), 'utf8').trim())
  if (writingHooks.startsWith(`${resolve(writingWorktree)}/`)) {
    throw new Error(`shared ref guard was installed inside writing worktree ${writingWorktree}`)
  }
  const writingBranch = readFileSync(join(mcpState, 'writing-branch'), 'utf8').trim()
  const guardedSubject = await run(
    ['git', 'log', '-1', '--format=%s', writingBranch],
    probeRepository,
  )
  if (guardedSubject !== 'DEV-1091 guarded binary smoke') {
    throw new Error(`guarded binary commit was not created: ${guardedSubject}`)
  }
  const extractedRuntime = join(stateHome, 'runtime', '0.1.0', 'sandbox-runtime')
  if (!existsSync(extractedRuntime)) {
    throw new Error(`sandbox workflow probe did not extract ${extractedRuntime}`)
  }
  console.log(`sandboxed workflow probe extracted ${extractedRuntime}`)
  await smokeDashboard(binary, stateHome)
} finally {
  recordApi?.stop(true)
  rmSync(scratch, { recursive: true, force: true })
}
