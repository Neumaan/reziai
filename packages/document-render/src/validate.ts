import {
  assertRendererSafeSettings, deepFreeze, renderInputsSchema, snapshotForValidation,
  type EditorPolicy, type EffectiveRenderSettings, type RenderInputs,
} from '@resume-studio/config/editor-policy'

// RS-009 E5 (#264) — the pure, fail-closed validate-and-snapshot boundary for
// versioned render inputs. This is the ONE record authority shared by every
// renderer entry in this package and by any future server-side delivery path
// (RS-017): a caller hands over an untrusted value, and receives a frozen,
// standalone-validated `RenderInputs` record that downstream rendering can
// consume without re-trusting the caller's object.
//
// The order is the security property (snapshot BEFORE validation): the value
// is captured once into a private bounded snapshot (#264), the snapshot is
// schema-parsed (shape, version, representation-level geometry and numeric
// safety — the same guarantees standalone evidence enforced in E1), the parsed
// settings are asserted against the consumed policy (catalog, bounds,
// complete unique section order), and the validated record is deep-frozen.
// A stateful getter, a Proxy trap or a mutating impostor can never make the
// validated values differ from the recorded ones, and invalid input is
// rejected BEFORE any renderer invocation or byte generation — never
// normalized into a "close enough" record.
export function validateRenderInputs(value: unknown, policy: EditorPolicy): RenderInputs {
  const snapshot = snapshotForValidation(value)
  const parsed = renderInputsSchema.parse(snapshot)
  // Evidence integrity: the record claims the policy version whose catalog,
  // bounds and geometry actually validated it. A record stamped with a
  // different version string misrepresents its own evidence and is rejected
  // rather than re-stamped (the boundary validates, never normalizes).
  if (parsed.policyVersion !== policy.version) {
    throw new RangeError(`Invalid render inputs: the record's policy version ${parsed.policyVersion} does not match the consumed policy ${policy.version}`)
  }
  assertRendererSafeSettings(parsed.settings as EffectiveRenderSettings, policy)
  return deepFreeze(parsed)
}
