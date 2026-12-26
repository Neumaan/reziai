import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { readServerAuthDeployment } from '@resume-studio/config/deployment'
import { verificationRuntimeContext, verificationRuntimeFixture } from '@resume-studio/config/runtime'
import { fixtureBindings } from '../../auth/tests/fixtures.ts'
import { eligibilityPolicyFixture, eligibilityQualificationsFixture } from '../../config/tests/eligibility-fixture.ts'
import { legalPolicyFixture, legalQualificationFixture } from '../../config/tests/legal-fixture.ts'
import { privacyPolicyFixture, privacyQualificationFixture } from '../../config/tests/privacy-fixture.ts'
import type { connectDatabase } from '../src/client.ts'
import type { IdentityContext } from '../src/identity.ts'
import { createPublicationGovernance } from '../src/governance.ts'
import { bindGovernanceLogin } from './governance-command-fixture.ts'

type Database = ReturnType<typeof connectDatabase>['db']

export async function bootstrapCommerceDevelopment(
  db: Database, bootstrapDb: Database, login: string,
  { deploymentId, ownerId, suffix, credentialJson, context }: {
    deploymentId: string; ownerId: string; suffix: string; credentialJson: string; context: IdentityContext
  },
) {
  const devCredentials = readCommerceCredentials({ APP_ENVIRONMENT: 'development', COMMERCE_CREDENTIALS_JSON: credentialJson })
  const deploymentDev = readServerAuthDeployment({ ...fixtureBindings, APP_ENVIRONMENT: 'development' })!
  const devRuntimeContext = verificationRuntimeContext(deploymentDev)
  const devBinding = {
    environment: 'development' as const, issuer: deploymentDev.issuer, deploymentId: deploymentId,
    commerceCredentials: devCredentials,
    runtimeContext: { ...devRuntimeContext, supportedCapabilities: [...devRuntimeContext.supportedCapabilities,
      'commerce.seller-routes' as const, 'commerce.offers' as const] },
  }
  const devLegal = legalPolicyFixture('development')
  const devEligibility = eligibilityPolicyFixture('development')
  const devPrivacy = privacyPolicyFixture('development')
  const devBaseRuntime = verificationRuntimeFixture('development')
  const devGovernancePolicy = {
    schemaVersion: 1, environment: 'development', version: 'governance.1', ownerRoles: ['founder'],
    roles: [{ id: 'founder', kind: 'founder', permissions: [
      { action: 'governance.policy.change' }, { action: 'governance.history.read' },
    { action: 'commerce.seller.transition', section: 'commerce' },
      ...['commerce', 'presentation'].flatMap((section) => ['settings.validate', 'settings.publish', 'settings.rollback',
        'settings.history.read'].map((action) => ({ action, section }))),
    ] }],
  }
  const devEvidence = [
    { ...devRuntimeContext.qualifications![0], source: 'local-publication' },
    ...eligibilityQualificationsFixture('development', 'local-publication'),
    legalQualificationFixture('development', devLegal, { source: 'local-publication' }),
    { ...privacyQualificationFixture('development'), source: 'local-publication' },
  ]
  for (const row of devEvidence) {
    await db.execute(sql`insert into identity_qualifications (environment, deployment_id, id, evidence)
      values ('development', ${deploymentId}, ${row.id}, ${JSON.stringify(row)}::jsonb)`)
  }
  const devFounderRef = `founder-dev-${suffix}`
  await db.execute(sql`insert into governance_founder_eligibility (environment, deployment_id, account_id, reference)
    values ('development', ${deploymentId}, ${ownerId}, ${devFounderRef})`)
  const devPlan = {
    environment: 'development' as const, deploymentId: deploymentId, ownerId: ownerId, requestId: randomUUID(),
    expectedActivePublication: null, reason: 'Pass lifecycle development bootstrap',
    runtime: { ...devBaseRuntime, policies: {
      ...devBaseRuntime.policies, governance: devGovernancePolicy, legal: devLegal, eligibility: devEligibility,
      privacy: devPrivacy,
    } },
    grants: [{ accountId: ownerId, roleId: 'founder', founderEvidence: devFounderRef }],
  }
  await db.execute(sql`insert into config_bootstrap_approvals
    (environment, deployment_id, request_id, reference, approver_id, executor, expires_at, plan)
    values ('development', ${deploymentId}, ${devPlan.requestId}, ${devPlan.requestId}, ${ownerId}, 'fixture',
      now() + interval '10 minutes', ${JSON.stringify(devPlan)}::jsonb)`)
  await bindGovernanceLogin(db, login, 'resume_governance_bootstrap', devBinding)
  await createPublicationGovernance(bootstrapDb, devBinding).bootstrap(context, devPlan)
  return { binding: devBinding, deployment: deploymentDev, runtime: devBaseRuntime }
}
