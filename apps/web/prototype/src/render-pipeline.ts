import {
  applyFitScale, renderInputsFor,
  type EffectiveRenderSettings, type EditorPolicy, type RenderInputs,
} from '@resume-studio/config/editor-policy'

// The authoritative rendering pipeline shared by the browser preview, the
// download path and the deterministic PDF suite. Effective settings are
// resolved and validated by the caller BEFORE rendering begins; this module
// only applies the policy's fit ladder and records the exact effective inputs
// of the selected output. The generator is injectable so tests can execute
// the real PDF pipeline or capture/fail individual attempts.

export type AdaptiveFitOutcome<T> = {
  output: T
  settings: EffectiveRenderSettings
  fitScale: number
  pages: number
  inputs: RenderInputs
}

/**
 * Run one rendering attempt per policy fit rung until the output fits one
 * page (when `onePage`) or the ladder is exhausted, and return the selected
 * attempt together with its versioned render-input record. The recorded
 * `inputs` are built from the exact settings passed to the selected
 * generation attempt — the record can never disagree with the generated
 * bytes, because it is derived from the same authoritative settings object
 * rather than normalized after generation.
 */
export async function renderWithAdaptiveFit<T extends { pages: number }>(options: {
  base: EffectiveRenderSettings
  policy: EditorPolicy
  onePage: boolean
  generate: (settings: EffectiveRenderSettings) => Promise<T>
  isCurrent?: () => boolean
}): Promise<AdaptiveFitOutcome<T>> {
  const { base, policy, onePage, generate, isCurrent = () => true } = options
  const scales = onePage ? policy.onePageFit.scaleLadder : [1]
  for (const [index, scale] of scales.entries()) {
    if (!isCurrent()) throw new Error('Preview superseded')
    const settings = applyFitScale(base, scale, policy)
    const output = await generate(settings)
    if (output.pages === 1 || index === scales.length - 1) {
      return { output, settings, fitScale: scale, pages: output.pages, inputs: renderInputsFor(settings, policy) }
    }
  }
  throw new Error('No render attempt completed')
}
