// concern: setup-docker-prerequisites
/** Probes Docker without privilege and decides which manual prerequisite notices setup needs. */
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { type BoundedResult, startBounded } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { DOCKER_EXECUTABLE } from '../resources/docker-executable.ts'

const DOCKER_GROUP = DOCKER_EXECUTABLE

/** A non-blocking setup notice; structurally a setup-engine SetupNotice, declared here so this module imports nothing from it. */
export type DockerSetupNotice = { message: string; fix: string; blocking: false }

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
    probe(runner, [DOCKER_EXECUTABLE, '--version']),
    probe(runner, [DOCKER_EXECUTABLE, 'compose', 'version']),
    probe(runner, [DOCKER_EXECUTABLE, 'info']),
    platform === 'linux' ? probe(runner, ['id', '-nG']) : Promise.resolve(null),
  ])
  return {
    engine: engine?.exitCode === 0,
    composePlugin: composePlugin?.exitCode === 0,
    daemon: daemon?.exitCode === 0,
    userInGroup:
      platform === 'linux'
        ? groups?.exitCode === 0 && groups.stdout.split(/\s+/).includes(DOCKER_GROUP)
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
    `rerun ${PLATFORM_SLUG} machine setup plan`,
  ].join('\n')
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

function manualInstallFix(platform: NodeJS.Platform, family: 'ubuntu' | 'debian' | null): string {
  if (platform === 'darwin') {
    return `Install Docker Desktop from https://docs.docker.com/desktop/setup/install/mac-install/, start it, then rerun ${PLATFORM_SLUG} machine setup plan`
  }
  if (platform === 'linux' && family) return dockerInstallFix(family)
  return `Install Docker Engine and the Compose plugin for this distribution from https://docs.docker.com/engine/install/, then rerun ${PLATFORM_SLUG} machine setup plan`
}

type DockerNoticeContext = DockerNoticeInput & {
  family: 'ubuntu' | 'debian' | null
  installFix: string
  neededBy: string
}

function engineNotice(context: DockerNoticeContext): DockerSetupNotice | null {
  if (context.docker.engine) return null
  return {
    message: `Docker Engine is missing on ${context.platform}/${context.arch}; ${context.neededBy}`,
    fix: context.installFix,
    blocking: false,
  }
}

function composeNotice(context: DockerNoticeContext): DockerSetupNotice | null {
  if (context.docker.composePlugin) return null
  return {
    message: `the Docker Compose plugin is missing on ${context.platform}/${context.arch}; ${context.neededBy}`,
    fix:
      context.platform === 'linux' && context.family && context.docker.engine
        ? `sudo apt-get update\nsudo apt-get install -y docker-compose-plugin\nrerun ${PLATFORM_SLUG} machine setup plan`
        : context.installFix,
    blocking: false,
  }
}

function daemonNotice(context: DockerNoticeContext): DockerSetupNotice | null {
  const permissionFailure =
    context.platform === 'linux' && context.docker.engine && !context.docker.userInGroup
  if (context.docker.daemon || permissionFailure) return null
  return {
    message: `the Docker daemon is not running; ${context.neededBy}`,
    fix:
      context.platform === 'darwin'
        ? `Start Docker Desktop, then rerun ${PLATFORM_SLUG} machine setup plan`
        : context.platform === 'linux'
          ? `sudo systemctl enable --now docker\nrerun ${PLATFORM_SLUG} machine setup plan`
          : context.installFix,
    blocking: false,
  }
}

function groupNotice(context: DockerNoticeContext): DockerSetupNotice | null {
  if (context.platform !== 'linux' || context.docker.userInGroup !== false) return null
  return {
    message: `${context.docker.user} is not in the docker group; ${context.neededBy}`,
    fix: `The docker group is root-equivalent. Run sudo usermod -aG docker ${shellQuote(context.docker.user)}, then log in again (or run newgrp docker) before rerunning ${PLATFORM_SLUG} machine setup plan`,
    blocking: false,
  }
}

/** Return one non-blocking notice for each unavailable Docker prerequisite. */
export function dockerPrerequisiteNotices(input: DockerNoticeInput): DockerSetupNotice[] {
  if (input.projects.length === 0) return []
  const { docker, platform } = input
  if (
    docker.engine &&
    docker.composePlugin &&
    docker.daemon &&
    (platform !== 'linux' || docker.userInGroup === true)
  ) {
    return []
  }
  const family = platform === 'linux' ? linuxFamily(docker.osRelease) : null
  const context: DockerNoticeContext = {
    ...input,
    family,
    installFix: manualInstallFix(platform, family),
    neededBy: `needed by Docker-run project(s) ${input.projects.join(', ')}`,
  }
  return [
    engineNotice(context),
    composeNotice(context),
    daemonNotice(context),
    groupNotice(context),
  ].filter((notice): notice is DockerSetupNotice => notice !== null)
}
