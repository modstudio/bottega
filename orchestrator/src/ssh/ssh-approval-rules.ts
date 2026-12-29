// concern: map cached SSH logins to Claude permission rules
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { parseSshDestination, type SshHostMetadata } from './ssh-open-policy.ts'

function rules(command: string, target: string, copy = false): string[] {
  const endings = copy ? [target, `${target}:**`] : [target]
  return endings.flatMap((ending) =>
    [command, `${command} *`].flatMap((prefix) =>
      [ending, `${ending} *`].map((suffix) => `Bash(${prefix} ${suffix})`),
    ),
  )
}

export function sshApprovalRules(
  { hosts, managementAskLogins }: Pick<SshHostMetadata, 'hosts' | 'managementAskLogins'>,
  destination?: string,
): string[] {
  const usableAsk = hosts.flatMap(({ name, logins }) =>
    logins.flatMap(({ user, approval }, index) =>
      approval === 'ask' ? [{ name, user, isDefault: index === 0 }] : [],
    ),
  )
  const defaults = new Set(
    usableAsk.filter(({ isDefault }) => isDefault).map(({ name, user }) => `${user}@${name}`),
  )
  const connections = usableAsk
    .filter(({ name, user }) => !destination || destination === `${user}@${name}`)
    .flatMap(({ name, user, isDefault }) => loginRules(name, user, isDefault))
  const management = (managementAskLogins ?? usableAsk.map(({ name, user }) => `${user}@${name}`))
    .filter((login) => !destination || destination === login)
    .flatMap((login) => managementRules(login, defaults.has(login)))
  return [...new Set([...connections, ...management])]
}

function managementRules(login: string, isDefault: boolean): string[] {
  const destination = parseSshDestination(login, { requireUser: true })!
  const targets = isDefault ? [login, destination.name] : [login]
  return ['', '*/'].flatMap((path) => {
    const platform = `${path}${PLATFORM_SLUG} ssh`
    return [
      ...targets.flatMap((target) =>
        ['add', 'set', 'remove'].flatMap((verb) => [
          ...rules(`${platform} ${verb}`, target),
          ...rules(`${platform} ${verb}`, `--via=${target}`),
        ]),
      ),
      ...rules(`${platform} remove`, destination.name),
    ]
  })
}

function loginRules(name: string, user: string, isDefault: boolean): string[] {
  const explicit = `${user}@${name}`
  const targets = isDefault ? [explicit, name] : [explicit]
  return ['', '*/'].flatMap((path) => {
    const platform = `${path}${PLATFORM_SLUG} ssh`
    return [
      ...rules(`${path}ssh`, `-l ${user} ${name}`),
      ...rules(`${path}ssh`, `-l ${user} * ${name}`),
      ...targets.flatMap((target) => [
        ...rules(`${path}ssh`, target),
        ...rules(`${platform} open`, target),
        ...['scp', 'sftp', 'rsync'].flatMap((tool) => rules(`${path}${tool}`, target, true)),
      ]),
    ]
  })
}
