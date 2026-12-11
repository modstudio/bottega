import { describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RUNTIME_ASSETS, registerEmbeddedAssets } from '../../../shared/embedded-assets.ts'
import { resolveInstallationPaths } from '../../../shared/install-root.ts'
import { renderLaunchAgentTemplate } from '../../../shared/launch-agent-render.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { COLLECT_SCHEDULE_LABEL, LAUNCHD_TEMPLATE_PATHS } from '../../../shared/schedule-policy.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { renderMaintenanceSchedule } from '../setup/setup-schedule-policy.ts'
import { scheduleConcernDirectory } from '../setup/setup-schedule-runtime.ts'
import {
  currentRenderValues,
  decideLaunchAgentDoctor,
  installedDefinitionObservations,
  launchAgentComparisonAvailability,
  launchAgentDefinitionSource,
  launchAgentDoctorReport,
  launchAgentOwningRoot,
  scheduleLine,
  schedulesFailed,
} from './launch-agent-doctor.ts'

const owners = [
  { label: 'com.user.skipped', command: 'ops/install.sh' },
  { label: 'com.user.loaded', command: 'hub/bin/install-launchd.sh' },
  { label: 'com.user.unloaded', command: 'ops/install.sh' },
]
const skipReasons = {
  'com.user.skipped': 'configuration is absent',
  'com.user.loaded': null,
  'com.user.unloaded': null,
}

test('installed definition comparison resolves the hosted URL from machine config', () => {
  const root = mkdtempSync(join(tmpdir(), 'launch-agent-doctor-machine-config-'))
  const previousConfigHome = process.env.BOTTEGA_CONFIG_HOME
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
  const label = 'com.user.machine-config-hosted-url'
  const target = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
  const originalExistsSync = fs.existsSync
  const originalReadFileSync = fs.readFileSync
  const exists = spyOn(fs, 'existsSync').mockImplementation((path) =>
    String(path) === target ? true : originalExistsSync(path),
  )
  const read = spyOn(fs, 'readFileSync').mockImplementation(((path, ...args: unknown[]) =>
    String(path) === target
      ? 'https://hub.example.test'
      : originalReadFileSync(path, ...(args as [BufferEncoding]))) as typeof fs.readFileSync)
  try {
    process.env.BOTTEGA_CONFIG_HOME = root
    delete process.env.BOTTEGA_HOSTED_URL
    setMachineValue('hub.url', '  https://hub.example.test  ')

    expect(
      installedDefinitionObservations(
        [{ label, command: 'ops/install.sh', template: '__HUB_HOSTED_URL__' }],
        'distribution',
      )[label]?.comparison,
    ).toEqual({ kind: 'compared', plistMatches: true })
  } finally {
    read.mockRestore()
    exists.mockRestore()
    if (previousConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
    else process.env.BOTTEGA_CONFIG_HOME = previousConfigHome
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
    rmSync(root, { recursive: true, force: true })
  }
})

describe('launch agent doctor decision', () => {
  test('distribution rendering shares the setup ops concern and preserves the hub concern', () => {
    const repositoryRoot = join(import.meta.dir, '..', '..', '..')
    const stateRoot = mkdtempSync(join(tmpdir(), 'doctor-runtime-ops-'))
    const environment = { [STATE_HOME_ENV]: stateRoot }
    try {
      registerEmbeddedAssets({
        assets: Object.fromEntries(
          RUNTIME_ASSETS.map((asset) => [
            asset.packagePath,
            readFileSync(join(repositoryRoot, asset.packagePath), 'utf8'),
          ]),
        ),
        files: {},
        manifest: {
          name: PLATFORM_NAME,
          version: '1.2.3',
          built: '2026-12-10T00:00:00.000Z',
          commit: 'abcdef1234567890',
        },
      })
      const templatePath = LAUNCHD_TEMPLATE_PATHS['com.user.docker-prune']
      const template = readFileSync(join(repositoryRoot, templatePath), 'utf8')
      const owner = {
        label: 'com.user.docker-prune',
        command: 'ops/install.sh',
        templatePath,
      }
      const doctorValues = currentRenderValues(owner, repositoryRoot, 0, '', '', environment)
      const setupRendered = renderMaintenanceSchedule(template, {
        bottegaBin: doctorValues.__BOTTEGA_BIN__,
        platformSlug: doctorValues.__PLATFORM_SLUG__,
        installationRoot: doctorValues.__INSTALL_ROOT__,
        concernDirectory: scheduleConcernDirectory(environment),
        home: doctorValues.__HOME__,
        stateHomeEnvironment: doctorValues.__STATE_HOME_ENV__,
        stateHome: doctorValues.__STATE_HOME__,
        hostedUrl: doctorValues.__HUB_HOSTED_URL__,
        spareStartHour: Number(doctorValues.__SPARE_START_HOUR__),
        spareStartMinute: Number(doctorValues.__SPARE_START_MINUTE__),
        flyctl: doctorValues.__FLYCTL__,
        recordTunnelApp: doctorValues.__RECORD_TUNNEL_APP__,
        recordTunnelLocalPort: Number(doctorValues.__RECORD_TUNNEL_LOCAL_PORT__),
        recordTunnelRemotePort: Number(doctorValues.__RECORD_TUNNEL_REMOTE_PORT__),
      })
      expect(renderLaunchAgentTemplate(template, doctorValues)).toBe(setupRendered)

      const hubValues = currentRenderValues(
        {
          label: COLLECT_SCHEDULE_LABEL,
          command: 'hub/bin/install-launchd.sh',
          templatePath: LAUNCHD_TEMPLATE_PATHS[COLLECT_SCHEDULE_LABEL],
        },
        repositoryRoot,
        0,
        '',
        '',
        environment,
      )
      expect(hubValues.__CONCERN__).toBe(
        resolveInstallationPaths(repositoryRoot, environment).hubAssets,
      )
    } finally {
      registerEmbeddedAssets(null)
      rmSync(stateRoot, { recursive: true, force: true })
    }
  })

  test('a checkout linked worktree renders definitions for its owning main checkout', () => {
    expect(
      launchAgentOwningRoot({
        installationKind: 'checkout',
        runningRoot: '/projects/platform/.claude/worktrees/DEV-2103',
        discoveredMainCheckout: '/projects/platform',
      }),
    ).toBe('/projects/platform')
    expect(
      launchAgentDefinitionSource({
        installationKind: 'checkout',
        runningRoot: '/projects/platform/.claude/worktrees/DEV-2103',
        discoveredMainCheckout: '/projects/platform',
        templatePath: 'ops/launchd/com.user.example.plist.template',
      }),
    ).toEqual({
      root: '/projects/platform',
      templatePath: '/projects/platform/ops/launchd/com.user.example.plist.template',
    })
  })

  test('reads and reports no launch-agent facts on Linux', async () => {
    let reads = 0
    expect(
      await launchAgentDoctorReport(
        'linux',
        async () => {
          reads += 1
          return owners
        },
        'checkout',
        'full',
      ),
    ).toEqual({ lines: [], failed: false })
    expect(reads).toBe(0)
  })

  test('reports skips and unloaded findings while omitting loaded agents', () => {
    expect(
      decideLaunchAgentDoctor({
        owners,
        installationKind: 'checkout',
        machineLevel: 'full',
        skipReasons,
        loadObservation: { kind: 'available', loadedLabels: new Set(['com.user.loaded']) },
        lastRuns: {},
      }),
    ).toEqual({
      skipped: [{ label: 'com.user.skipped', reason: 'configuration is absent' }],
      findings: [{ label: 'com.user.unloaded', command: 'ops/install.sh' }],
      informational: [],
      definitionFindings: [],
      definitionUnverified: [],
      schedules: [],
      launchctlUnavailable: null,
    })
  })

  test('a distribution reports checkout-only installers without a nonexistent remedy', () => {
    expect(
      decideLaunchAgentDoctor({
        owners,
        installationKind: 'distribution',
        machineLevel: 'full',
        skipReasons,
        loadObservation: { kind: 'available', loadedLabels: new Set(['com.user.loaded']) },
        lastRuns: {},
      }),
    ).toEqual({
      skipped: [{ label: 'com.user.skipped', reason: 'configuration is absent' }],
      findings: [],
      informational: [{ label: 'com.user.unloaded', reason: 'not installed by a release install' }],
      definitionFindings: [],
      definitionUnverified: [],
      schedules: [],
      launchctlUnavailable: null,
    })
  })

  test('an unreadable installation identity reports checkout-only installers as informational', () => {
    expect(
      decideLaunchAgentDoctor({
        owners,
        installationKind: null,
        machineLevel: 'full',
        skipReasons,
        loadObservation: { kind: 'available', loadedLabels: new Set(['com.user.loaded']) },
        lastRuns: {},
      }),
    ).toEqual({
      skipped: [{ label: 'com.user.skipped', reason: 'configuration is absent' }],
      findings: [],
      informational: [{ label: 'com.user.unloaded', reason: 'not installed by a release install' }],
      definitionFindings: [],
      definitionUnverified: [],
      schedules: [],
      launchctlUnavailable: null,
    })
  })

  test('reports unavailable load checks without treating unloaded agents as findings', () => {
    for (const reason of ['launchctl missing', 'gui domain unreachable'] as const) {
      expect(
        decideLaunchAgentDoctor({
          owners,
          installationKind: 'checkout',
          machineLevel: 'full',
          skipReasons,
          loadObservation: { kind: 'unavailable', reason },
          lastRuns: {},
        }),
      ).toEqual({
        skipped: [{ label: 'com.user.skipped', reason: 'configuration is absent' }],
        findings: [],
        informational: [],
        definitionFindings: [],
        definitionUnverified: [],
        schedules: [],
        launchctlUnavailable: reason,
      })
    }
  })

  test('worker schedules refuse by install kind while record and skipped schedules inform', () => {
    const scheduleOwners = [
      { label: 'com.user.orch-sweep', command: 'ops/install.sh' },
      { label: 'com.user.orch-record-sync', command: 'ops/install.sh' },
    ]
    for (const [installationKind, remedy] of [
      ['distribution', `${PLATFORM_SLUG} machine setup apply`],
      ['checkout', 'ops/install.sh'],
    ] as const) {
      const decision = decideLaunchAgentDoctor({
        owners: scheduleOwners,
        installationKind,
        machineLevel: 'full',
        skipReasons: {
          'com.user.orch-sweep': null,
          'com.user.orch-record-sync': 'env files are absent',
        },
        loadObservation: { kind: 'available', loadedLabels: new Set() },
        lastRuns: { 'com.user.orch-sweep': '11/3/2026, 9:15:00 AM EST' },
      })
      expect(decision.schedules).toEqual([
        {
          label: 'com.user.orch-sweep',
          loaded: false,
          lastRun: '11/3/2026, 9:15:00 AM EST',
          skipReason: null,
          remedy,
        },
        {
          label: 'com.user.orch-record-sync',
          loaded: false,
          lastRun: 'never',
          skipReason: 'env files are absent',
          remedy: null,
        },
      ])
      expect(schedulesFailed(decision)).toBe(true)
      expect(decision.schedules.map(scheduleLine)).toEqual([
        `  com.user.orch-sweep NOT LOADED — last run 11/3/2026, 9:15:00 AM EST; run ${remedy}`,
        '  com.user.orch-record-sync NOT LOADED — last run never; skipped — env files are absent',
      ])
    }

    const unavailable = decideLaunchAgentDoctor({
      owners: scheduleOwners,
      installationKind: 'distribution',
      machineLevel: 'full',
      skipReasons: {},
      loadObservation: { kind: 'unavailable', reason: 'launchctl missing' },
      lastRuns: {},
    })
    expect(schedulesFailed(unavailable)).toBe(false)
    expect(scheduleLine(unavailable.schedules[0]!)).toBe(
      '  com.user.orch-sweep LOAD UNAVAILABLE — last run never',
    )

    const record = decideLaunchAgentDoctor({
      owners: scheduleOwners,
      installationKind: 'distribution',
      machineLevel: 'record',
      skipReasons: {},
      loadObservation: { kind: 'available', loadedLabels: new Set() },
      lastRuns: {},
    })
    expect(record.schedules.every((schedule) => schedule.remedy === null)).toBe(true)
    expect(schedulesFailed(record)).toBe(false)
  })

  test('checkout schedule remedies name each label own installer', () => {
    const decision = decideLaunchAgentDoctor({
      owners: [
        { label: 'com.user.orch-sweep', command: 'ops/install.sh' },
        { label: 'com.user.hub-collect', command: 'hub/bin/install-launchd.sh' },
      ],
      installationKind: 'checkout',
      machineLevel: 'full',
      skipReasons: {},
      loadObservation: { kind: 'available', loadedLabels: new Set() },
      lastRuns: {},
    })
    expect(decision.schedules.map(({ label, remedy }) => ({ label, remedy }))).toEqual([
      { label: 'com.user.orch-sweep', remedy: 'ops/install.sh' },
      { label: 'com.user.hub-collect', remedy: 'hub/bin/install-launchd.sh' },
    ])
  })

  test('flags a missing program and a drifted installed definition with owning remedies', () => {
    const definitionOwners = [
      { label: 'com.user.ops', command: 'ops/install.sh' },
      { label: 'com.user.hub', command: 'hub/bin/install-launchd.sh' },
    ]
    const decision = decideLaunchAgentDoctor({
      owners: definitionOwners,
      installationKind: 'checkout',
      machineLevel: 'full',
      skipReasons: {},
      loadObservation: {
        kind: 'available',
        loadedLabels: new Set(definitionOwners.map(({ label }) => label)),
      },
      lastRuns: {},
      definitions: {
        'com.user.ops': {
          programPath: '/missing/program',
          programExists: false,
          comparison: { kind: 'compared', plistMatches: true },
        },
        'com.user.hub': {
          programPath: '/usr/bin/true',
          programExists: true,
          comparison: { kind: 'compared', plistMatches: false },
        },
      },
    })

    expect(decision.definitionFindings).toEqual([
      {
        label: 'com.user.ops',
        reason: 'program missing',
        detail: '/missing/program',
        command: 'ops/install.sh',
      },
      {
        label: 'com.user.hub',
        reason: 'definition drifted',
        detail: 'installed plist differs from the current template',
        command: 'hub/bin/install-launchd.sh',
      },
    ])
  })

  test('missing installer inputs and malformed spare time make only affected definitions unverified', () => {
    expect(
      launchAgentComparisonAvailability({
        template: '__FLYCTL__ __HUB_HOSTED_URL__',
        flyctl: null,
        hostedUrl: undefined,
        spareStartTime: '22:00',
      }),
    ).toEqual({
      kind: 'unavailable',
      detail: 'flyctl is not installed; machine config hub.url does not resolve',
      command: null,
    })
    expect(
      launchAgentComparisonAvailability({
        template: '__SPARE_START_HOUR__:__SPARE_START_MINUTE__',
        flyctl: '/usr/local/bin/flyctl',
        hostedUrl: 'https://hub.example.test',
        spareStartTime: '5pm',
      }),
    ).toEqual({
      kind: 'unavailable',
      detail: "spare.start_time is not HH:MM (got '5pm')",
      command: `${PLATFORM_SLUG} machine config set spare.start_time HH:MM`,
    })
    expect(
      launchAgentComparisonAvailability({
        template: '<plist/>',
        flyctl: null,
        hostedUrl: undefined,
        spareStartTime: '5pm',
      }),
    ).toEqual({ kind: 'available', spareStartMinutes: 0 })
  })

  test('an unavailable definition comparison is informational and does not become drift', () => {
    const decision = decideLaunchAgentDoctor({
      owners: [{ label: 'com.user.spare', command: 'ops/install.sh' }],
      installationKind: 'checkout',
      machineLevel: 'full',
      skipReasons: {},
      loadObservation: { kind: 'available', loadedLabels: new Set(['com.user.spare']) },
      lastRuns: {},
      definitions: {
        'com.user.spare': {
          programPath: '/usr/bin/true',
          programExists: true,
          comparison: {
            kind: 'unavailable',
            detail: "spare.start_time is not HH:MM (got '5pm')",
            command: `${PLATFORM_SLUG} machine config set spare.start_time HH:MM`,
          },
        },
      },
    })
    expect(decision.definitionFindings).toEqual([])
    expect(decision.definitionUnverified).toEqual([
      {
        label: 'com.user.spare',
        detail: "spare.start_time is not HH:MM (got '5pm')",
        command: `${PLATFORM_SLUG} machine config set spare.start_time HH:MM`,
      },
    ])
  })
})
