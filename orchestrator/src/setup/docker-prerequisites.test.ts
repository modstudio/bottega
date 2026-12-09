import { expect, test } from 'bun:test'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import {
  type DockerSetupFact,
  dockerPrerequisiteNotices,
  gatherDockerSetupFact,
  parseDockerOsRelease,
} from './docker-prerequisites.ts'

const ubuntu = parseDockerOsRelease(
  'ID=ubuntu\nID_LIKE="debian"\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n',
)
const debian = parseDockerOsRelease('ID=debian\nVERSION_CODENAME=bookworm\n')

function fact(overrides: Partial<DockerSetupFact> = {}): DockerSetupFact {
  return {
    engine: false,
    composePlugin: false,
    daemon: false,
    userInGroup: false,
    user: 'dev',
    osRelease: ubuntu,
    ...overrides,
  }
}

function notices(
  docker: DockerSetupFact,
  platform: NodeJS.Platform = 'linux',
  arch: NodeJS.Architecture = 'x64',
) {
  return dockerPrerequisiteNotices({
    platform,
    arch,
    docker,
    projects: ['starship'],
  })
}

test('Ubuntu and Debian install notices use Docker deb822 sources for the host architecture', () => {
  for (const [release, family] of [
    [ubuntu, 'ubuntu'],
    [debian, 'debian'],
  ] as const) {
    const missing = notices(fact({ osRelease: release }))
    expect(missing.map(({ message }) => message)).toEqual([
      expect.stringContaining('Docker Engine is missing'),
      expect.stringContaining('Compose plugin is missing'),
      expect.stringContaining('daemon is not running'),
      expect.stringContaining('not in the docker group'),
    ])
    expect(missing[0]?.fix).toContain(`https://download.docker.com/linux/${family}`)
    expect(missing[0]?.fix).toContain('Architectures: %s')
    expect(missing[0]?.fix).toContain('$(dpkg --print-architecture)')
    expect(missing[0]?.fix).toContain('docker-compose-plugin')
  }
})

test('an arm64 host receives architecture-derived commands rather than an amd64 source', () => {
  const missing = notices(fact(), 'linux', 'arm64')
  expect(missing[0]?.message).toContain('linux/arm64')
  expect(missing[0]?.fix).toContain('dpkg --print-architecture')
  expect(missing[0]?.fix).not.toContain('arch=amd64')
})

test('an installed engine with no Compose plugin requests only the plugin package', () => {
  const missing = notices(
    fact({ engine: true, daemon: true, userInGroup: true, composePlugin: false }),
  )
  expect(missing).toEqual([
    {
      message: expect.stringContaining('Compose plugin is missing'),
      fix: expect.stringContaining('apt-get install -y docker-compose-plugin'),
      blocking: false,
    },
  ])
})

test('a permission failure reports group membership without mislabeling the daemon', () => {
  const missing = notices(
    fact({ engine: true, composePlugin: true, daemon: false, userInGroup: false }),
  )
  expect(missing.map(({ message }) => message)).toEqual([
    expect.stringContaining('not in the docker group'),
  ])
  expect(missing[0]?.fix).toContain('root-equivalent')
  expect(missing[0]?.fix).toContain('log in again')
  expect(missing[0]?.fix).toContain('newgrp docker')
})

test('a stopped Linux daemon has the exact systemd root command', () => {
  const missing = notices(
    fact({ engine: true, composePlugin: true, daemon: false, userInGroup: true }),
  )
  expect(missing).toEqual([
    {
      message: expect.stringContaining('daemon is not running'),
      fix: expect.stringContaining('sudo systemctl enable --now docker'),
      blocking: false,
    },
  ])
})

test('unsupported Linux distributions point to Docker vendor installation guidance', () => {
  const missing = notices(
    fact({ osRelease: { id: 'fedora', idLike: [], versionCodename: null, ubuntuCodename: null } }),
  )
  expect(missing[0]?.fix).toContain('https://docs.docker.com/engine/install/')
  expect(missing[0]?.fix).not.toContain('apt-get')
})

test('macOS names Docker Desktop for missing runtime pieces', () => {
  const missing = notices(fact({ userInGroup: null, osRelease: null }), 'darwin', 'arm64')
  expect(missing).toHaveLength(3)
  expect(missing.every(({ fix }) => fix?.includes('Docker Desktop'))).toBe(true)
  expect(missing.some(({ fix }) => fix?.includes('mac-install'))).toBe(true)
})

test('usable Docker and projects that do not need Docker produce no notices', () => {
  const usable = fact({ engine: true, composePlugin: true, daemon: true, userInGroup: true })
  expect(notices(usable)).toEqual([])
  expect(
    dockerPrerequisiteNotices({ platform: 'linux', arch: 'x64', docker: fact(), projects: [] }),
  ).toEqual([])
})

test('Docker probes are bounded and the no-sudo proof covers every probe argv', async () => {
  const calls: string[] = []
  const gathered = await gatherDockerSetupFact(
    'linux',
    async (argv) => {
      calls.push(argv.join(' '))
      if (argv.join(' ') === 'docker info') {
        throw new BoundExceededError('docker info', 'docker-probe', 'deadline', 10_000)
      }
      return {
        exitCode: 0,
        stdout: argv[0] === 'id' ? 'dev docker\n' : '',
        stderr: '',
      }
    },
    'dev',
    ubuntu,
  )
  expect(calls.every((argv) => !argv.split(/\s+/).includes('sudo'))).toBe(true)
  expect(calls).toEqual(['docker --version', 'docker compose version', 'docker info', 'id -nG'])
  expect(gathered).toEqual(
    expect.objectContaining({
      engine: true,
      composePlugin: true,
      daemon: false,
      userInGroup: true,
    }),
  )
})

test('a failed group probe stays unknown, emits no group notice, and keeps the daemon notice', async () => {
  for (const groupFailure of ['timeout', 'nonzero'] as const) {
    const gathered = await gatherDockerSetupFact(
      'linux',
      async (argv) => {
        if (argv[0] === 'id') {
          if (groupFailure === 'timeout') {
            throw new BoundExceededError('id -nG', 'docker-probe', 'deadline', 10_000)
          }
          return { exitCode: 1, stdout: '', stderr: 'group lookup failed' }
        }
        return {
          exitCode: argv.join(' ') === 'docker info' ? 1 : 0,
          stdout: '',
          stderr: '',
        }
      },
      'dev',
      ubuntu,
    )

    expect(gathered.userInGroup).toBeNull()
    expect(notices(gathered).map(({ message }) => message)).toEqual([
      expect.stringContaining('daemon is not running'),
    ])
  }
})
