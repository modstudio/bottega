export function launchdServicePath(home: string): string {
  return `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${home}/.local/bin`
}

export function systemdServicePath(home: string): string {
  return `/usr/bin:/bin:/usr/sbin:/sbin:${home}/.local/bin`
}
