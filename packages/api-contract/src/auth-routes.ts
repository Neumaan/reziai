import { oc } from '@orpc/contract'
import { routes } from '@resume-studio/config/routes'
import { sessionResult, setupInput, verifiedAccount } from './auth.ts'

export const authContract = {
  session: oc.route({ method: 'GET', path: routes.authSession }).output(sessionResult),
  account: oc.route({ method: 'POST', path: routes.authAccount }).input(setupInput).output(verifiedAccount),
}
