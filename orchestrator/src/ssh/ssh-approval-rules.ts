// concern: map cached SSH logins to Claude permission rules
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { OpenHost } from './ssh-open-policy.ts'

function rules(command: string, target: string, copy = false): string[] {
  const endings = copy ? [target, `${target}:**`] : [target]
  return endings.flatMap((ending) =>
    [command, `${command} *`].flatMap((prefix) =>
      [ending, `${ending} *`].map((suffix) => `Bash(${prefix} ${suffix})`),
    ),
  )
}

export function sshApprovalRules(hosts: readonly OpenHost[], destination?: string): string[] {
  const result = new Set<string>()
  for (const { name, logins } of hosts) {
    for (const [index, login] of logins.entries()) {
      const explicit = `${login.user}@${name}`
      if (login.approval !== 'ask' || (destination !== undefined && destination !== explicit))
        continue
      for (const rule of loginRules(name, login.user, index === 0)) result.add(rule)
    }
  }
  return [...result]
}

function loginRules(name: string, user: string, isDefault: boolean): string[] {
  const explicit = `${user}@${name}`
  const targets = isDefault ? [explicit, name] : [explicit]
  return ['', '*/'].flatMap((path) => {
    const platform = `${path}${PLATFORM_SLUG} ssh`
    return [
      ...rules(`${path}ssh`, `-l ${user} ${name}`),
      ...rules(`${path}ssh`, `-l ${user} * ${name}`),
      ...rules(`${platform} set`, explicit),
      ...rules(`${platform} remove`, name),
      ...rules(`${platform} remove`, explicit),
      ...targets.flatMap((target) => [
        ...rules(`${path}ssh`, target),
        ...rules(`${platform} open`, target),
        ...['scp', 'sftp', 'rsync'].flatMap((tool) => rules(`${path}${tool}`, target, true)),
      ]),
    ]
  })
}
