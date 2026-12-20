import { z } from 'zod'

export const componentVersion = z.string().max(64).regex(/^[a-z0-9][a-z0-9.-]{0,63}$/)
