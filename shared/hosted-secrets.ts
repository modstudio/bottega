export type HostedSecretErrorReason =
  | 'machine-key-missing'
  | 'missing-wrap'
  | 'untrusted-sender'
  | 'authentication-failed'
  | 'hosted-failure'

export class HostedSecretError extends Error {
  readonly secretName: string
  readonly reason: HostedSecretErrorReason
  constructor(secretName: string, reason: HostedSecretErrorReason, cause?: unknown) {
    super(
      `hosted secret ${secretName} refused: ${reason}${cause instanceof Error ? `; ${cause.message}` : ''}`,
      { cause },
    )
    this.name = 'HostedSecretError'
    this.secretName = secretName
    this.reason = reason
  }
}
