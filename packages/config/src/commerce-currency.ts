import { z } from 'zod'

const currencies = new Set(Intl.supportedValuesOf('currency'))
export const commerceCurrency = z.string().refine((value) => currencies.has(value), 'Expected a supported ISO 4217 currency')
