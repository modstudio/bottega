// concern: released record client contract SSH samples
/** Keeps the signed SSH host sample beside its three client method arguments. */

export const SSH_HOST_RECORD_SAMPLE_NAMES = [
  'listSshHosts',
  'removeSshHost',
  'writeSshHost',
] as const

export function sshHostRecordSampleArguments(id: string, keyId: string, platformSlug: string) {
  return {
    listSshHosts: () => [],
    removeSshHost: () => [id, id],
    writeSshHost: () => [
      {
        id,
        spaceId: id,
        machineId: null,
        name: 'sample',
        addresses: [],
        logins: [
          {
            kind: platformSlug,
            user: 'sample',
            default: true,
            allowedMachineIds: 'all',
            approval: 'none',
          },
        ],
        sshPublicKey: 'ssh-ed25519 QUFBQQ== sample',
        hostKey: 'ssh-ed25519 QkJCQg== sample',
        tunnelPublicKeys: [],
        wakeProvider: null,
        signer: keyId,
        signedAt: 1,
        signature: Buffer.alloc(64).toString('base64url'),
      },
    ],
  }
}
