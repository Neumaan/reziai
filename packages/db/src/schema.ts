import { deploymentEnvironments } from '@resume-studio/config/deployment'
import { sql } from 'drizzle-orm'
import {
  bigint, boolean, char, check, customType, foreignKey, index, integer, jsonb, pgEnum, pgSchema, pgTable, primaryKey, text,
  timestamp, unique, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core'
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core'

export const accountState = pgEnum('account_state', ['active', 'blocked', 'deletion_pending', 'erased'])

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  state: accountState('state').notNull().default('active'),
  market: text('market'),
  adultAttestedAt: timestamp('adult_attested_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('accounts_pending_deletion_idx').on(table.updatedAt).where(sql`${table.state} = 'deletion_pending'`),
  check('accounts_deletion_state_check', sql`
    (${table.deletedAt} is null or ${table.state} in ('deletion_pending', 'erased')) and
    (${table.state} <> 'erased' or ${table.deletedAt} is not null)
  `),
])

export const authIdentities = pgTable('auth_identities', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  provider: text('provider').notNull(),
  issuer: text('issuer').notNull(),
  subject: text('subject').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  unique('auth_identities_provider_issuer_subject_key').on(table.provider, table.issuer, table.subject),
  index('auth_identities_account_idx').on(table.accountId),
])

export const governanceEnvironment = pgEnum('governance_environment', deploymentEnvironments)

const governanceAccess = pgSchema('governance_access')
const pgName = customType<{ data: string }>({ dataType: () => 'name' })

export const governanceCommandLogins = governanceAccess.table('command_logins', {
  loginName: pgName('login_name').primaryKey(),
  environment: governanceEnvironment('environment').notNull(),
  deploymentId: text('deployment_id').notNull(),
  commandRole: text('command_role').notNull(),
  issuer: text('issuer').notNull(),
}, (table) => [
  check('command_logins_environment_check', sql`${table.environment} IN ('test', 'development')`),
  check('command_logins_deployment_id_check', sql`${table.deploymentId} ~ '^[a-z0-9][a-z0-9.-]{1,63}$'`),
  check('command_logins_command_role_check', sql`${table.commandRole} IN (
    'resume_governance_publish', 'resume_governance_authority', 'resume_governance_bootstrap'
  )`),
  check('command_logins_issuer_check', sql`length(${table.issuer}) > 0`),
])

export const privilegedRoleAssignments = pgTable('privileged_role_assignments', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  roleId: text('role_id').notNull(),
  roleKind: text('role_kind', { enum: ['founder', 'operator'] }).notNull(),
  grantedBy: uuid('granted_by').notNull().references(() => accounts.id),
  grantedAt: timestamp('granted_at', { withTimezone: true }).notNull().defaultNow(),
  revokedBy: uuid('revoked_by').references(() => accounts.id),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('privileged_roles_one_active').on(table.environment, table.accountId, table.roleId)
    .where(sql`${table.revokedAt} is null`),
  index('privileged_roles_environment_history').on(table.environment, table.roleId),
  index('privileged_roles_account_idx').on(table.accountId),
  check('privileged_roles_known_kind', sql`${table.roleKind} in ('founder', 'operator')`),
  check('privileged_roles_revocation_pair', sql`(${table.revokedAt} is null) = (${table.revokedBy} is null)`),
])

export const releaseOwnerDesignations = pgTable('release_owner_designations', {
  environment: governanceEnvironment('environment').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  version: integer('version').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [check('release_owner_positive_version', sql`${table.version} > 0`)])

export const operatorActions = pgTable('operator_actions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  actorId: uuid('actor_id').notNull().references(() => accounts.id),
  actionKind: text('action_kind').notNull(),
  targetId: uuid('target_id').notNull(),
  requestId: uuid('request_id').notNull(),
  requestDigest: text('request_digest').notNull(),
  reason: text('reason').notNull(),
  changeSummary: jsonb('change_summary').notNull(),
  resultCode: text('result_code').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('operator_action_id_per_environment').on(table.environment, table.id),
  unique('operator_actions_request').on(table.environment, table.actorId, table.actionKind, table.requestId),
  uniqueIndex('operator_actions_single_bootstrap').on(table.environment).where(sql`${table.actionKind} = 'bootstrap'`),
  index('operator_actions_history').on(table.environment, table.occurredAt, table.id),
  index('operator_actions_actor_idx').on(table.actorId),
])

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const publicationEnvironment = () => governanceEnvironment('environment').notNull()

export const settingsVersions = pgTable('settings_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  settings: jsonb('settings').notNull(),
  createdBy: uuid('created_by').notNull().references(() => accounts.id),
  createdAt: createdAt(),
  supersedesId: uuid('supersedes_id'),
}, (table) => [
  unique('settings_version_per_environment').on(table.environment, table.version),
  unique('settings_id_per_environment').on(table.environment, table.id),
  foreignKey({ name: 'settings_supersedes', columns: [table.environment, table.supersedesId], foreignColumns: [table.environment, table.id] }),
  check('settings_positive_versions', sql`${table.version} > 0 and ${table.schemaVersion} > 0`),
])

// RS-005 adds the typed offer rows. The initial catalog has no offers.
export const catalogVersions = pgTable('catalog_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  createdBy: uuid('created_by').notNull().references(() => accounts.id),
  createdAt: createdAt(),
}, (table) => [
  unique('catalog_version_per_environment').on(table.environment, table.version),
  unique('catalog_id_per_environment').on(table.environment, table.id),
  check('catalog_positive_version', sql`${table.version} > 0`),
])

export const configPublications = pgTable('config_publications', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  version: integer('version').notNull(),
  settingsId: uuid('settings_id').notNull(),
  catalogId: uuid('catalog_id').notNull(),
  priorId: uuid('prior_id'),
  auditId: uuid('audit_id').notNull().unique(),
  commerceApprovalId: uuid('commerce_approval_id').unique(),
  createdAt: createdAt(),
}, (table): PgTableExtraConfigValue[] => [
  unique('publication_version_per_environment').on(table.environment, table.version),
  unique('publication_id_per_environment').on(table.environment, table.id),
  foreignKey({ name: 'publication_settings', columns: [table.environment, table.settingsId],
    foreignColumns: [settingsVersions.environment, settingsVersions.id] }),
  foreignKey({ name: 'publication_catalog', columns: [table.environment, table.catalogId],
    foreignColumns: [catalogVersions.environment, catalogVersions.id] }),
  foreignKey({ name: 'publication_prior', columns: [table.environment, table.priorId], foreignColumns: [table.environment, table.id] }),
  foreignKey({ name: 'publication_audit', columns: [table.environment, table.auditId],
    foreignColumns: [operatorActions.environment, operatorActions.id] }),
  foreignKey({ name: 'publication_commerce_approval', columns: [table.environment, table.commerceApprovalId],
    foreignColumns: [releaseApprovals.environment, releaseApprovals.id] }),
  check('publication_prior_required', sql`${table.version} > 0 and (${table.version} = 1) = (${table.priorId} is null)`),
])

export const activeConfigPublications = pgTable('active_config_publications', {
  environment: governanceEnvironment('environment').primaryKey(),
  publicationId: uuid('publication_id').notNull(),
}, (table) => [
  foreignKey({ name: 'active_publication', columns: [table.environment, table.publicationId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
])

export const outboxEvents = pgTable('outbox_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: publicationEnvironment(),
  eventKind: text('event_kind').notNull(),
  aggregateId: uuid('aggregate_id').notNull(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  state: text('state').notNull().default('pending'),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull().defaultNow(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  failureCode: text('failure_code'),
  createdAt: createdAt(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
}, (table) => [
  index('outbox_available').on(table.state, table.availableAt),
  index('outbox_leases').on(table.state, table.leaseUntil),
  unique('outbox_publication_event').on(table.environment, table.eventKind, table.aggregateId),
  foreignKey({ name: 'outbox_publication', columns: [table.environment, table.aggregateId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
  check('outbox_publication_kind', sql`${table.eventKind} = 'configuration.published'`),
  check('outbox_delivery_state', sql`${table.state} in ('pending', 'leased', 'delivered', 'dead')`),
  check('outbox_attempt_bounds', sql`${table.attempts} >= 0 and ${table.attempts} <= 100`),
  check('outbox_failure_code', sql`${table.failureCode} is null or ${table.failureCode} in ('delivery_failed', 'publication_unavailable')`),
  check('outbox_state_shape', sql`(
    (${table.state} = 'leased' and ${table.leaseUntil} is not null and ${table.deliveredAt} is null and ${table.failureCode} is null) or
    (${table.state} = 'delivered' and ${table.leaseUntil} is null and ${table.deliveredAt} is not null and ${table.failureCode} is null) or
    (${table.state} = 'pending' and ${table.leaseUntil} is null and ${table.deliveredAt} is null) or
    (${table.state} = 'dead' and ${table.leaseUntil} is null and ${table.deliveredAt} is null and ${table.failureCode} is not null)
  )`),
])

export const bootstrapApprovals = pgTable('config_bootstrap_approvals', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  requestId: uuid('request_id').notNull(),
  reference: text('reference').notNull(),
  approverId: uuid('approver_id').notNull().references(() => accounts.id),
  executor: text('executor').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  plan: jsonb('plan').notNull(),
  consumedAuditId: uuid('consumed_audit_id').unique(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.requestId] }),
  unique('bootstrap_approval_reference').on(table.environment, table.deploymentId, table.reference),
  foreignKey({ name: 'bootstrap_approval_consumption', columns: [table.environment, table.consumedAuditId],
    foreignColumns: [operatorActions.environment, operatorActions.id] }),
  check('bootstrap_approval_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const identityQualifications = pgTable('identity_qualifications', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  id: text('id').notNull(),
  evidence: jsonb('evidence').notNull(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.id] }),
  check('identity_qualification_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const founderEligibility = pgTable('governance_founder_eligibility', {
  environment: publicationEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  accountId: uuid('account_id').notNull().references(() => accounts.id),
  reference: text('reference').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.accountId] }),
  check('founder_eligibility_local_only', sql`${table.environment} in ('test', 'development')`),
])

export const consentEvents = pgTable('consent_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  purpose: text('purpose').notNull(),
  decision: text('decision').notNull(),
  policyVersion: text('policy_version'),
  requestId: uuid('request_id').notNull(),
  requestDigest: text('request_digest').notNull(),
  accountRevision: integer('account_revision').notNull(),
  priorEventId: uuid('prior_event_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'consent_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  check('consent_events_purpose_check', sql`${table.purpose} = 'optional-analytics'`),
  check('consent_events_decision_check', sql`${table.decision} in ('granted', 'withdrawn')`),
  check('consent_events_policy_version_shape', sql`(${table.decision} = 'granted' AND ${table.policyVersion} IS NOT NULL AND ${table.policyVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$') OR (${table.decision} = 'withdrawn' AND ${table.policyVersion} IS NULL)`),
  check('consent_events_request_digest_shape', sql`${table.requestDigest} ~ '^[0-9a-f]{64}$'`),
  check('consent_events_account_revision_positive', sql`${table.accountRevision} > 0`),
  check('consent_events_prior_shape', sql`(${table.accountRevision} = 1) = (${table.priorEventId} IS NULL)`),
  unique('consent_events_request_unique').on(table.accountId, table.purpose, table.requestId),
  unique('consent_events_revision_unique').on(table.accountId, table.purpose, table.accountRevision),
  unique('consent_events_chain_unique').on(table.accountId, table.purpose, table.id),
  index('consent_events_prior_idx').on(table.accountId, table.purpose, table.priorEventId),
  foreignKey({
    name: 'consent_events_prior_fk',
    columns: [table.accountId, table.purpose, table.priorEventId],
    foreignColumns: [table.accountId, table.purpose, table.id],
  }),
])

export const eligibilityEvents = pgTable('eligibility_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  decision: text('decision').notNull(),
  market: text('market'),
  evidenceClass: text('evidence_class'),
  policyVersion: text('policy_version'),
  publicationId: uuid('publication_id'),
  qualificationId: text('qualification_id'),
  statementVersion: text('statement_version'),
  origin: text('origin').notNull(),
  requestId: uuid('request_id'),
  requestDigest: text('request_digest'),
  accountRevision: integer('account_revision').notNull(),
  priorEventId: uuid('prior_event_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'eligibility_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'eligibility_events_publication_fk', columns: [table.publicationId], foreignColumns: [configPublications.id] }),
  check('eligibility_events_decision_check', sql`${table.decision} in ('attested', 'revoked')`),
  check('eligibility_events_origin_check', sql`${table.origin} in ('candidate', 'account-state')`),
  check('eligibility_events_shape_check', sql`(
    ${table.decision} = 'attested'
    AND ${table.origin} = 'candidate'
    AND ${table.market} IS NOT NULL AND char_length(${table.market}) BETWEEN 2 AND 32
    AND ${table.market} ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    AND ${table.evidenceClass} = 'self-attestation'
    AND ${table.policyVersion} IS NOT NULL AND ${table.policyVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.publicationId} IS NOT NULL
    AND ${table.qualificationId} IS NOT NULL AND ${table.qualificationId} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.statementVersion} IS NOT NULL AND ${table.statementVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.requestId} IS NOT NULL
    AND ${table.requestDigest} IS NOT NULL AND ${table.requestDigest} ~ '^[0-9a-f]{64}$'
  ) OR (
    ${table.decision} = 'revoked'
    AND ${table.origin} = 'candidate'
    AND ${table.market} IS NULL
    AND ${table.evidenceClass} IS NULL
    AND ${table.policyVersion} IS NULL
    AND ${table.publicationId} IS NULL
    AND ${table.qualificationId} IS NULL
    AND ${table.statementVersion} IS NULL
    AND ${table.requestId} IS NOT NULL
    AND ${table.requestDigest} IS NOT NULL AND ${table.requestDigest} ~ '^[0-9a-f]{64}$'
  ) OR (
    ${table.decision} = 'revoked'
    AND ${table.origin} = 'account-state'
    AND ${table.market} IS NULL
    AND ${table.evidenceClass} IS NULL
    AND ${table.policyVersion} IS NULL
    AND ${table.publicationId} IS NULL
    AND ${table.qualificationId} IS NULL
    AND ${table.statementVersion} IS NULL
    AND ${table.requestId} IS NULL
    AND ${table.requestDigest} IS NULL
  )`),
  check('eligibility_events_account_revision_positive', sql`${table.accountRevision} > 0`),
  check('eligibility_events_prior_shape', sql`(${table.accountRevision} = 1) = (${table.priorEventId} IS NULL)`),
  unique('eligibility_events_revision_unique').on(table.accountId, table.accountRevision),
  unique('eligibility_events_chain_unique').on(table.accountId, table.id),
  foreignKey({
    name: 'eligibility_events_prior_fk',
    columns: [table.accountId, table.priorEventId],
    foreignColumns: [table.accountId, table.id],
  }),
  uniqueIndex('eligibility_events_request_unique').on(table.accountId, table.requestId).where(sql`${table.requestId} is not null`),
  index('eligibility_events_prior_idx').on(table.accountId, table.priorEventId),
  index('eligibility_events_publication_idx').on(table.publicationId),
])

export const policyBundleSnapshots = pgTable('policy_bundle_snapshots', {
  publicationId: uuid('publication_id').primaryKey(),
  environment: publicationEnvironment(),
  catalogId: uuid('catalog_id').notNull(),
  sectionVersion: text('section_version').notNull(),
  contractualVersion: text('contractual_version').notNull(),
  materialVersion: text('material_version').notNull(),
  bundleDigestSha256: text('bundle_digest_sha256').notNull(),
  noticeVersion: text('notice_version').notNull(),
  noticeDigestSha256: text('notice_digest_sha256').notNull(),
  legalPolicy: jsonb('legal_policy').notNull(),
  createdAt: createdAt(),
}, (table) => [
  foreignKey({
    name: 'policy_bundle_snapshots_pub_fk',
    columns: [table.environment, table.publicationId],
    foreignColumns: [configPublications.environment, configPublications.id],
  }),
  foreignKey({
    name: 'policy_bundle_snapshots_catalog_fk',
    columns: [table.environment, table.catalogId],
    foreignColumns: [catalogVersions.environment, catalogVersions.id],
  }),
  index('policy_bundle_snapshots_contractual_idx').on(table.environment, table.contractualVersion),
  index('policy_bundle_snapshots_catalog_idx').on(table.environment, table.catalogId),
  check('policy_bundle_snapshots_local_only', sql`${table.environment} in ('test', 'development')`),
  check('policy_bundle_snapshots_shape_check', sql`
    ${table.sectionVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.contractualVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.materialVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.bundleDigestSha256} ~ '^[0-9a-f]{64}$'
    AND ${table.noticeVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.noticeDigestSha256} ~ '^[0-9a-f]{64}$'
    AND jsonb_typeof(${table.legalPolicy}) = 'object'
  `),
])

export const policyAcceptanceEvents = pgTable('policy_acceptance_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  decision: text('decision').notNull(),
  origin: text('origin').notNull(),
  sourceContext: text('source_context'),
  sectionVersion: text('section_version'),
  contractualVersion: text('contractual_version'),
  materialVersion: text('material_version'),
  bundleDigestSha256: text('bundle_digest_sha256'),
  documentVersions: jsonb('document_versions'),
  noticeDocumentVersion: text('notice_document_version'),
  noticeDigestSha256: text('notice_digest_sha256'),
  marketScope: jsonb('market_scope'),
  offerScope: jsonb('offer_scope'),
  acceptedMarket: text('accepted_market'),
  acceptedOfferId: text('accepted_offer_id'),
  publicationId: uuid('publication_id'),
  catalogId: uuid('catalog_id'),
  qualificationId: text('qualification_id'),
  requestId: uuid('request_id'),
  requestDigest: text('request_digest'),
  accountRevision: integer('account_revision').notNull(),
  priorEventId: uuid('prior_event_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'policy_acceptance_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({
    name: 'policy_acceptance_events_publication_fk',
    columns: [table.publicationId],
    foreignColumns: [configPublications.id],
  }),
  foreignKey({
    name: 'policy_acceptance_events_snapshot_fk',
    columns: [table.publicationId],
    foreignColumns: [policyBundleSnapshots.publicationId],
  }),
  foreignKey({
    name: 'policy_acceptance_events_catalog_fk',
    columns: [table.catalogId],
    foreignColumns: [catalogVersions.id],
  }),
  check('policy_acceptance_events_decision_check', sql`${table.decision} in ('accepted', 'invalidated')`),
  check('policy_acceptance_events_origin_check', sql`${table.origin} in ('candidate', 'account-state')`),
  check('policy_acceptance_events_shape_check', sql`(
    ${table.decision} = 'accepted'
    AND ${table.origin} = 'candidate'
    AND ${table.sourceContext} in ('checkout_gate', 'settings', 'reacceptance_notice')
    AND ${table.sectionVersion} IS NOT NULL AND ${table.sectionVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.contractualVersion} IS NOT NULL AND ${table.contractualVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.materialVersion} IS NOT NULL AND ${table.materialVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.bundleDigestSha256} IS NOT NULL AND ${table.bundleDigestSha256} ~ '^[0-9a-f]{64}$'
    AND ${table.documentVersions} IS NOT NULL AND jsonb_typeof(${table.documentVersions}) = 'object'
    AND (${table.documentVersions} ?& ARRAY['terms-of-service', 'refund-pass-terms'])
    AND (${table.noticeDocumentVersion} IS NULL) = (${table.noticeDigestSha256} IS NULL)
    AND (${table.noticeDocumentVersion} IS NULL OR ${table.noticeDocumentVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
    AND (${table.noticeDigestSha256} IS NULL OR ${table.noticeDigestSha256} ~ '^[0-9a-f]{64}$')
    AND ${table.marketScope} IS NOT NULL AND jsonb_typeof(${table.marketScope}) = 'object'
    AND ${table.offerScope} IS NOT NULL AND jsonb_typeof(${table.offerScope}) = 'object'
    AND (${table.acceptedMarket} IS NULL OR (char_length(${table.acceptedMarket}) BETWEEN 2 AND 32 AND ${table.acceptedMarket} ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'))
    AND (${table.acceptedOfferId} IS NULL OR ${table.acceptedOfferId} ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
    AND ${table.publicationId} IS NOT NULL
    AND ${table.catalogId} IS NOT NULL
    AND ${table.qualificationId} IS NOT NULL AND ${table.qualificationId} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    AND ${table.requestId} IS NOT NULL
    AND ${table.requestDigest} IS NOT NULL AND ${table.requestDigest} ~ '^[0-9a-f]{64}$'
  ) OR (
    ${table.decision} = 'invalidated'
    AND ${table.origin} = 'account-state'
    AND ${table.sourceContext} IS NULL
    AND ${table.sectionVersion} IS NULL
    AND ${table.contractualVersion} IS NULL
    AND ${table.materialVersion} IS NULL
    AND ${table.bundleDigestSha256} IS NULL
    AND ${table.documentVersions} IS NULL
    AND ${table.noticeDocumentVersion} IS NULL
    AND ${table.noticeDigestSha256} IS NULL
    AND ${table.marketScope} IS NULL
    AND ${table.offerScope} IS NULL
    AND ${table.acceptedMarket} IS NULL
    AND ${table.acceptedOfferId} IS NULL
    AND ${table.publicationId} IS NULL
    AND ${table.catalogId} IS NULL
    AND ${table.qualificationId} IS NULL
    AND ${table.requestId} IS NULL
    AND ${table.requestDigest} IS NULL
  )`),
  check('policy_acceptance_events_account_revision_positive', sql`${table.accountRevision} > 0`),
  check('policy_acceptance_events_prior_shape', sql`(${table.accountRevision} = 1) = (${table.priorEventId} IS NULL)`),
  unique('policy_acceptance_events_revision_unique').on(table.accountId, table.accountRevision),
  unique('policy_acceptance_events_chain_unique').on(table.accountId, table.id),
  foreignKey({
    name: 'policy_acceptance_events_prior_fk',
    columns: [table.accountId, table.priorEventId],
    foreignColumns: [table.accountId, table.id],
  }),
  uniqueIndex('policy_acceptance_events_request_unique').on(table.accountId, table.requestId).where(sql`${table.requestId} is not null`),
  index('policy_acceptance_events_prior_idx').on(table.accountId, table.priorEventId),
  index('policy_acceptance_events_publication_idx').on(table.publicationId),
  index('policy_acceptance_events_catalog_idx').on(table.catalogId),
])

export const releaseApprovals = pgTable('release_approvals', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  deploymentId: text('deployment_id').notNull(),
  signerAccountId: uuid('signer_account_id').notNull().references(() => accounts.id),
  designationVersion: integer('designation_version').notNull(),
  publicationId: uuid('publication_id').notNull(),
  catalogId: uuid('catalog_id').notNull(),
  purpose: text('purpose').notNull(),
  targetEvidenceDigest: text('target_evidence_digest').notNull(),
  authorityIssuedAt: timestamp('authority_issued_at', { withTimezone: true }),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('release_approvals_environment_id_unique').on(table.environment, table.id),
  foreignKey({ name: 'release_approvals_publication_fk', columns: [table.environment, table.publicationId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
  foreignKey({ name: 'release_approvals_catalog_fk', columns: [table.environment, table.catalogId],
    foreignColumns: [catalogVersions.environment, catalogVersions.id] }),
  index('release_approvals_signer_idx').on(table.signerAccountId),
  index('release_approvals_publication_idx').on(table.environment, table.publicationId),
  index('release_approvals_catalog_idx').on(table.environment, table.catalogId),
  check('release_approvals_local_only', sql`${table.environment} in ('test', 'development')`),
  check('release_approvals_shape', sql`${table.designationVersion} > 0
    and ${table.targetEvidenceDigest} ~ '^[0-9a-f]{64}$'
    and ${table.purpose} in ('commerce-route', 'commerce-transition')`),
])

export const sellerProfiles = pgTable('seller_profiles', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  founderAccountId: uuid('founder_account_id').notNull().references(() => accounts.id),
  supportContactRef: text('support_contact_ref').notNull(),
  state: text('state').notNull(),
  createdBy: uuid('created_by').notNull().references(() => accounts.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('seller_profiles_environment_id_unique').on(table.environment, table.id),
  index('seller_profiles_founder_idx').on(table.founderAccountId),
  index('seller_profiles_creator_idx').on(table.createdBy),
  check('seller_profiles_local_only', sql`${table.environment} in ('test', 'development')`),
  check('seller_profiles_state', sql`${table.state} in ('active', 'retired')`),
])

export const paymentMerchantAccounts = pgTable('payment_merchant_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  sellerId: uuid('seller_id').notNull(),
  provider: text('provider').notNull(),
  providerMerchantRef: text('provider_merchant_ref').notNull(),
  apiCredentialRef: text('api_credential_ref').notNull(),
  webhookSecretRef: text('webhook_secret_ref').notNull(),
  state: text('state').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('payment_merchant_accounts_environment_id_unique').on(table.environment, table.id),
  unique('payment_merchant_accounts_seller_binding_unique').on(table.environment, table.id, table.sellerId),
  unique('payment_merchant_accounts_provider_ref_unique').on(table.environment, table.provider, table.providerMerchantRef),
  foreignKey({ name: 'payment_merchant_accounts_seller_fk', columns: [table.environment, table.sellerId],
    foreignColumns: [sellerProfiles.environment, sellerProfiles.id] }),
  index('payment_merchant_accounts_seller_idx').on(table.environment, table.sellerId),
  check('payment_merchant_accounts_provider', sql`${table.provider} in ('dodo', 'paddle')`),
  check('payment_merchant_accounts_state', sql`${table.state} in ('active', 'drain_only', 'retired')`),
  check('payment_merchant_accounts_refs', sql`
    ${table.providerMerchantRef} ~ '^[A-Za-z0-9._-]{1,128}$'
    and ${table.apiCredentialRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
    and ${table.webhookSecretRef} ~ '^[a-z][a-z0-9.-]{0,63}$'`),
])

export const settlementRouteVersions = pgTable('settlement_route_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  sellerId: uuid('seller_id').notNull(),
  merchantAccountId: uuid('merchant_account_id').notNull(),
  routeKey: text('route_key').notNull(),
  version: integer('version').notNull(),
  supportedMarkets: jsonb('supported_markets').$type<string[]>().notNull(),
  chargeCurrency: text('charge_currency').notNull(),
  remittanceCurrency: text('remittance_currency').notNull(),
  bankCreditCurrency: text('bank_credit_currency').notNull(),
  sellerDisclosureRef: text('seller_disclosure_ref').notNull(),
  sellerDisclosureLabel: text('seller_disclosure_label').notNull(),
  settlementAccountRef: text('settlement_account_ref').notNull(),
  evidenceRef: text('evidence_ref').notNull(),
  releaseApprovalId: uuid('release_approval_id').notNull(),
  digestSha256: text('digest_sha256').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('settlement_route_versions_environment_id_unique').on(table.environment, table.id),
  unique('settlement_route_versions_merchant_binding_unique').on(table.environment, table.id, table.merchantAccountId),
  unique('settlement_route_versions_key_unique').on(table.environment, table.routeKey, table.version),
  foreignKey({ name: 'settlement_route_versions_merchant_fk', columns: [table.environment, table.merchantAccountId, table.sellerId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id, paymentMerchantAccounts.sellerId] }),
  foreignKey({ name: 'settlement_route_versions_approval_fk', columns: [table.environment, table.releaseApprovalId],
    foreignColumns: [releaseApprovals.environment, releaseApprovals.id] }),
  index('settlement_route_versions_merchant_idx').on(table.environment, table.merchantAccountId, table.sellerId),
  index('settlement_route_versions_approval_idx').on(table.environment, table.releaseApprovalId),
  check('settlement_route_versions_shape', sql`${table.version} > 0
    and jsonb_typeof(${table.supportedMarkets}) = 'array'
    and ${table.routeKey} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and ${table.chargeCurrency} ~ '^[A-Z]{3}$'
    and ${table.remittanceCurrency} ~ '^[A-Z]{3}$'
    and ${table.bankCreditCurrency} ~ '^[A-Z]{3}$'
    and ${table.digestSha256} ~ '^[0-9a-f]{64}$'`),
])

export const settlementReconciliations = pgTable('settlement_reconciliations', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  merchantAccountId: uuid('merchant_account_id').notNull(),
  routeVersionId: uuid('route_version_id').notNull(),
  coverageRef: text('coverage_ref').notNull(),
  balances: jsonb('balances').notNull(),
  openObligationsDisposition: text('open_obligations_disposition').notNull(),
  state: text('state').notNull(),
  verifierAccountId: uuid('verifier_account_id').notNull().references(() => accounts.id),
  evidenceRef: text('evidence_ref').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('settlement_reconciliations_environment_id_unique').on(table.environment, table.id),
  foreignKey({ name: 'settlement_reconciliations_route_fk', columns: [table.environment, table.routeVersionId, table.merchantAccountId],
    foreignColumns: [settlementRouteVersions.environment, settlementRouteVersions.id, settlementRouteVersions.merchantAccountId] }),
  index('settlement_reconciliations_route_idx').on(table.environment, table.routeVersionId, table.merchantAccountId),
  index('settlement_reconciliations_verifier_idx').on(table.verifierAccountId),
  check('settlement_reconciliations_state', sql`${table.state} in ('verified', 'pending', 'failed')`),
])

export const sellerTransitions = pgTable('seller_transitions', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: governanceEnvironment('environment').notNull(),
  sourceRouteVersionId: uuid('source_route_version_id'),
  targetRouteVersionId: uuid('target_route_version_id'),
  expectedPublicationId: uuid('expected_publication_id').notNull(),
  outgoingReconciliationId: uuid('outgoing_reconciliation_id'),
  releaseApprovalId: uuid('release_approval_id').notNull(),
  requestId: uuid('request_id').notNull(),
  actorId: uuid('actor_id').notNull().references(() => accounts.id),
  reason: text('reason').notNull(),
  cutoverPublicationId: uuid('cutover_publication_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('seller_transitions_route_request_unique').on(table.environment, table.requestId, table.targetRouteVersionId),
  foreignKey({ name: 'seller_transitions_source_fk', columns: [table.environment, table.sourceRouteVersionId],
    foreignColumns: [settlementRouteVersions.environment, settlementRouteVersions.id] }),
  foreignKey({ name: 'seller_transitions_target_fk', columns: [table.environment, table.targetRouteVersionId],
    foreignColumns: [settlementRouteVersions.environment, settlementRouteVersions.id] }),
  foreignKey({ name: 'seller_transitions_expected_pub_fk', columns: [table.environment, table.expectedPublicationId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
  foreignKey({ name: 'seller_transitions_cutover_pub_fk', columns: [table.environment, table.cutoverPublicationId],
    foreignColumns: [configPublications.environment, configPublications.id] }),
  foreignKey({ name: 'seller_transitions_reconciliation_fk', columns: [table.environment, table.outgoingReconciliationId],
    foreignColumns: [settlementReconciliations.environment, settlementReconciliations.id] }),
  foreignKey({ name: 'seller_transitions_approval_fk', columns: [table.environment, table.releaseApprovalId],
    foreignColumns: [releaseApprovals.environment, releaseApprovals.id] }),
  index('seller_transitions_source_idx').on(table.environment, table.sourceRouteVersionId),
  index('seller_transitions_target_idx').on(table.environment, table.targetRouteVersionId),
  index('seller_transitions_expected_pub_idx').on(table.environment, table.expectedPublicationId),
  index('seller_transitions_cutover_pub_idx').on(table.environment, table.cutoverPublicationId),
  index('seller_transitions_reconciliation_idx').on(table.environment, table.outgoingReconciliationId),
  index('seller_transitions_approval_idx').on(table.environment, table.releaseApprovalId),
  index('seller_transitions_actor_idx').on(table.actorId),
  check('seller_transitions_route_change', sql`${table.sourceRouteVersionId} is distinct from ${table.targetRouteVersionId}
    and (${table.sourceRouteVersionId} is null) = (${table.outgoingReconciliationId} is null)`),
])

// Topic 12.1 §3: the frozen catalog price rows, structural checkout and payment tables, the pass
// access grants and the append-only lifecycle evidence ledger (migration 0012).
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea'
  },
})

export const catalogPrices = pgTable('catalog_prices', {
  id: uuid('id').primaryKey().defaultRandom(),
  catalogVersionId: uuid('catalog_version_id').notNull(),
  routeVersionId: uuid('route_version_id').notNull(),
  sku: text('sku').notNull(),
  market: text('market').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
  purchasedTerms: jsonb('purchased_terms').notNull(),
  providerPriceRef: text('provider_price_ref').notNull(),
}, (table) => [
  unique('catalog_prices_catalog_sku_market_currency').on(table.catalogVersionId, table.sku, table.market, table.currency),
  index('catalog_prices_route_idx').on(table.routeVersionId),
  foreignKey({ name: 'catalog_prices_catalog_fk', columns: [table.catalogVersionId], foreignColumns: [catalogVersions.id] }),
  foreignKey({ name: 'catalog_prices_route_fk', columns: [table.routeVersionId], foreignColumns: [settlementRouteVersions.id] }),
  check('catalog_prices_amount_positive', sql`${table.amountMinor} > 0`),
  check('catalog_prices_shape', sql`
    ${table.sku} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and char_length(${table.market}) between 2 and 32
    and ${table.market} ~ '^[A-Z0-9]{2,16}(?:-[A-Z0-9]{1,16})*$'
    and ${table.currency} ~ '^[A-Z]{3}$'
    and ${table.providerPriceRef} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`),
  check('catalog_prices_terms_shape', sql`
    jsonb_typeof(${table.purchasedTerms}) = 'object'
    and ${table.purchasedTerms} ?& array['durationDays', 'allowances', 'refundTermsRef', 'expiryTermsRef']
    and coalesce(${table.purchasedTerms}->>'durationDays', '') = '30'
    and coalesce(${table.purchasedTerms}->>'refundTermsRef', '') ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and coalesce(${table.purchasedTerms}->>'expiryTermsRef', '') ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and jsonb_typeof(${table.purchasedTerms}->'allowances') = 'object'
    and (${table.purchasedTerms}->'allowances') ?& array['allowancesSchemaVersion', 'units']
    and coalesce(${table.purchasedTerms}->'allowances'->>'allowancesSchemaVersion', '') = '1'
    and jsonb_typeof(${table.purchasedTerms}->'allowances'->'units') = 'array'
    and jsonb_array_length(${table.purchasedTerms}->'allowances'->'units') between 1 and 16
    and octet_length(${table.purchasedTerms}::text) <= 4096`),
])

export const checkouts = pgTable('checkouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  catalogPriceId: uuid('catalog_price_id').notNull(),
  routeVersionId: uuid('route_version_id').notNull(),
  requestId: uuid('request_id').notNull(),
  merchantAccountId: uuid('merchant_account_id').notNull(),
  providerCheckoutRef: text('provider_checkout_ref'),
  state: text('state').notNull(),
  quotedAmountMinor: bigint('quoted_amount_minor', { mode: 'number' }).notNull(),
  quotedCurrency: char('quoted_currency', { length: 3 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  acceptanceId: uuid('acceptance_id').notNull(),
  policyPublicationId: uuid('policy_publication_id').notNull(),
  acceptedContractualVersion: text('accepted_contractual_version').notNull(),
  acceptedMaterialVersion: text('accepted_material_version').notNull(),
  acceptedBundleDigest: text('accepted_bundle_digest').notNull(),
  acceptedDocumentVersions: jsonb('accepted_document_versions').notNull(),
  acceptedNoticeVersion: text('accepted_notice_version'),
  catalogId: uuid('catalog_id').notNull(),
  // Topic 12.3 §3.3 (checkpoint 12.3.2): the quote provenance pin - the publication
  // the quote window was derived from, frozen at admission and thereafter
  // equality-only together with expires_at. Pre-0020 rows keep NULL provenance.
  quotePublicationId: uuid('quote_publication_id'),
}, (table) => [
  unique('checkouts_account_request_unique').on(table.accountId, table.requestId),
  unique('checkouts_account_owner_unique').on(table.id, table.accountId),
  unique('checkouts_merchant_owner_unique').on(table.id, table.merchantAccountId),
  uniqueIndex('checkouts_merchant_provider_ref_unique').on(table.merchantAccountId, table.providerCheckoutRef)
    .where(sql`${table.providerCheckoutRef} is not null`),
  foreignKey({ name: 'checkouts_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'checkouts_catalog_price_fk', columns: [table.catalogPriceId], foreignColumns: [catalogPrices.id] }),
  foreignKey({ name: 'checkouts_route_fk', columns: [table.routeVersionId], foreignColumns: [settlementRouteVersions.id] }),
  foreignKey({ name: 'checkouts_merchant_fk', columns: [table.merchantAccountId], foreignColumns: [paymentMerchantAccounts.id] }),
  foreignKey({ name: 'checkouts_acceptance_fk', columns: [table.acceptanceId], foreignColumns: [policyAcceptanceEvents.id] }),
  foreignKey({ name: 'checkouts_policy_publication_fk', columns: [table.policyPublicationId], foreignColumns: [policyBundleSnapshots.publicationId] }),
  foreignKey({ name: 'checkouts_catalog_fk', columns: [table.catalogId], foreignColumns: [catalogVersions.id] }),
  foreignKey({ name: 'checkouts_quote_publication_fk', columns: [table.quotePublicationId], foreignColumns: [configPublications.id] }),
  index('checkouts_account_idx').on(table.accountId),
  index('checkouts_catalog_price_idx').on(table.catalogPriceId),
  index('checkouts_route_idx').on(table.routeVersionId),
  index('checkouts_merchant_idx').on(table.merchantAccountId),
  index('checkouts_acceptance_idx').on(table.acceptanceId),
  index('checkouts_policy_publication_idx').on(table.policyPublicationId),
  index('checkouts_catalog_idx').on(table.catalogId),
  index('checkouts_quote_publication_idx').on(table.quotePublicationId),
  check('checkouts_quote_shape', sql`
    ${table.quotedAmountMinor} > 0
    and ${table.quotedCurrency} ~ '^[A-Z]{3}$'`),
  check('checkouts_gate_one_pins_shape', sql`
    ${table.acceptedContractualVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and ${table.acceptedMaterialVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$'
    and ${table.acceptedBundleDigest} ~ '^[0-9a-f]{64}$'
    and jsonb_typeof(${table.acceptedDocumentVersions}) = 'object'
    and (${table.acceptedNoticeVersion} is null or ${table.acceptedNoticeVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$')`),
])

export const payments = pgTable('payments', {
  id: uuid('id').primaryKey().defaultRandom(),
  checkoutId: uuid('checkout_id').notNull(),
  accountId: uuid('account_id').notNull(),
  merchantAccountId: uuid('merchant_account_id').notNull(),
  providerTransactionRef: text('provider_transaction_ref').notNull(),
  currency: char('currency', { length: 3 }).notNull(),
  subtotalMinor: bigint('subtotal_minor', { mode: 'number' }).notNull(),
  taxMinor: bigint('tax_minor', { mode: 'number' }).notNull(),
  totalMinor: bigint('total_minor', { mode: 'number' }).notNull(),
  refundMinor: bigint('refund_minor', { mode: 'number' }).notNull(),
  status: text('status').notNull(),
  providerUpdatedAt: timestamp('provider_updated_at', { withTimezone: true }).notNull(),
  settledAt: timestamp('settled_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('payments_account_owner_unique').on(table.id, table.accountId),
  unique('payments_checkout_unique').on(table.checkoutId),
  unique('payments_merchant_transaction_unique').on(table.merchantAccountId, table.providerTransactionRef),
  foreignKey({ name: 'payments_checkout_account_fk', columns: [table.checkoutId, table.accountId],
    foreignColumns: [checkouts.id, checkouts.accountId] }),
  foreignKey({ name: 'payments_checkout_merchant_fk', columns: [table.checkoutId, table.merchantAccountId],
    foreignColumns: [checkouts.id, checkouts.merchantAccountId] }),
  foreignKey({ name: 'payments_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'payments_merchant_fk', columns: [table.merchantAccountId], foreignColumns: [paymentMerchantAccounts.id] }),
  index('payments_checkout_idx').on(table.checkoutId),
  check('payments_amounts', sql`
    ${table.subtotalMinor} >= 0
    and ${table.taxMinor} >= 0
    and ${table.totalMinor} >= 0
    and ${table.refundMinor} >= 0
    and ${table.refundMinor} <= ${table.totalMinor}`),
  check('payments_status_state', sql`${table.status} in ('settled', 'requires_resolution', 'disputed', 'refunded')`),
  check('payments_shape', sql`
    ${table.currency} ~ '^[A-Z]{3}$'
    and ${table.providerTransactionRef} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'`),
])

export const accessGrants = pgTable('access_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  accountId: uuid('account_id').notNull(),
  paymentId: uuid('payment_id').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
  state: text('state').notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokeReason: text('revoke_reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('access_grants_payment_unique').on(table.paymentId),
  unique('access_grants_account_owner_unique').on(table.id, table.accountId),
  foreignKey({ name: 'access_grants_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'access_grants_payment_owner_fk', columns: [table.paymentId, table.accountId],
    foreignColumns: [payments.id, payments.accountId] }),
  index('access_grants_account_window_idx').on(table.accountId, table.startsAt, table.endsAt),
  check('access_grants_state', sql`${table.state} in ('granted', 'revoked')`),
  check('access_grants_duration', sql`isfinite(${table.startsAt}) and isfinite(${table.endsAt})
    and ${table.endsAt} = ${table.startsAt} + interval '720 hours'`),
  check('access_grants_revoked_at_consistency', sql`(${table.state} = 'revoked') = (${table.revokedAt} is not null)`),
  check('access_grants_revoke_reason_consistency', sql`${table.state} <> 'revoked' or ${table.revokeReason} is not null`),
])

export const accessGrantEvents = pgTable('access_grant_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  grantId: uuid('grant_id').notNull(),
  accountId: uuid('account_id').notNull(),
  paymentId: uuid('payment_id').notNull(),
  eventType: text('event_type').notNull(),
  authority: text('authority').notNull(),
  caseRef: text('case_ref').notNull(),
  eventRef: text('event_ref').notNull(),
  reason: text('reason').notNull(),
  evidenceDigest: bytea('evidence_digest').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({ name: 'access_grant_events_grant_fk', columns: [table.grantId, table.accountId],
    foreignColumns: [accessGrants.id, accessGrants.accountId] }),
  foreignKey({ name: 'access_grant_events_account_fk', columns: [table.accountId], foreignColumns: [accounts.id] }),
  foreignKey({ name: 'access_grant_events_payment_fk', columns: [table.paymentId, table.accountId],
    foreignColumns: [payments.id, payments.accountId] }),
  index('access_grant_events_grant_type_idx').on(table.grantId, table.eventType),
  uniqueIndex('access_grant_events_restored_replay_unique').on(table.grantId, table.eventRef)
    .where(sql`${table.eventType} = 'restored'`),
  uniqueIndex('access_grant_events_granted_once_unique').on(table.grantId)
    .where(sql`${table.eventType} = 'granted'`),
  check('access_grant_events_type', sql`${table.eventType} in ('granted', 'revoked', 'restored')`),
  check('access_grant_events_authority', sql`${table.authority} in ('settlement', 'refund', 'dispute')`),
  check('access_grant_events_shape', sql`
    ${table.caseRef} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    and ${table.eventRef} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    and char_length(${table.reason}) between 1 and 500
    and octet_length(${table.evidenceDigest}) between 32 and 64`),
])

// Topic 6.6.1. Operational billing lives alongside the immutable 12.1 purchase records.
export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  merchantAccountId: uuid('merchant_account_id').notNull().references(() => paymentMerchantAccounts.id),
  providerEventId: text('provider_event_id').notNull(),
  eventType: text('event_type').notNull(),
  providerTransactionRef: text('provider_transaction_ref'),
  paymentId: uuid('payment_id').references(() => payments.id),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  processingState: text('processing_state').notNull(),
  attempts: integer('attempts').notNull(),
  lastErrorCode: text('last_error_code'),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  payloadDigest: bytea('payload_digest').notNull(),
}, (table) => [
  unique('webhook_events_merchant_event').on(table.merchantAccountId, table.providerEventId),
  unique('webhook_events_merchant_receipt').on(table.merchantAccountId, table.id),
  index('webhook_events_processing_idx').on(table.processingState, table.receivedAt),
  index('webhook_events_transaction_idx').on(table.merchantAccountId, table.providerTransactionRef),
  uniqueIndex('webhook_events_original_capture').on(table.paymentId)
    .where(sql`${table.eventType} = 'payment.captured' and ${table.processingState} = 'processed'`),
  check('webhook_events_type', sql`${table.eventType} in ('payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost')`),
  check('webhook_events_identity', sql`octet_length(${table.providerEventId}) between 1 and 256
    and (${table.providerTransactionRef} is null or octet_length(${table.providerTransactionRef}) between 1 and 256)
    and isfinite(${table.occurredAt}) and isfinite(${table.receivedAt}) and octet_length(${table.payloadDigest}) = 32`),
  check('webhook_events_processing', sql`${table.processingState} in ('received', 'processed', 'ignored', 'quarantined')
    and ${table.attempts} between 0 and 10
    and (${table.processingState} = 'processed') = (${table.paymentId} is not null)
    and (${table.processingState} = 'processed') = (${table.processedAt} is not null)
    and (${table.processedAt} is null or isfinite(${table.processedAt}))
    and (${table.processingState} <> 'quarantined' or ${table.lastErrorCode} is not null)
    and (${table.processingState} not in ('processed', 'ignored') or ${table.lastErrorCode} is null)
    and (${table.lastErrorCode} is null or ${table.lastErrorCode} in ('unsupported_tax', 'financial_conflict', 'binding_conflict', 'legacy_payment', 'checkout_unresolved', 'authority_unavailable'))`),
])

export const billingPaymentCreations = pgTable('billing_payment_creations', {
  paymentId: uuid('payment_id').primaryKey().references(() => payments.id, { onDelete: 'restrict' }),
  createdTxid: bigint('created_txid', { mode: 'bigint' }).notNull(),
})

export const billingSettlementProvenance = pgTable('billing_settlement_provenance', {
  paymentId: uuid('payment_id').primaryKey().references(() => payments.id, { onDelete: 'restrict' }),
  webhookEventId: uuid('webhook_event_id').notNull().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  applicationTxid: bigint('application_txid', { mode: 'bigint' }).notNull(),
}, (table) => [
  unique('billing_settlement_provenance_webhook_event_id_key').on(table.webhookEventId),
])

export const billingEventApplicationCommits = pgTable('billing_event_application_commits', {
  webhookEventId: uuid('webhook_event_id').notNull().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  attempts: integer('attempts').notNull(),
  processingState: text('processing_state').notNull(),
  committedTxid: bigint('committed_txid', { mode: 'bigint' }).notNull(),
}, (table) => [
  primaryKey({ columns: [table.webhookEventId, table.attempts], name: 'billing_event_application_commits_pkey' }),
  check('billing_event_application_commits_terminal', sql`${table.processingState} in ('processed', 'ignored', 'quarantined')`),
])

export const billingOutboxDeliveryCommits = pgTable('billing_outbox_delivery_commits', {
  webhookEventId: uuid('webhook_event_id').primaryKey().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  attempts: integer('attempts').notNull(),
  committedTxid: bigint('committed_txid', { mode: 'bigint' }).notNull(),
})

export const billingEventFacts = pgTable('billing_event_facts', {
  webhookEventId: uuid('webhook_event_id').primaryKey().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  eventFields: jsonb('event_fields').notNull(),
}, (table) => [
  check('billing_event_facts_shape', sql`jsonb_typeof(${table.eventFields}) = 'object'
    and octet_length(${table.eventFields}::text) <= 1024`),
])

export const billingEventConflicts = pgTable('billing_event_conflicts', {
  id: uuid('id').primaryKey().defaultRandom(),
  originalEventId: uuid('original_event_id').notNull().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  eventType: text('event_type').notNull(),
  providerTransactionRef: text('provider_transaction_ref'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  payloadDigest: bytea('payload_digest').notNull(),
  eventFields: jsonb('event_fields').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
}, (table) => [
  unique('billing_event_conflicts_variant').on(table.originalEventId, table.eventType, table.providerTransactionRef,
    table.occurredAt, table.payloadDigest, table.eventFields).nullsNotDistinct(),
  index('billing_event_conflicts_received_idx').on(table.receivedAt, table.id),
  check('billing_event_conflicts_shape', sql`${table.eventType} in ('payment.captured', 'payment.refunded', 'dispute.opened', 'dispute.won', 'dispute.lost')
    and (${table.providerTransactionRef} is null or octet_length(${table.providerTransactionRef}) between 1 and 256)
    and isfinite(${table.occurredAt}) and isfinite(${table.receivedAt}) and octet_length(${table.payloadDigest}) = 32
    and jsonb_typeof(${table.eventFields}) = 'object' and octet_length(${table.eventFields}::text) <= 1024`),
])

export const billingOutboxEvents = pgTable('billing_outbox_events', {
  webhookEventId: uuid('webhook_event_id').primaryKey().references(() => webhookEvents.id, { onDelete: 'restrict' }),
  state: text('state').notNull(),
  attempts: integer('attempts').notNull(),
  availableAt: timestamp('available_at', { withTimezone: true }).notNull(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  claimTxid: bigint('claim_txid', { mode: 'bigint' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  failureCode: text('failure_code'),
}, (table) => [
  index('billing_outbox_available_idx').on(table.state, table.availableAt, table.createdAt, table.webhookEventId),
  index('billing_outbox_leases_idx').on(table.state, table.leaseUntil),
  check('billing_outbox_attempt_bounds', sql`${table.attempts} between 0 and 10`),
  check('billing_outbox_failure_code', sql`${table.failureCode} is null or ${table.failureCode} = 'delivery_failed'`),
  check('billing_outbox_state_shape', sql`
    (${table.state} = 'leased' and ${table.leaseUntil} is not null and ${table.claimTxid} is not null and ${table.deliveredAt} is null and ${table.failureCode} is null)
    or (${table.state} = 'delivered' and ${table.leaseUntil} is null and ${table.claimTxid} is null and ${table.deliveredAt} is not null and ${table.failureCode} is null)
    or (${table.state} = 'pending' and ${table.leaseUntil} is null and ${table.claimTxid} is null and ${table.deliveredAt} is null)
    or (${table.state} = 'dead' and ${table.leaseUntil} is null and ${table.claimTxid} is null and ${table.deliveredAt} is null and ${table.failureCode} is not null)`),
])

export const checkoutDispatchState = pgTable('checkout_dispatch_state', {
  checkoutId: uuid('checkout_id').primaryKey().references(() => checkouts.id),
  dispatchState: text('dispatch_state').notNull(),
  providerCheckoutRef: text('provider_checkout_ref'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // Topic 12.3 §5.1/§5.4 (checkpoint 12.3.2): the authorized-start provenance -
  // absent at seed, set only by the authorized start transition and thereafter
  // equality-only, including on the reference transition. Legacy rows preserve
  // NULL pins and never qualify for the new first-dispatch path.
  startInvocationId: uuid('start_invocation_id'),
  startAt: timestamp('start_at', { withTimezone: true }),
  planDigest: text('plan_digest'),
  actorIdentityId: uuid('actor_identity_id'),
  boundDeployment: text('bound_deployment'),
  startPublicationId: uuid('start_publication_id'),
  identityPolicyVersion: text('identity_policy_version'),
  acceptanceEvidenceId: uuid('acceptance_evidence_id'),
  sessionExpiresAtMs: bigint('session_expires_at_ms', { mode: 'bigint' }),
  deadlineMs: bigint('deadline_ms', { mode: 'bigint' }),
  sendBy: timestamp('send_by', { withTimezone: true }),
}, (table) => [
  check('checkout_dispatch_state_shape', sql`${table.dispatchState} in ('not_dispatched', 'dispatch_started_uncertain', 'dispatched')
    and (${table.dispatchState} = 'dispatched') = (${table.providerCheckoutRef} is not null)
    and (${table.providerCheckoutRef} is null or octet_length(${table.providerCheckoutRef}) between 1 and 256)
    and isfinite(${table.recordedAt}) and isfinite(${table.updatedAt}) and ${table.updatedAt} >= ${table.recordedAt}`),
  check('checkout_dispatch_start_tuple_shape', sql`
    -- Topic 12.3 §5.4/§2.7 (checkpoint 12.3.2, approved D8): the start pins are
    -- all-or-nothing with no dispatch-state coupling - a pre-0020 row keeps its
    -- NULL provenance in any state, an authorized start freezes the complete
    -- tuple in every later state, and the §2.7 expiry sweep returns an expired
    -- row to not_dispatched while the frozen tuple is retained.
    ((${table.startInvocationId} is null
        and ${table.startAt} is null
        and ${table.planDigest} is null
        and ${table.actorIdentityId} is null
        and ${table.boundDeployment} is null
        and ${table.startPublicationId} is null
        and ${table.identityPolicyVersion} is null
        and ${table.acceptanceEvidenceId} is null
        and ${table.sessionExpiresAtMs} is null
        and ${table.deadlineMs} is null
        and ${table.sendBy} is null)
      or (${table.startInvocationId} is not null
        and ${table.startAt} is not null
        and ${table.planDigest} is not null
        and ${table.actorIdentityId} is not null
        and ${table.boundDeployment} is not null
        and ${table.startPublicationId} is not null
        and ${table.identityPolicyVersion} is not null
        and ${table.acceptanceEvidenceId} is not null
        and ${table.sessionExpiresAtMs} is not null
        and ${table.deadlineMs} is not null
        and ${table.sendBy} is not null))
    and (${table.planDigest} is null or ${table.planDigest} ~ '^[0-9a-f]{64}$')
    and (${table.boundDeployment} is null or btrim(${table.boundDeployment}) <> '')
    and (${table.identityPolicyVersion} is null
      or ${table.identityPolicyVersion} ~ '^[a-z0-9][a-z0-9.-]{0,63}$')
    and (${table.sessionExpiresAtMs} is null or ${table.sessionExpiresAtMs} > 0)
    and (${table.deadlineMs} is null or ${table.deadlineMs} > 0)
    and (${table.deadlineMs} is null or ${table.deadlineMs} <= ${table.sessionExpiresAtMs})
    and (${table.startAt} is null or isfinite(${table.startAt}))
    and (${table.sendBy} is null or isfinite(${table.sendBy}))`),
  foreignKey({ name: 'checkout_dispatch_start_actor_fk', columns: [table.actorIdentityId], foreignColumns: [authIdentities.id] }),
  foreignKey({ name: 'checkout_dispatch_start_publication_fk', columns: [table.startPublicationId], foreignColumns: [configPublications.id] }),
  foreignKey({ name: 'checkout_dispatch_start_acceptance_fk', columns: [table.acceptanceEvidenceId], foreignColumns: [policyAcceptanceEvents.id] }),
])

// Topic 7.8.1. Provisioning and the observation ledger are owner-only.
const commerceAccess = pgSchema('commerce_access')
const providerEnvironment = () => governanceEnvironment('environment').notNull()
const providerMerchantId = () => uuid('merchant_account_id').notNull()
const providerGeneration = () => bigint('generation', { mode: 'bigint' }).notNull()
const providerTime = (name: string) => timestamp(name, { withTimezone: true })

export const providerVerifierLogins = commerceAccess.table('provider_verifier_logins', {
  loginName: pgName('login_name').primaryKey(),
  environment: providerEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  evidenceClass: text('evidence_class').notNull(),
  enabled: boolean('enabled').notNull().default(false),
}, (table) => [
  check('provider_verifier_login_scope', sql`${table.environment} IN ('test', 'development')
    AND ${table.deploymentId} ~ '^[a-z0-9][a-z0-9.-]{1,63}$'
    AND ${table.evidenceClass} IN ('fixture', 'dodo_test')`),
])

export const providerMerchantBindings = commerceAccess.table('provider_merchant_bindings', {
  environment: providerEnvironment(),
  deploymentId: text('deployment_id').notNull(),
  merchantAccountId: providerMerchantId(),
  provider: text('provider').notNull(),
  apiCredentialRef: text('api_credential_ref').notNull(),
  webhookSecretRef: text('webhook_secret_ref').notNull(),
  generation: providerGeneration(),
  evidenceClass: text('evidence_class').notNull(),
  provisioningRef: text('provisioning_ref').notNull(),
  revokedAt: providerTime('revoked_at'),
}, (table) => [
  primaryKey({ columns: [table.environment, table.deploymentId, table.merchantAccountId],
    name: 'provider_merchant_bindings_pkey' }),
  foreignKey({ name: 'provider_merchant_binding_merchant_fk', columns: [table.environment, table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id] }).onDelete('restrict'),
  check('provider_merchant_binding_shape', sql`${table.environment} IN ('test', 'development')
    AND ${table.deploymentId} ~ '^[a-z0-9][a-z0-9.-]{1,63}$' AND ${table.provider} = 'dodo'
    AND ${table.generation} > 0 AND ${table.evidenceClass} IN ('fixture', 'dodo_test')
    AND ${table.apiCredentialRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND ${table.webhookSecretRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND ${table.provisioningRef} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
    AND (${table.revokedAt} IS NULL OR isfinite(${table.revokedAt}))`),
])

export const providerWebhookKeysets = commerceAccess.table('provider_webhook_keysets', {
  environment: providerEnvironment(),
  merchantAccountId: providerMerchantId(),
  generation: providerGeneration(),
  currentSlotRef: text('current_slot_ref').notNull(),
  previousSlotRef: text('previous_slot_ref'),
  rotatedAt: providerTime('rotated_at'),
  previousRevokedAt: providerTime('previous_revoked_at'),
  currentRevokedAt: providerTime('current_revoked_at'),
}, (table) => [
  primaryKey({ columns: [table.environment, table.merchantAccountId], name: 'provider_webhook_keysets_pkey' }),
  foreignKey({ name: 'provider_webhook_keyset_merchant_fk', columns: [table.environment, table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id] }).onDelete('restrict'),
  check('provider_webhook_keyset_shape', sql`${table.environment} IN ('test', 'development') AND ${table.generation} > 0
    AND ${table.currentSlotRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND ((${table.previousSlotRef} IS NULL AND ${table.rotatedAt} IS NULL AND ${table.previousRevokedAt} IS NULL)
      OR (${table.previousSlotRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
        AND ${table.previousSlotRef} <> ${table.currentSlotRef}
        AND ${table.rotatedAt} IS NOT NULL AND isfinite(${table.rotatedAt})))
    AND (${table.currentRevokedAt} IS NULL OR isfinite(${table.currentRevokedAt}))
    AND (${table.previousRevokedAt} IS NULL OR isfinite(${table.previousRevokedAt}))`),
])

// P1-3: every slot that leaves the live keyset row is retired here for the
// merchant's lifetime; a retired slot reference never serves again.
export const providerWebhookSlotHistory = commerceAccess.table('provider_webhook_slot_history', {
  environment: providerEnvironment(),
  merchantAccountId: providerMerchantId(),
  slotRef: text('slot_ref').notNull(),
  generation: providerGeneration(),
  retiredAt: providerTime('retired_at').notNull(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.merchantAccountId, table.slotRef],
    name: 'provider_webhook_slot_history_pkey' }),
  foreignKey({ name: 'provider_webhook_slot_history_merchant_fk', columns: [table.environment, table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id] }).onDelete('restrict'),
  check('provider_webhook_slot_history_shape', sql`${table.environment} IN ('test', 'development')
    AND ${table.slotRef} ~ '^[a-z][a-z0-9.-]{0,63}$'
    AND ${table.generation} > 0 AND isfinite(${table.retiredAt})`),
])

export const providerIngressObservations = commerceAccess.table('provider_ingress_observations', {
  id: uuid('id').primaryKey().defaultRandom(),
  environment: providerEnvironment(),
  merchantAccountId: providerMerchantId(),
  providerEventId: text('provider_event_id').notNull(),
  source: text('source').notNull(),
  providerType: text('provider_type').notNull(),
  transactionRef: text('transaction_ref').notNull(),
  occurredAt: providerTime('occurred_at').notNull(),
  providerVersion: providerTime('provider_version'),
  payloadDigest: bytea('payload_digest').notNull(),
  reason: text('reason').notNull(),
  observedFacts: jsonb('observed_facts').notNull(),
  originalEventId: uuid('original_event_id'),
  originalObservationId: uuid('original_observation_id'),
  canonicalDisputeEventId: uuid('canonical_dispute_event_id'),
  receivedAt: providerTime('received_at').notNull(),
}, (table): PgTableExtraConfigValue[] => [
  foreignKey({ name: 'provider_observation_merchant_fk', columns: [table.environment, table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id] }).onDelete('restrict'),
  foreignKey({ name: 'provider_observation_original_event_fk', columns: [table.merchantAccountId, table.originalEventId],
    foreignColumns: [webhookEvents.merchantAccountId, webhookEvents.id] }).onDelete('restrict'),
  foreignKey({ name: 'provider_observation_original_observation_fk', columns: [table.merchantAccountId, table.originalObservationId],
    foreignColumns: [table.merchantAccountId, table.id] }).onDelete('restrict'),
  foreignKey({ name: 'provider_observation_dispute_event_fk', columns: [table.merchantAccountId, table.canonicalDisputeEventId],
    foreignColumns: [webhookEvents.merchantAccountId, webhookEvents.id] }).onDelete('restrict'),
  unique('provider_observation_merchant_id').on(table.merchantAccountId, table.id),
  uniqueIndex('provider_observation_original_key').on(table.merchantAccountId, table.providerEventId)
    .where(sql`${table.originalEventId} IS NULL AND ${table.originalObservationId} IS NULL`),
  unique('provider_observation_variant_key').on(table.merchantAccountId, table.providerEventId, table.providerType,
    table.transactionRef, table.occurredAt, table.providerVersion, table.payloadDigest, table.reason,
    table.observedFacts, table.originalEventId, table.originalObservationId, table.canonicalDisputeEventId).nullsNotDistinct(),
  index('provider_observation_comparison_idx').on(table.environment, table.receivedAt, table.id),
  check('provider_observation_shape', sql`${table.environment} IN ('test', 'development')
    AND ((${table.source} = 'webhook' AND ${table.providerEventId} ~ '^dodo:w:[0-9a-f]{64}$')
      OR (${table.source} = 'reconciliation' AND ${table.providerEventId} ~ '^dodo:r:[0-9a-f]{64}$'))
    AND ${table.providerType} ~ '^[a-z][a-z0-9_.]{0,63}$'
    AND octet_length(${table.transactionRef}) BETWEEN 1 AND 256
    AND octet_length(${table.payloadDigest}) = 32
    AND isfinite(${table.occurredAt}) AND isfinite(${table.receivedAt})
    AND (${table.providerVersion} IS NULL OR isfinite(${table.providerVersion}))
    AND num_nonnulls(${table.originalEventId}, ${table.originalObservationId}) <= 1
    AND ((${table.reason} = 'identity_conflict') = (num_nonnulls(${table.originalEventId}, ${table.originalObservationId}) = 1))
    AND ((${table.reason} IN ('equivalent_dispute_version','dispute_version_conflict')) = (${table.canonicalDisputeEventId} IS NOT NULL))
    AND ${table.reason} IN ('unsupported_tax','refund_total_unverified','dispute_outcome_unverified',
      'provider_version_unverified','identity_conflict','equivalent_dispute_version','dispute_version_conflict')
    AND jsonb_typeof(${table.observedFacts}) = 'object' AND octet_length(${table.observedFacts}::text) <= 1024`),
])

export const providerDisputeVersions = commerceAccess.table('provider_dispute_versions', {
  environment: providerEnvironment(),
  merchantAccountId: providerMerchantId(),
  transactionRef: text('transaction_ref').notNull(),
  caseRef: text('case_ref').notNull(),
  verifiedVersion: providerTime('verified_version').notNull(),
  eventType: text('event_type').notNull(),
  facts: jsonb('facts').notNull(),
  proofDigest: bytea('proof_digest').notNull(),
  eventId: uuid('event_id').notNull(),
}, (table) => [
  primaryKey({ columns: [table.environment, table.merchantAccountId, table.transactionRef, table.caseRef, table.verifiedVersion],
    name: 'provider_dispute_versions_pkey' }),
  foreignKey({ name: 'provider_dispute_merchant_fk', columns: [table.environment, table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.environment, paymentMerchantAccounts.id] }).onDelete('restrict'),
  foreignKey({ name: 'provider_dispute_original_fk', columns: [table.merchantAccountId, table.eventId],
    foreignColumns: [webhookEvents.merchantAccountId, webhookEvents.id] }).onDelete('restrict'),
  unique('provider_dispute_event_unique').on(table.eventId),
  check('provider_dispute_version_shape', sql`${table.environment} IN ('test', 'development')
    AND octet_length(${table.transactionRef}) BETWEEN 1 AND 256
    AND octet_length(${table.caseRef}) BETWEEN 1 AND 256 AND isfinite(${table.verifiedVersion})
    AND ${table.eventType} IN ('dispute.opened', 'dispute.won', 'dispute.lost')
    AND jsonb_typeof(${table.facts}) = 'object' AND octet_length(${table.facts}::text) <= 1024
    AND octet_length(${table.proofDigest}) = 32`),
])

// Topic 12.3 §5.2 (checkpoint 12.3.2, approved D8): the provenance-only dispatch
// request record. Insert-only and immutable for the financial evidence retention
// period; the closed representation stores only the destination base and the
// fixed derivation inputs. No provider-hosted buyer URL, response body, payment
// instrument, contact detail, signing material, reusable token, raw claim or
// arbitrary metadata is stored.
export const dodoDispatchRequests = commerceAccess.table('dodo_dispatch_requests', {
  checkoutId: uuid('checkout_id').primaryKey().references(() => checkouts.id),
  invocationId: uuid('invocation_id').notNull(),
  startAt: timestamp('start_at', { withTimezone: true }).notNull(),
  planDigest: text('plan_digest').notNull(),
  sendBy: timestamp('send_by', { withTimezone: true }).notNull(),
  deadlineMs: bigint('deadline_ms', { mode: 'bigint' }).notNull(),
  publicationId: uuid('publication_id').notNull(),
  bindingGeneration: bigint('binding_generation', { mode: 'bigint' }).notNull(),
  scopeVersion: integer('scope_version').notNull(),
  scopeDigest: text('scope_digest').notNull(),
  encodingVersion: integer('encoding_version').notNull(),
  providerOrigin: text('provider_origin').notNull(),
  method: text('method').notNull(),
  path: text('path').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  providerProductRef: text('provider_product_ref').notNull(),
  ttlMinutes: integer('ttl_minutes').notNull(),
  returnUrlBase: text('return_url_base').notNull(),
  providerRequestDigest: text('provider_request_digest').notNull(),
  merchantAccountId: uuid('merchant_account_id').notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
}, (table) => [
  foreignKey({ name: 'dodo_dispatch_requests_publication_fk', columns: [table.publicationId],
    foreignColumns: [configPublications.id] }),
  foreignKey({ name: 'dodo_dispatch_requests_merchant_fk', columns: [table.merchantAccountId],
    foreignColumns: [paymentMerchantAccounts.id] }),
  check('dodo_dispatch_requests_shape', sql`
    ${table.scopeVersion} = 1 and ${table.encodingVersion} = 1
      and ${table.planDigest} ~ '^[0-9a-f]{64}$' and ${table.scopeDigest} ~ '^[0-9a-f]{64}$'
      and ${table.providerRequestDigest} ~ '^[0-9a-f]{64}$'
      and ${table.deadlineMs} > 0 and ${table.bindingGeneration} > 0
      and ${table.ttlMinutes} between 15 and 1440
      and ${table.method} = 'POST' and ${table.path} = '/checkouts'
      and ${table.idempotencyKey} = 'checkout:' || ${table.checkoutId}::text
      and octet_length(${table.providerProductRef}) between 1 and 256
      and octet_length(${table.returnUrlBase}) between 1 and 2048
      and octet_length(${table.providerOrigin}) between 8 and 256
      and ${table.providerOrigin} like 'https://%'
      and ${table.returnUrlBase} like 'https://%'
      and position('?' in ${table.returnUrlBase}) = 0 and position('#' in ${table.returnUrlBase}) = 0
      and position('@' in ${table.returnUrlBase}) = 0
      and isfinite(${table.startAt}) and isfinite(${table.sendBy}) and isfinite(${table.recordedAt})`),
])
