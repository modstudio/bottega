// concern: machine-trust
/** Renders the machine trust command result. */

export function machineTrustLines(added: number, keyId: string): string[] {
  return [...(added === 0 ? ['already trusted'] : []), keyId]
}
