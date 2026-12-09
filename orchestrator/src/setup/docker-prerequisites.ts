// concern: setup-docker-prerequisites
/** Probes Docker without privilege and decides which manual prerequisite notices setup needs. */
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { type BoundedResult, startBounded } from '../../../shared/bounded-process.ts'
import type { SetupNotice } from './setup-engine.ts'

export type DockerOsRelease = {
  id: string | null
  idLike: string[]
  versionCodename: string | null
  ubuntuCodename: string | null
}

export type DockerSetupFact = {
  engine: boolean
  composePlugin: boolean
  daemon: boolean
  userInGroup: boolean | null
  user: string
  osRelease: DockerOsRelease | null
}

export type DockerProbeRunner = (argv: readonly string[]) => Promise<BoundedResult>

function unquoteOsReleaseValue(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export function parseDockerOsRelease(contents: string): DockerOsRelease {
  const values = new Map<string, string>()
  for (const line of contents.split('\n')) {
    const match = line.match(/^([A-Z_]+)=(.*)$/)
    if (match?.[1] && match[2] !== undefined) values.set(match[1], unquoteOsReleaseValue(match[2]))
  }
  return {
    id: values.get('ID')?.toLowerCase() ?? null,
    idLike: (values.get('ID_LIKE') ?? '').toLowerCase().split(/\s+/).filter(Boolean),
    versionCodename: values.get('VERSION_CODENAME') ?? null,
    ubuntuCodename: values.get('UBUNTU_CODENAME') ?? null,
  }
}

function readDockerOsRelease(): DockerOsRelease | null {
  try {
    return parseDockerOsRelease(readFileSync('/etc/os-release', 'utf8'))
  } catch {
    return null
  }
}

async function probe(
  runner: DockerProbeRunner,
  argv: readonly string[],
): Promise<BoundedResult | null> {
  try {
    return await runner(argv)
  } catch {
    return null
  }
}

const defaultDockerProbeRunner: DockerProbeRunner = (argv) =>
  startBounded(argv, { budget: 'docker-probe' })

/** Gather four independent, bounded observations; a failed or timed-out probe becomes unavailable. */
export async function gatherDockerSetupFact(
  platform: NodeJS.Platform = process.platform,
  runner: DockerProbeRunner = defaultDockerProbeRunner,
  username: string = userInfo().username,
  osRelease: DockerOsRelease | null = platform === 'linux' ? readDockerOsRelease() : null,
): Promise<DockerSetupFact> {
  const [engine, composePlugin, daemon, groups] = await Promise.all([
    probe(runner, ['docker', '--version']),
    probe(runner, ['docker', 'compose', 'version']),
    probe(runner, ['docker', 'info']),
    platform === 'linux' ? probe(runner, ['id', '-nG']) : Promise.resolve(null),
  ])
  return {
    engine: engine?.exitCode === 0,
    composePlugin: composePlugin?.exitCode === 0,
    daemon: daemon?.exitCode === 0,
    userInGroup:
      platform === 'linux'
        ? groups?.exitCode === 0 && groups.stdout.split(/\s+/).includes('docker')
        : null,
    user: username,
    osRelease,
  }
}

type DockerNoticeInput = {
  platform: NodeJS.Platform
  arch: NodeJS.Architecture
  docker: DockerSetupFact
  projects: string[]
}

function linuxFamily(release: DockerOsRelease | null): 'ubuntu' | 'debian' | null {
  if (release?.id === 'ubuntu') return 'ubuntu'
  if (release?.id === 'debian') return 'debian'
  if (release?.idLike.includes('ubuntu')) return 'ubuntu'
  if (release?.idLike.includes('debian')) return 'debian'
  return null
}

function dockerInstallFix(family: 'ubuntu' | 'debian'): string {
  const suite =
    family === 'ubuntu' ? '$' + '{UBUNTU_CODENAME:-$VERSION_CODENAME}' : '$VERSION_CODENAME'
  return [
    'sudo apt-get update',
    'sudo apt-get install -y ca-certificates curl',
    'sudo install -m 0755 -d /etc/apt/keyrings',
    `sudo curl -fsSL https://download.docker.com/linux/${family}/gpg -o /etc/apt/keyrings/docker.asc`,
    'sudo chmod a+r /etc/apt/keyrings/docker.asc',
    '. /etc/os-release',
    `docker_codename="${suite}"`,
    `printf 'Types: deb\\nURIs: https://download.docker.com/linux/${family}\\nSuites: %s\\nComponents: stable\\nArchitectures: %s\\nSigned-By: /etc/apt/keyrings/docker.asc\\n' "$docker_codename" "$(dpkg --print-architecture)" | sudo tee /etc/apt/sources.list.d/docker.sources >/dev/null`,
    'sudo apt-get update',
    'sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin',
    'rerun bottega machine setup plan',
  ].join('\n')
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function manualInstallFix(platform: NodeJS.Platform, family: 'ubuntu' | 'debian' | null): string {
  if (platform === 'darwin') {
    return 'Install Docker Desktop from https://docs.docker.com/desktop/setup/install/mac-install/, start it, then rerun bottega machine setup plan'
  }
  if (platform === 'linux' && family) return dockerInstallFix(family)
  return 'Install Docker Engine and the Compose plugin for this distribution from https://docs.docker.com/engine/install/, then rerun bottega machine setup plan'
}

/** Return one non-blocking notice for each unavailable Docker prerequisite. */
export function dockerPrerequisiteNotices(input: DockerNoticeInput): SetupNotice[] {
  if (input.projects.length === 0) return []
  const { docker, platform, arch } = input
  if (
    docker.engine &&
    docker.composePlugin &&
    docker.daemon &&
    (platform !== 'linux' || docker.userInGroup === true)
  ) {
    return []
  }
  const projects = input.projects.join(', ')
  const neededBy = `needed by Docker-run project(s) ${projects}`
  const family = platform === 'linux' ? linuxFamily(docker.osRelease) : null
  const installFix = manualInstallFix(platform, family)
  const notices: SetupNotice[] = []
  if (!docker.engine) {
    notices.push({
      message: `Docker Engine is missing on ${platform}/${arch}; ${neededBy}`,
      fix: installFix,
      blocking: false,
    })
  }
  if (!docker.composePlugin) {
    notices.push({
      message: `the Docker Compose plugin is missing on ${platform}/${arch}; ${neededBy}`,
      fix:
        platform === 'linux' && family && docker.engine
          ? 'sudo apt-get update\nsudo apt-get install -y docker-compose-plugin\nrerun bottega machine setup plan'
          : installFix,
      blocking: false,
    })
  }
  if (!docker.daemon && (platform !== 'linux' || docker.engine === false || docker.userInGroup)) {
    notices.push({
      message: `the Docker daemon is not running; ${neededBy}`,
      fix:
        platform === 'darwin'
          ? 'Start Docker Desktop, then rerun bottega machine setup plan'
          : platform === 'linux'
            ? 'sudo systemctl enable --now docker\nrerun bottega machine setup plan'
            : installFix,
      blocking: false,
    })
  }
  if (platform === 'linux' && docker.userInGroup === false) {
    notices.push({
      message: `${docker.user} is not in the docker group; ${neededBy}`,
      fix: `The docker group is root-equivalent. Run sudo usermod -aG docker ${shellQuote(docker.user)}, then log in again (or run newgrp docker) before rerunning bottega machine setup plan`,
      blocking: false,
    })
  }
  return notices
}
