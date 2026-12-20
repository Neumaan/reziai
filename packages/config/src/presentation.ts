import { z } from 'zod'
import { componentVersion } from './versions.ts'

const hexColor = z.string().length(7).regex(/^#[0-9a-fA-F]{6}$/)
const mutedText = '#5C687A'
const white = '#FFFFFF'

function luminance(color: string) {
  const [red, green, blue] = [1, 3, 5].map((offset) => {
    const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrast(first: string, second: string) {
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

export const brandSchema = z.strictObject({
  '--rs-brand-canvas': hexColor,
  '--rs-brand-primary': hexColor,
  '--rs-brand-accent': hexColor,
  '--rs-brand-highlight': hexColor,
}).refine((brand) => {
  const canvas = brand['--rs-brand-canvas']
  const primary = brand['--rs-brand-primary']
  // These text pairs also cover the primary-colored focus on canvas and white.
  return contrast(primary, canvas) >= 4.5 && contrast(primary, white) >= 4.5 && contrast(mutedText, canvas) >= 4.5
})

export const presentationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: componentVersion,
  brand: brandSchema,
})

export type Presentation = z.output<typeof presentationSchema>

export const foundationPresentation = presentationSchema.parse({
  schemaVersion: 1,
  version: 'presentation.1',
  brand: {
    '--rs-brand-canvas': '#FFFEFB',
    '--rs-brand-primary': '#002350',
    '--rs-brand-accent': '#DE3546',
    '--rs-brand-highlight': '#F2C65F',
  },
})
Object.freeze(foundationPresentation.brand)
Object.freeze(foundationPresentation)

export function presentationStyle(presentation: Presentation) {
  return { ...presentation.brand, '--rs-text-muted': mutedText }
}
