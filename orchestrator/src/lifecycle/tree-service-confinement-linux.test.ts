import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pidAlive, processStartTime } from '../../../shared/process-identity.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import { projectByName } from '../project/project-read.ts'
import { processTableSnapshot, processWorkingDirectories } from '../resources/process-inventory.ts'
import { ancestorChain } from '../resources/session-process-anchoring.ts'
import { resetSandbox } from '../sandbox/sandbox.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { createTreeServiceConfinement } from './tree-service-confinement.ts'
import {
  filterProcessClaims,
  type StartTreeServicesInput,
  startTreeServices,
  stopRecordedTreeService,
  tcpReady,
  treeServiceLogDirectory,
} from './tree-services.ts'

function reservePort() {
  return Bun.listen({ hostname: '127.0.0.1', port: 0, exclusive: true, socket: { data() {} } })
}

function serviceChildren(pgid: number) {
  const { facts, error } = processTableSnapshot()
  if (error) throw new Error(error)
  const groupPids = new Set(facts.filter((fact) => fact.pgid === pgid).map((fact) => fact.pid))
  return {
    facts,
    owned: facts.filter(
      (fact) =>
        groupPids.has(fact.pid) || ancestorChain(fact.pid, facts).some((pid) => groupPids.has(pid)),
    ),
  }
}

async function expectStopped(owned: ReturnType<typeof serviceChildren>['owned'], port: number) {
  const deadline = Date.now() + 5_000
  const survivors = () =>
    owned.filter(({ pid, startTime }) => pidAlive(pid) && processStartTime(pid) === startTime)
  while (survivors().length > 0 && Date.now() < deadline) await Bun.sleep(50)
  expect(survivors()).toEqual([])
  expect(await tcpReady(port)).toBe(false)
}

function serviceInput(
  treeRoot: string,
  script: string,
  ports: { app: number; hidden: number },
  confinement: StartTreeServicesInput['confinement'],
  lifecycle: LifecycleService,
): StartTreeServicesInput {
  return {
    treeRoot,
    treeName: 'linux-tree-service',
    services: [
      {
        name: 'app',
        run: {
          command: process.execPath,
          args: [script, String(ports.hidden), String(ports.app)],
        },
        ready: { tcp: 'app' },
        ports: ['app'],
      },
    ],
    allocations: { index: 0, ports, databases: {}, strings: {} },
    vars: {},
    environment: { [STATE_HOME_ENV]: process.env[STATE_HOME_ENV] },
    confinement,
    changeId: 'change',
    tree: { id: 'tree', machine: 'machine' },
    ownerSession: 'session',
    epoch: 1,
    destination: { destinationSpaceId: 'space' },
    lifecycle,
  }
}

function expectOwnApp(pgid: number, script: string, treeRoot: string) {
  const { facts, owned } = serviceChildren(pgid)
  const app = owned.find(({ command }) => command.startsWith(`${process.execPath} ${script} `))!
  const cwd = processWorkingDirectories()
  expect(cwd.error).toBeNull()
  expect(cwd.values.get(app.pid)).toBe(treeRoot)
  expect(app.pgid).not.toBe(pgid)
  expect(
    filterProcessClaims({
      tree: treeRoot,
      cwdByPid: cwd.values,
      processFacts: facts,
      excludedPids: new Set(),
      ownGroups: new Set([pgid]),
    }),
  ).toEqual([])
  return owned
}

test.skipIf(process.platform !== 'linux' || !Bun.which('bwrap') || !Bun.which('socat'))(
  'confined tree service exposes only its declared port and stops the sandbox (requires Linux, bwrap and socat)',
  async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'tree-service-confinement-')))
    const treeRoot = join(directory, 'tree')
    const logDirectory = treeServiceLogDirectory('linux-tree-service')
    mkdirSync(treeRoot)
    addProject('linux-tree-service', directory)
    using declared = reservePort()
    using undeclared = reservePort()
    const ports = { app: declared.port, hidden: undeclared.port }
    const script = join(treeRoot, 'two-port-app.ts')
    writeFileSync(
      script,
      `
      for (const port of Bun.argv.slice(2)) {
        Bun.serve({ hostname: '127.0.0.1', port: Number(port), fetch: () => new Response(port) })
      }
    `,
    )
    const confinement = createTreeServiceConfinement({
      runId: crypto.randomUUID(),
      worktree: treeRoot,
      agent: 'codex',
      project: projectByName('linux-tree-service')!,
      serviceAddresses: [],
      logDirectory,
    })
    let recorded: { id: string; name: string; observed: 'present'; undo: unknown } | undefined
    const lifecycle = {
      resources: async () => [],
      writeResourceIntent: async (_change: string, { undo }: { undo: unknown }) => {
        recorded = { id: 'service', name: 'app', observed: 'present', undo }
        return recorded
      },
      writeResourceObservation: async () => recorded,
    } as unknown as LifecycleService
    try {
      declared.stop(true)
      undeclared.stop(true)
      const started = await startTreeServices(
        serviceInput(treeRoot, script, ports, confinement, lifecycle),
      )
      expect(started).toEqual([{ name: 'app', status: 'started' }])
      const response = await fetch(`http://127.0.0.1:${ports.app}`, {
        signal: AbortSignal.timeout(2_000),
        keepalive: false,
      })
      expect(await response.text()).toBe(String(ports.app))
      expect(await tcpReady(ports.hidden)).toBe(false)

      const { pgid } = recorded!.undo as { pgid: number }
      const owned = expectOwnApp(pgid, script, treeRoot)

      expect(await stopRecordedTreeService(recorded!)).toEqual({ ok: true })
      await expectStopped(owned, ports.app)
    } finally {
      try {
        if (recorded) await stopRecordedTreeService(recorded)
      } finally {
        await resetSandbox()
        rmSync(directory, { recursive: true, force: true })
      }
    }
  },
  50_000,
)
