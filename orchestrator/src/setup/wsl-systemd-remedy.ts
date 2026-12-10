// concern: wsl-systemd-remedy
/** Decides whether setup must name the WSL systemd enablement steps. */

import { readFileSync } from 'node:fs'

export function procVersion(): string | null {
  if (process.platform !== 'linux') return null
  try {
    return readFileSync('/proc/version', 'utf8')
  } catch {
    return null
  }
}

export function isWslProcVersion(procVersion: string | null): boolean {
  return /microsoft|wsl/i.test(procVersion ?? '')
}

export function wslSystemdSteps(): string {
  return 'systemd requires WSL 2; add [boot] with systemd=true to /etc/wsl.conf, run wsl.exe --shutdown from Windows, reopen the distribution, then rerun setup'
}

export function wslSystemdRemedy(facts: {
  os: { wsl: boolean }
  scheduleManager: boolean | null
}): string | null {
  return facts.os.wsl && facts.scheduleManager === false ? wslSystemdSteps() : null
}
