export function launchdServicePath(home: string): string {
  return `/opt/homebrew/bin:/usr/local/bin:${home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
}

export function systemdServicePath(home: string): string {
  return `${home}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`
}
