import type { PrivateSocketBinding } from './dodo-private-invocation.ts'

export type DodoServiceBinding = PrivateSocketBinding & { commerceUid: number }

export function checkDistinctServices(binding: DodoServiceBinding) {
  const { commerceUid, expectedVerifierUid, callerGid, launcherUid } = binding
  if (process.platform !== 'linux' || ![commerceUid, expectedVerifierUid, callerGid].every(id => Number.isSafeInteger(id) && id > 0) ||
      commerceUid === expectedVerifierUid || [commerceUid, expectedVerifierUid].includes(launcherUid)) {
    throw new Error('Invalid service identity')
  }
}

export function checkServiceIdentity(binding: DodoServiceBinding, role: 'commerce' | 'verifier') {
  checkDistinctServices(binding)
  const { commerceUid, expectedVerifierUid, callerGid } = binding
  if (process.getuid!() !== (role === 'commerce' ? commerceUid : expectedVerifierUid) ||
      process.getgroups!().some(gid => gid !== process.getgid!()) ||
      (role === 'commerce') !== (process.getgid!() === callerGid)) {
    throw new Error('Invalid service identity')
  }
}
