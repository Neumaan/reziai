import { createHash, randomUUID } from 'node:crypto'
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm'
import {
  bootstrapApprovalSchema, bootstrapInput, delegatedPermissions, grantInput, permissionKey, policyActivationInput, publicationBootstrapApprovalSchema, revokeInput, roleId as roleIdSchema,
  settingsSections, transferInput,
} from '@resume-studio/config/governance'
import type { GovernancePolicy, Permission, SettingsAction, SettingsSection } from '@resume-studio/config/governance'
import { commerceApprovalInput, commerceTransitionDigest, sameCommercePolicyContent, versionCommercePolicy } from '@resume-studio/config/commerce-route'
import { sameCommerceOffersContent, summarizeCommerceOffers } from '@resume-studio/config/commerce-offers'
import type { readCommerceCredentials } from '@resume-studio/config/commerce-deployment'
import { rollbackEligibilityPolicy, sameEligibilityPolicyContent } from '@resume-studio/config/eligibility-policy'
import { rollbackLegalPolicy, sameLegalPolicyContent } from '@resume-studio/config/legal-policy'
import {
  draftCommerceQualifications, draftEligibilityQualifications, draftLegalQualification, draftQualification, draftSections, publicationDiff,
  publishGovernanceInput, publishSettingsInput, rollbackSettingsInput, settingsHistoryInput, validateDraft,
  versionDraftPolicies,
} from '@resume-studio/config/draft'
import { baseReference, decodeRuntime, decodeRuntimeForRead, privacyQualificationId, readRuntime } from '@resume-studio/config/runtime'
import type { BaseReference, PublicationReference, RuntimeContext, RuntimePolicies, RuntimeSnapshot } from '@resume-studio/config/runtime'
import type { connectDatabase } from './client.ts'
import { scopeTransaction } from './identity.ts'
import type { Identity, IdentityContext, IdentityTransaction } from './identity.ts'
import type { PublishedSnapshot } from './publication.ts'
import { createPublicationStore, createRegistryContext } from './publication.ts'
import { operatorActions, privilegedRoleAssignments as assignments, releaseApprovals, releaseOwnerDesignations as designations,
  sellerTransitions, settlementReconciliations } from './schema.ts'

type Database = ReturnType<typeof connectDatabase>['db']
type Tx = IdentityTransaction
type Assignment = typeof assignments.$inferSelect
type Actor = IdentityContext & { identity: Identity; accountId: string; identityPolicyVersion?: string }
type Status = 'invalid_request' | 'access_denied' | 'not_found' | 'conflict' | 'unavailable'
type LocalEnvironment = 'test' | 'development'

export class GovernanceError extends Error {
  readonly status: Status

  constructor(status: Status) {
    super(status)
    this.status = status
    this.name = 'GovernanceError'
  }
}

function requireCondition(condition: unknown, status: Status): asserts condition {
  if (!condition) throw new GovernanceError(status)
}

function canonicalJSON(input: unknown) {
  return JSON.stringify(input, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
  })
}

function fingerprint(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

function componentVersions(policies?: RuntimePolicies) {
  return {
    presentation: policies?.presentation.version ?? null,
    identity: policies?.identity?.policy.version ?? null,
    governance: policies?.governance?.version ?? null,
    privacy: policies?.privacy?.version ?? null,
    eligibility: policies?.eligibility?.version ?? null,
    legal: policies?.legal?.version ?? null,
    commerce: policies?.commerce?.version ?? null,
  }
}

function summarize(sections: readonly (SettingsSection | 'governance')[], next: RuntimePolicies, previous?: RuntimePolicies) {
  const before = componentVersions(previous)
  const after = componentVersions(next)
  const offers = sections.includes('commerce') ? summarizeCommerceOffers(previous?.commerce?.offers, next.commerce?.offers) : undefined
  const base = {
    sections,
    versions: sections.map((section) => ({ section, before: before[section], after: after[section] })),
    ...(offers ? { offers } : {}),
  }
  if (!sections.includes('eligibility')) return base
  const priorMarkets = new Map((previous?.eligibility?.markets ?? []).map((entry) => [entry.code, entry.policyVersion]))
  const nextMarkets = new Map((next.eligibility?.markets ?? []).map((entry) => [entry.code, entry.policyVersion]))
  const codes = [...new Set([...priorMarkets.keys(), ...nextMarkets.keys()])].sort()
  const markets = codes.map((code) => ({
    code,
    before: priorMarkets.get(code) ?? null,
    after: nextMarkets.get(code) ?? null,
  })).filter((entry) => entry.before !== entry.after)
  return markets.length ? { ...base, markets } : base
}

function ensureTime(context: IdentityContext) {
  if (context.signal.aborted || Date.now() >= context.deadline) throw new GovernanceError('unavailable')
}

function has(permissions: readonly Permission[], needed: Permission) {
  return permissions.some((permission) => permissionKey(permission) === permissionKey(needed))
}

function rolesFor(policy: GovernancePolicy, rows: readonly Assignment[], accountId: string) {
  return rows.filter((row) => row.accountId === accountId).map((row) => {
    const role = policy.roles.find(({ id }) => id === row.roleId)
    requireCondition(role?.kind === row.roleKind, 'unavailable')
    return role
  })
}
function ownerRoles(policy: GovernancePolicy, rows: readonly Assignment[], accountId: string) {
  return rolesFor(policy, rows, accountId).filter((role) => role.kind === 'founder' && policy.ownerRoles.includes(role.id))
}
function isFounder(policy: GovernancePolicy, rows: readonly Assignment[], accountId: string) {
  return rolesFor(policy, rows, accountId).some(({ kind }) => kind === 'founder')
}
function isAdministrator(policy: GovernancePolicy, rows: readonly Assignment[], accountId: string) {
  return isFounder(policy, rows, accountId) &&
    rolesFor(policy, rows, accountId).some(({ permissions }) => has(permissions, { action: 'governance.policy.change' }))
}

type LocalGovernance = {
  environment: LocalEnvironment
  issuer: string
  deploymentId: string
  runtimeContext: RuntimeContext
  commerceCredentials?: ReturnType<typeof readCommerceCredentials>
}
type BootstrapAdapter = {
  approval: (tx: Tx, requestId: string) => Promise<unknown> | unknown
  currentPublication: (tx: Tx) => Promise<BaseReference | null>
  activate: (tx: Tx, candidate: RuntimeSnapshot) => Promise<void>
}

type FixtureGovernance = LocalGovernance & {
  currentRuntime: (tx: Tx) => Promise<unknown> | unknown
  founderEvidence: (tx: Tx, accountId: string) => Promise<string | undefined> | string | undefined
}

export function createPublicationGovernance(db: Database, deployment: LocalGovernance, authorityDb?: Database) {
  return createGovernanceCommands(db, deployment, createPublicationStore(db, deployment), undefined, authorityDb)
}

export function createGovernance(db: Database, deployment: FixtureGovernance, authorityDb?: Database) {
  return createGovernanceCommands(db, deployment, undefined, deployment, authorityDb)
}

function createGovernanceCommands(db: Database, deployment: LocalGovernance,
  publication?: ReturnType<typeof createPublicationStore>, fixture?: FixtureGovernance, authorityDb?: Database) {
  const { environment, issuer, deploymentId, runtimeContext } = deployment
  requireCondition((environment === 'test' || environment === 'development') &&
    environment === runtimeContext.environment && issuer === runtimeContext.identityDeployment?.issuer, 'unavailable')
  const currentFounderEvidence = publication ? publication.founderEvidence : fixture!.founderEvidence
  // Registry verification internal to the DB package: governance draft validation shares the
  // publication store projector's registryContext (assert_registry_route) instead of a store-
  // exposed surface (Topic 12.1 §2.2).
  const registryContext = publication ? createRegistryContext(deployment) : undefined

  function transact<T>(context: IdentityContext, write: boolean, run: (tx: Tx) => Promise<T>, connection = db) {
    return scopeTransaction(connection, context, async (tx) => {
      // The namespace and environment key also exist before any publication/designation row.
      const key = `resume-studio:configuration:${environment}`
      if (write) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
      else await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`)
      ensureTime(context)
      const result = await run(tx)
      ensureTime(context)
      return result
    }).catch((error: unknown) => {
      // Lock timeout, serialization failures, deadlocks and audit errors abort the entire transaction.
      if (error instanceof GovernanceError) throw error
      throw new GovernanceError('unavailable')
    })
  }

  async function releaseAuthority<T>(actor: Actor, run: (readTx: Tx, authorityTx: Tx) => Promise<T>) {
    requireCondition(authorityDb, 'unavailable')
    // The identity connection owns the exclusive environment lock. The governance
    // connection runs the existing authorization checks and only reads on this path.
    return transact(actor, true, (authorityTx) => scopeTransaction(db, actor, (readTx) =>
      run(readTx, authorityTx)), authorityDb)
  }

  async function checkDatabaseRole(connection: Pick<Database, 'execute'>, mode: 'runtime' | 'bootstrap') {
    const group = mode === 'runtime' ? 'resume_governance_runtime' : 'resume_governance_bootstrap'
    const other = mode === 'runtime' ? 'resume_governance_bootstrap' : 'resume_governance_runtime'
    const { rows } = await connection.execute<{ restricted: boolean }>(sql`
      select pg_has_role(current_user, ${group}::name, 'USAGE') and not pg_has_role(current_user, ${other}::name, 'MEMBER')
        and not exists (
          select from pg_roles where (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolname = 'resume_commerce_runtime')
            and pg_has_role(current_user, oid, 'MEMBER')
        ) and not exists (
          select from pg_class where oid in ('public.operator_actions'::regclass, 'public.privileged_role_assignments'::regclass,
            'public.release_owner_designations'::regclass, 'public.config_publications'::regclass,
            'public.active_config_publications'::regclass, 'public.config_bootstrap_approvals'::regclass,
            'public.identity_qualifications'::regclass, 'public.settings_versions'::regclass, 'public.catalog_versions'::regclass,
            'public.outbox_events'::regclass, 'public.governance_founder_eligibility'::regclass)
            and pg_has_role(current_user, relowner, 'USAGE')
        ) as restricted
    `)
    requireCondition(rows[0]?.restricted, 'unavailable')
  }

  async function activeAccounts(tx: Tx, accountIds: readonly string[]) {
    const ids = [...new Set(accountIds)].sort()
    if (!ids.length) return new Set<string>()
    const array = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]`
    const { rows } = await tx.execute<{ id: string }>(sql`select governance_access.active_accounts(${issuer}, ${array}) as id`)
    return new Set(rows.map(({ id }) => id))
  }

  async function activeAssignments(tx: Tx) {
    return tx.select().from(assignments).where(and(eq(assignments.environment, environment), isNull(assignments.revokedAt)))
      .orderBy(asc(assignments.accountId), asc(assignments.id))
  }

  async function owner(tx: Tx) {
    const [current] = await tx.select().from(designations).where(eq(designations.environment, environment))
    return current
  }

  async function operatorState(tx: Tx, actor: Actor, includeMembers = false, extra: readonly string[] = [],
    isolateOptionalPolicies = false) {
    requireCondition(actor.identity.issuer === issuer && actor.identity.provider === 'clerk', 'access_denied')
    // Read-only history queries isolate optional feature policies (including malformed offers)
    // from the unrelated records they project, while governance mutations keep the strict decode
    // and fail closed (Topic 12.1 §2.3).
    const published = await publication?.current(tx, isolateOptionalPolicies)
    const decoded = (isolateOptionalPolicies ? decodeRuntimeForRead : decodeRuntime)(
      publication ? published : await fixture?.currentRuntime(tx))
    requireCondition(decoded.success && decoded.data.source.kind === (publication ? 'published' : 'fixture'), 'unavailable')
    const runtime = decoded.data
    const runtimeValidation = publication ? await publication.context(tx, runtime.policies.identity?.qualification) : runtimeContext
    const projection = readRuntime(runtime, runtimeValidation)
    const policy = projection.governance
    requireCondition(policy && (!actor.identityPolicyVersion || actor.identityPolicyVersion === projection.identity?.policy.version),
      'unavailable')
    const currentOwner = await owner(tx)
    const [initialization] = await tx.select({ id: operatorActions.id }).from(operatorActions)
      .where(and(eq(operatorActions.environment, environment), eq(operatorActions.actionKind, 'bootstrap')))
    requireCondition(currentOwner && initialization, 'unavailable')
    const members = await activeAssignments(tx)
    const current = await activeAccounts(tx, [actor.accountId, ...extra,
      ...(includeMembers ? [currentOwner.accountId, ...members.map(({ accountId }) => accountId)] : [])])
    const { rows } = await tx.execute<{ outcome: string; account_id: string }>(
      sql`select * from identity_access.resolve_clerk_identity(${issuer}, ${actor.identity.subject})`,
    )
    requireCondition(current.has(actor.accountId) && rows[0]?.outcome === 'verified' && rows[0].account_id === actor.accountId, 'access_denied')
    ensureTime(actor)
    const roles = rolesFor(policy, members, actor.accountId)
    return { published, runtime, runtimeValidation, policy, members, current, currentOwner, roles, permissions: roles.flatMap(({ permissions }) => permissions) }
  }

  function enforceGovernanceContinuity(state: Awaited<ReturnType<typeof operatorState>>, next: readonly Assignment[]) {
    requireCondition(ownerRoles(state.policy, next, state.currentOwner.accountId).length, 'conflict')
    requireCondition([...state.current].some((id) => isAdministrator(state.policy, next, id)), 'conflict')
  }

  async function findRequest(tx: Tx, actorId: string, actionKind: string, requestId: string) {
    const [entry] = await tx.select().from(operatorActions).where(and(
      eq(operatorActions.environment, environment), eq(operatorActions.actorId, actorId),
      eq(operatorActions.actionKind, actionKind), eq(operatorActions.requestId, requestId),
    ))
    return entry
  }

  async function replay(tx: Tx, actorId: string, actionKind: string, requestId: string, digest: string) {
    const entry = await findRequest(tx, actorId, actionKind, requestId)
    if (!entry) return undefined
    requireCondition(entry.requestDigest === digest, 'conflict')
    return { auditId: entry.id, targetId: entry.targetId }
  }

  async function audit(tx: Tx, entry: Omit<typeof operatorActions.$inferInsert, 'environment' | 'resultCode'>) {
    const [record] = await tx.insert(operatorActions).values({ ...entry, environment, resultCode: 'committed' }).returning({
      auditId: operatorActions.id, targetId: operatorActions.targetId,
    })
    requireCondition(record, 'unavailable')
    return record
  }

  function parsePlan(input: unknown) {
    const plan = bootstrapInput.safeParse(input)
    requireCondition(plan.success && plan.data.deploymentId === deploymentId && plan.data.environment === environment, 'invalid_request')
    const snapshot = decodeRuntime(plan.data.runtime)
    requireCondition(snapshot.success && snapshot.data.source.kind === 'fixture' && snapshot.data.policies.governance, 'invalid_request')
    requireCondition(!snapshot.data.policies.commerce, 'invalid_request')
    if (publication) requireCondition(snapshot.data.policies.identity, 'invalid_request')
    if (!publication) readRuntime(snapshot.data, runtimeContext)
    return { ...plan.data, runtime: snapshot.data }
  }

  function assertSettingsScope(state: Awaited<ReturnType<typeof operatorState>>, action: SettingsAction, sections: readonly SettingsSection[]) {
    requireCondition(sections.length && sections.every((section) => has(state.permissions, { action, section })), 'access_denied')
  }

  function newPublication(current: PublishedSnapshot, policies: RuntimePolicies, reuse?: PublishedSnapshot,
    freshSettings = false) {
    requireCondition(publication, 'unavailable')
    const version = current.source.publication.version + 1
    // Topic 12.1 §2.2: an offers change publishes a fresh catalog version and freezes new
    // catalog_prices rows for it; publications that keep the offer content re-use the active
    // catalog, so its frozen price rows stay pinned (I4). Rollback targets always keep the
    // same catalog through the unconditional F-08 guard, and the rollback guard itself
    // forbids offers changes in either direction.
    const offersChanged = !sameCommerceOffersContent(current.policies.commerce?.offers, policies.commerce?.offers)
    const catalog = reuse?.source.catalog ?? (offersChanged
      ? { id: randomUUID(), version: current.source.catalog.version + 1 }
      : current.source.catalog)
    return publication.candidate(policies, {
      kind: 'published', publication: { id: randomUUID(), version },
      settings: freshSettings || !reuse ? { id: randomUUID(), version } : reuse.source.settings,
      catalog,
    })
  }

  async function commitSettings(tx: Tx, actor: Actor, action: 'settings.publish' | 'settings.rollback',
    request: { requestId: string; reason: string; digest: string; commerceTransition?: { approvalId: string; reconciliations: Record<string, string> } },
    sections: readonly SettingsSection[],
    current: PublishedSnapshot, next: PublishedSnapshot, validation: RuntimeContext,
    state: Awaited<ReturnType<typeof operatorState>>) {
    requireCondition(publication, 'unavailable')
    const requiresPrivacy = sections.includes('privacy') && next.policies.privacy !== undefined
    const requiresEligibility = sections.includes('eligibility') && next.policies.eligibility !== undefined
    const requiresLegal = sections.includes('legal') && next.policies.legal !== undefined
    const changesCommerce = !sameCommercePolicyContent(current.policies.commerce, next.policies.commerce)
    requireCondition(changesCommerce === Boolean(request.commerceTransition), 'access_denied')
    const transition = request.commerceTransition && await prepareCommerceTransition(tx, actor, request, request.commerceTransition,
      current, next, validation, state)
    readRuntime(current, validation)
    readRuntime(next, validation)
    requireCondition(!requiresPrivacy || readRuntime(next, validation).privacy !== undefined, 'unavailable')
    requireCondition(!requiresEligibility || readRuntime(next, validation).eligibility?.markets.length ===
      next.policies.eligibility?.markets.length, 'unavailable')
    requireCondition(!requiresLegal || readRuntime(next, validation).legal !== undefined, 'unavailable')
    const receipt = await audit(tx, { actorId: actor.accountId, actionKind: action, targetId: next.source.publication.id,
      requestId: request.requestId, requestDigest: request.digest, reason: request.reason,
      changeSummary: summarize(sections, next.policies, current.policies),
    })
    await publication.write(tx, next, current, actor.accountId, receipt.auditId, request.commerceTransition?.approvalId)
    if (transition?.length) await tx.insert(sellerTransitions).values(transition)
    if (changesCommerce) await assertCommerceRoutes(tx, next, validation)
    readRuntime(current, validation)
    readRuntime(next, validation)
    requireCondition(!requiresPrivacy || readRuntime(next, validation).privacy !== undefined, 'unavailable')
    requireCondition(!requiresEligibility || readRuntime(next, validation).eligibility?.markets.length ===
      next.policies.eligibility?.markets.length, 'unavailable')
    requireCondition(!requiresLegal || readRuntime(next, validation).legal !== undefined, 'unavailable')
    return receipt
  }

  async function assertCommerceRoutes(tx: Tx, next: PublishedSnapshot, validation: RuntimeContext) {
    if (!next.policies.commerce) return
    const commerce = readRuntime(next, validation).commerce
    requireCondition(commerce && (!next.policies.commerce.offers || commerce.offers), 'unavailable')
    for (const route of next.policies.commerce.routes) {
      const evidence = validation.commerceQualifications?.find(({ id }) => id === route.qualification)
      const { rows } = await tx.execute<{ qualified: boolean; api_credential_ref: string; webhook_secret_ref: string }>(sql`
        select commerce_access.assert_registry_route(${environment}, ${deploymentId},
          ${JSON.stringify(route)}::jsonb, ${JSON.stringify(evidence ?? null)}::jsonb) as qualified,
          m.api_credential_ref, m.webhook_secret_ref
        from public.payment_merchant_accounts m where m.environment = ${environment} and m.id = ${route.merchantAccountId}
      `)
      requireCondition(rows[0]?.qualified === true, 'unavailable')
      requireCondition(deployment.commerceCredentials?.matches(route.provider, rows[0].api_credential_ref,
        rows[0].webhook_secret_ref), 'unavailable')
    }
  }

  async function prepareCommerceTransition(tx: Tx, actor: Actor, request: { requestId: string; reason: string },
    transition: { approvalId: string; reconciliations: Record<string, string> },
    current: PublishedSnapshot, next: PublishedSnapshot, validation: RuntimeContext,
    state: Awaited<ReturnType<typeof operatorState>>) {
    const [approval] = await tx.select().from(releaseApprovals).where(and(
      eq(releaseApprovals.environment, environment), eq(releaseApprovals.id, transition.approvalId),
    ))
    const designation = state.currentOwner
    requireCondition(approval?.authorityIssuedAt && designation && approval.signerAccountId === designation.accountId &&
      approval.designationVersion === designation.version && approval.deploymentId === deploymentId &&
      approval.purpose === 'commerce-transition' && approval.publicationId === current.source.publication.id &&
      approval.catalogId === current.source.catalog.id && approval.targetEvidenceDigest === commerceTransitionDigest(
        current.policies.commerce, next.policies.commerce, transition.reconciliations,
      ), 'access_denied')
    requireCondition(ownerRoles(state.policy, state.members, designation.accountId).length &&
      state.current.has(designation.accountId), 'access_denied')
    await assertCommerceRoutes(tx, next, validation)

    const sources = new Map(current.policies.commerce?.routes.map((route) => [route.routeKey, route]))
    const targets = new Map(next.policies.commerce?.routes.map((route) => [route.routeKey, route]))
    const rows: (typeof sellerTransitions.$inferInsert)[] = []
    const usedReconciliations = new Set<string>()
    for (const key of [...new Set([...sources.keys(), ...targets.keys()])].sort()) {
      const source = sources.get(key)
      const target = targets.get(key)
      if (source?.routeVersionId === target?.routeVersionId) continue
      const outgoingReconciliationId = source && transition.reconciliations[source.routeVersionId]
      if (source) {
        requireCondition(outgoingReconciliationId, 'access_denied')
        const [reconciled] = await tx.select().from(settlementReconciliations).where(and(
          eq(settlementReconciliations.environment, environment), eq(settlementReconciliations.id, outgoingReconciliationId),
        ))
        requireCondition(reconciled?.state === 'verified' && reconciled.routeVersionId === source.routeVersionId &&
          reconciled.merchantAccountId === source.merchantAccountId && reconciled.verifiedAt <= approval.approvedAt, 'access_denied')
        usedReconciliations.add(source.routeVersionId)
      }
      rows.push({ environment, sourceRouteVersionId: source?.routeVersionId, targetRouteVersionId: target?.routeVersionId,
        expectedPublicationId: current.source.publication.id, outgoingReconciliationId, releaseApprovalId: approval.id,
        requestId: request.requestId, actorId: actor.accountId, reason: request.reason, cutoverPublicationId: next.source.publication.id })
    }
    requireCondition(usedReconciliations.size === Object.keys(transition.reconciliations).length, 'invalid_request')
    return rows
  }

  function applyPolicy(actor: Actor, proposal: unknown, legacy?: {
    expected: BaseReference
    usedRoleIds: (tx: Tx) => Promise<ReadonlySet<string>>
    commit: (tx: Tx, policy: GovernancePolicy, receipt: { auditId: string; targetId: string }) => Promise<void>
  }) {
    return transact(actor, true, async (tx) => {
      const state = await operatorState(tx, actor, true)
      const published = state.published
      const action = 'governance.policy.change'
      requireCondition(isFounder(state.policy, state.members, actor.accountId) && has(state.permissions, { action }), 'access_denied')
      const authored = published ? publishGovernanceInput.safeParse(proposal) : undefined
      if (published) requireCondition(authored?.success, 'invalid_request')
      const input = authored?.success ? {
        requestId: authored.data.requestId, reason: authored.data.reason, targetId: randomUUID(),
        policy: { ...authored.data.policy, version: randomUUID(), environment },
      } : proposal
      const parsed = policyActivationInput.safeParse(input)
      requireCondition(parsed.success && parsed.data.policy.environment === environment, 'invalid_request')
      const { policy: next, reason, requestId, targetId } = parsed.data
      const expected = authored?.success ? authored.data.expectedActivePublication : legacy?.expected
      const digest = authored?.success ?
        fingerprint(canonicalJSON({ expected, reason, policy: { ...next, version: undefined } })) :
        fingerprint({ expected, targetId, policy: next, reason })
      const previousReceipt = await replay(tx, actor.accountId, action, requestId, digest)
      if (previousReceipt) return previousReceipt
      requireCondition(canonicalJSON(baseReference(state.runtime)) === canonicalJSON(expected), 'conflict')
      requireCondition(next.version !== state.policy.version, 'invalid_request')
      if (published) requireCondition(canonicalJSON({ ...next, version: undefined }) !==
        canonicalJSON({ ...state.policy, version: undefined }), 'invalid_request')
      const historical = published ? await publication!.usedRoleIds(tx) : await legacy!.usedRoleIds(tx)
      for (const role of next.roles) {
        const previousRole = state.policy.roles.find(({ id }) => id === role.id)
        requireCondition(previousRole ? role.kind === previousRole.kind : !historical.has(role.id), 'conflict')
        const priorDelegation = previousRole ? delegatedPermissions(state.policy, [previousRole]) : []
        requireCondition(delegatedPermissions(next, [role]).every((permission) => has(priorDelegation, permission) ||
          has(state.permissions, permission)), 'access_denied')
      }
      requireCondition(state.members.every((row) => next.roles.some((role) => role.id === row.roleId && role.kind === row.roleKind)), 'conflict')
      const nextActorRoles = rolesFor(next, state.members, actor.accountId)
      requireCondition(nextActorRoles.flatMap(({ permissions }) => permissions)
        .every((permission) => has(state.permissions, permission)), 'access_denied')
      const previousDelegation = delegatedPermissions(state.policy, state.roles)
      requireCondition(delegatedPermissions(next, nextActorRoles)
        .every((permission) => has(previousDelegation, permission)), 'access_denied')
      const addedOwnerRoles = next.ownerRoles.filter((id) => !state.policy.ownerRoles.includes(id))
      requireCondition(addedOwnerRoles.every((id) => !state.roles.some((role) => role.id === id) &&
        has(state.permissions, { action: 'governance.role.grant', role: id })), 'access_denied')
      requireCondition(state.current.has(state.currentOwner.accountId) &&
        ownerRoles(next, state.members, state.currentOwner.accountId).length &&
        [...state.current].some((id) => isAdministrator(next, state.members, id)), 'conflict')
      ensureTime(actor)
      const activation = published && newPublication(published, { ...published.policies, governance: next })
      if (activation) readRuntime(activation, state.runtimeValidation)
      const receipt = await audit(tx, { actorId: actor.accountId, actionKind: action,
        targetId: activation?.source.publication.id ?? targetId, requestId, reason, requestDigest: digest,
        changeSummary: { priorPolicyVersion: state.policy.version, policyVersion: next.version },
      })
      if (activation && published) {
        await publication!.write(tx, activation, published, actor.accountId, receipt.auditId)
        readRuntime(activation, state.runtimeValidation)
      } else {
        await legacy!.commit(tx, next, receipt)
      }
      return receipt
    })
  }

  return {
    environment,
    issuer,
    checkReadiness: () => checkDatabaseRole(db, 'runtime'),

    readPublishedRuntime: publication?.read,

    bootstrap(context: IdentityContext, input: unknown, adapter?: BootstrapAdapter) {
      return transact(context, true, async (tx) => {
        await checkDatabaseRole(tx, 'bootstrap')
        const plan = parsePlan(input)
        const stored = await publication?.approval(tx, plan.requestId)
        const checked = publication ? publicationBootstrapApprovalSchema.safeParse(stored && {
          kind: 'local-publication', approverId: stored.approverId, reference: stored.reference, executor: stored.executor,
          expiresAtMs: stored.expiresAt.getTime(), current: !stored.revokedAt, plan: stored.plan,
        }) : bootstrapApprovalSchema.safeParse(await adapter?.approval(tx, plan.requestId))
        requireCondition(checked.success && checked.data.current && checked.data.expiresAtMs > Date.now(), 'access_denied')
        const approval = checked.data
        const approved = parsePlan(approval.plan)
        const digest = fingerprint(publication ? canonicalJSON(plan) : plan)
        requireCondition(fingerprint(publication ? canonicalJSON(approved) : approved) === digest, 'access_denied')
        const requestDigest = fingerprint({ digest, approval: approval.reference, executor: approval.executor })
        const people = await activeAccounts(tx, [approval.approverId, plan.ownerId, ...plan.grants.map(({ accountId }) => accountId)])
        requireCondition(people.has(approval.approverId), 'access_denied')
        const previous = await replay(tx, approval.approverId, 'bootstrap', plan.requestId, requestDigest)
        if (previous && !publication) return previous
        if (previous) requireCondition(stored?.consumedAuditId === previous.auditId, 'unavailable')
        else {
          requireCondition(!stored?.consumedAuditId, 'unavailable')
          const [anyAudit] = await tx.select({ id: operatorActions.id }).from(operatorActions)
            .where(eq(operatorActions.environment, environment)).limit(1)
          const [anyAssignment] = await tx.select({ id: assignments.id }).from(assignments)
            .where(eq(assignments.environment, environment)).limit(1)
          requireCondition(!anyAudit && !anyAssignment && !await owner(tx) &&
            (publication ? await publication.isEmpty(tx) : await adapter?.currentPublication(tx) === null), 'conflict')
        }
        const policy = plan.runtime.policies.governance!
        const rows: (typeof assignments.$inferInsert)[] = []
        for (const grant of plan.grants) {
          const role = policy.roles.find(({ id }) => id === grant.roleId)
          requireCondition(people.has(grant.accountId) && role, 'not_found')
          if (role.kind === 'founder') {
            requireCondition(grant.founderEvidence && grant.founderEvidence ===
              await currentFounderEvidence(tx, grant.accountId), 'access_denied')
          } else requireCondition(!grant.founderEvidence, 'invalid_request')
          rows.push({ environment, accountId: grant.accountId, roleId: role.id, roleKind: role.kind, grantedBy: approval.approverId })
        }
        const initialOwner = rows.some((row) => row.accountId === plan.ownerId && policy.ownerRoles.includes(row.roleId))
        const administrators = new Set(policy.roles.filter(({ permissions }) =>
          has(permissions, { action: 'governance.policy.change' })).map(({ id }) => id))
        const administrator = rows.some((row) => row.roleKind === 'founder' &&
          rows.some((other) => other.accountId === row.accountId && administrators.has(other.roleId)))
        requireCondition(initialOwner && administrator, 'conflict')
        ensureTime(context)
        requireCondition(approval.expiresAtMs > Date.now(), 'access_denied')
        if (previous) {
          const current = await publication!.current(tx)
          readRuntime(current, await publication!.context(tx, current.policies.identity?.qualification,
            current.policies.privacy ? privacyQualificationId : undefined,
            current.policies.legal?.qualification,
            ...(current.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? [])))
          return previous
        }
        const initial = publication?.candidate(plan.runtime.policies, {
          kind: 'published', publication: { id: randomUUID(), version: 1 }, settings: { id: randomUUID(), version: 1 },
          catalog: { id: randomUUID(), version: 1 },
        })
        const eligibility = initial && await publication!.context(tx,
          initial.policies.identity?.qualification,
          initial.policies.privacy ? privacyQualificationId : undefined,
          initial.policies.legal?.qualification,
          ...(initial.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []))
        if (initial && eligibility) {
          const projection = readRuntime(initial, eligibility)
          requireCondition(!initial.policies.privacy || projection.privacy !== undefined, 'unavailable')
          requireCondition(!initial.policies.eligibility ||
            projection.eligibility?.markets.length === initial.policies.eligibility.markets.length, 'unavailable')
          requireCondition(!initial.policies.legal || projection.legal !== undefined, 'unavailable')
        }

        const granted = await tx.insert(assignments).values(rows).returning()
        requireCondition(granted.length === rows.length, 'unavailable')
        const [designation] = await tx.insert(designations).values({ environment, accountId: plan.ownerId, version: 1 })
          .returning({ version: designations.version })
        requireCondition(designation, 'unavailable')
        const receipt = await audit(tx, { actorId: approval.approverId, actionKind: 'bootstrap', targetId: plan.ownerId,
          requestId: plan.requestId, requestDigest,
          reason: plan.reason, changeSummary: { ...(initial ? summarize(
            [...settingsSections.filter((section) => initial.policies[section] !== undefined), 'governance'], initial.policies,
          ) : {}), deploymentId, approval: approval.reference, executor: approval.executor,
            policyVersion: policy.version, designationVersion: 1, assignments: granted.map(({ id, accountId, roleId }) => ({
              id, accountId, roleId, founderEvidence: plan.grants.find((grant) =>
                grant.accountId === accountId && grant.roleId === roleId)?.founderEvidence,
            })) },
        })
        if (initial && eligibility) {
          await publication!.write(tx, initial, null, approval.approverId, receipt.auditId)
          for (const grant of plan.grants) {
            if (grant.founderEvidence) requireCondition(grant.founderEvidence ===
              await currentFounderEvidence(tx, grant.accountId), 'access_denied')
          }
          await publication!.consume(tx, plan.requestId, receipt.auditId)
          requireCondition(!initial.policies.privacy || readRuntime(initial, eligibility).privacy !== undefined, 'unavailable')
          requireCondition(!initial.policies.eligibility ||
            readRuntime(initial, eligibility).eligibility?.markets.length === initial.policies.eligibility.markets.length, 'unavailable')
          requireCondition(!initial.policies.legal || readRuntime(initial, eligibility).legal !== undefined, 'unavailable')
        } else {
          requireCondition(adapter, 'unavailable')
          await adapter.activate(tx, plan.runtime)
        }
        return receipt
      })
    },

    grant(actor: Actor, input: unknown) {
      return transact(actor, true, async (tx) => {
        const plan = grantInput.safeParse(input)
        requireCondition(plan.success, 'invalid_request')
        const { accountId, roleId, requestId, reason, expectedPolicy } = plan.data
        const state = await operatorState(tx, actor, true, [accountId])
        const action = 'governance.role.grant'
        requireCondition(accountId !== actor.accountId && has(state.permissions, { action, role: roleId }), 'access_denied')
        const role = state.policy.roles.find(({ id }) => id === roleId)
        requireCondition(role && state.current.has(accountId), 'not_found')
        // A delegate cannot be given a permission or delegation scope the grantor lacks.
        requireCondition(delegatedPermissions(state.policy, [role]).every((permission) =>
          has(state.permissions, permission)), 'access_denied')
        let founderEvidence: string | undefined
        if (role.kind === 'founder') {
          const evidence = roleIdSchema.safeParse(await currentFounderEvidence(tx, accountId))
          requireCondition(state.roles.some(({ kind }) => kind === 'founder') && evidence.success, 'access_denied')
          founderEvidence = evidence.data
        }
        const digest = fingerprint(plan.data)
        const previous = await replay(tx, actor.accountId, action, requestId, digest)
        if (previous) return previous
        requireCondition(expectedPolicy === state.policy.version && !state.members.some((row) =>
          row.accountId === accountId && row.roleId === roleId), 'conflict')
        ensureTime(actor)
        const [row] = await tx.insert(assignments).values({ environment, accountId, roleId, roleKind: role.kind,
          grantedBy: actor.accountId }).returning()
        return audit(tx, { actorId: actor.accountId, actionKind: action, targetId: row.id, requestId, reason, requestDigest: digest,
          changeSummary: { accountId, roleId, policyVersion: state.policy.version, founderEvidence } })
      })
    },

    revoke(actor: Actor, input: unknown) {
      return transact(actor, true, async (tx) => {
        const plan = revokeInput.safeParse(input)
        requireCondition(plan.success, 'invalid_request')
        const { assignmentId, requestId, reason, expectedPolicy } = plan.data
        const state = await operatorState(tx, actor, true)
        const action = 'governance.role.revoke'
        requireCondition(state.permissions.some((permission) => permission.action === action), 'access_denied')
        const [row] = await tx.select().from(assignments).where(and(eq(assignments.environment, environment), eq(assignments.id, assignmentId)))
        requireCondition(row && has(state.permissions, { action, role: row.roleId }), 'not_found')
        const digest = fingerprint(plan.data)
        const previous = await replay(tx, actor.accountId, action, requestId, digest)
        if (previous) return previous
        requireCondition(expectedPolicy === state.policy.version && !row.revokedAt, 'conflict')
        enforceGovernanceContinuity(state, state.members.filter(({ id }) => id !== assignmentId))
        ensureTime(actor)
        await tx.update(assignments).set({ revokedAt: new Date(), revokedBy: actor.accountId })
          .where(and(eq(assignments.environment, environment), eq(assignments.id, assignmentId), isNull(assignments.revokedAt)))
        return audit(tx, { actorId: actor.accountId, actionKind: action, targetId: assignmentId, requestId, reason, requestDigest: digest,
          changeSummary: { accountId: row.accountId, roleId: row.roleId, policyVersion: state.policy.version } })
      })
    },

    transfer(actor: Actor, input: unknown) {
      return releaseAuthority(actor, async (tx, authorityTx) => {
        const plan = transferInput.safeParse(input)
        requireCondition(plan.success, 'invalid_request')
        const { accountId, expectedDesignation, requestId, reason, expectedPolicy } = plan.data
        const state = await operatorState(tx, actor, true, [accountId])
        const action = 'governance.owner.transfer'
        requireCondition(state.roles.some(({ kind }) => kind === 'founder') && has(state.permissions, { action }), 'access_denied')
        requireCondition(state.current.has(accountId) && ownerRoles(state.policy, state.members, accountId).some(({ id }) =>
          has(state.permissions, { action: 'governance.role.grant', role: id })), 'not_found')
        const digest = fingerprint(plan.data)
        const previous = await replay(tx, actor.accountId, action, requestId, digest)
        if (previous) return previous
        const current = state.currentOwner
        requireCondition(expectedPolicy === state.policy.version && current.version === expectedDesignation, 'conflict')
        if (current.accountId === accountId) return { status: 'unchanged' as const }
        ensureTime(actor)
        const { rows } = await authorityTx.execute<{ auditId: string; targetId: string }>(sql`
          select audit_id as "auditId", target_id as "targetId" from governance_access.record_owner_transfer(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId},
            ${current.accountId}, ${accountId}, ${current.version}, ${state.policy.version}, ${requestId}, ${digest}, ${reason})
        `)
        requireCondition(rows[0], 'unavailable')
        return rows[0]
      })
    },

    governanceHistory(actor: Actor) {
      return transact(actor, false, async (tx) => {
        const state = await operatorState(tx, actor)
        requireCondition(has(state.permissions, { action: 'governance.history.read' }), 'access_denied')
        return tx.select({ id: operatorActions.id, actorId: operatorActions.actorId, action: operatorActions.actionKind,
          targetId: operatorActions.targetId, requestId: operatorActions.requestId, reason: operatorActions.reason,
          summary: operatorActions.changeSummary, occurredAt: operatorActions.occurredAt,
        }).from(operatorActions).where(and(eq(operatorActions.environment, environment),
          sql`${operatorActions.actionKind} in ('bootstrap', 'governance.role.grant', 'governance.role.revoke',
            'governance.owner.transfer', 'governance.policy.change')`))
          .orderBy(desc(operatorActions.occurredAt), desc(operatorActions.id)).limit(100)
      })
    },

    validateSettings(actor: Actor, json: string) {
      return transact(actor, false, async (tx) => {
        const state = await operatorState(tx, actor)
        const action = 'settings.validate'
        requireCondition(state.permissions.some((permission) => permission.action === action), 'access_denied')
        const sections = draftSections(json)
        requireCondition(sections, 'invalid_request')
        assertSettingsScope(state, action, sections)
        // Draft validation qualifies commerce routes against the authoritative route registry, so an
        // inactive merchant or superseded route version is reported here instead of only at commit
        // (Topic 12.1 §2.2; publication keeps asserting the registry in assertCommerceRoutes).
        const validation = publication && registryContext ? await registryContext(tx,
          state.runtime.policies.identity?.qualification, draftQualification(json),
          ...(state.runtime.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []),
          ...draftEligibilityQualifications(json), privacyQualificationId,
          state.runtime.policies.legal?.qualification, draftLegalQualification(json),
          ...draftCommerceQualifications(json))
          : state.runtimeValidation
        const result = validateDraft(json, { base: state.runtime, runtime: validation, allowedSections: sections })
        if (result.status !== 'valid') return result
        return { status: result.status, base: result.base, effects: result.effects }
      })
    },

    publishSettings(actor: Actor, input: unknown) {
      return transact(actor, true, async (tx) => {
        const parsed = publishSettingsInput.safeParse(input)
        requireCondition(parsed.success, 'invalid_request')
        const { requestId, proposal, commerceTransition } = parsed.data
        const state = await operatorState(tx, actor, Boolean(commerceTransition))
        requireCondition(publication && state.published, 'unavailable')
        const action = 'settings.publish'
        requireCondition(state.permissions.some((permission) => permission.action === action), 'access_denied')
        const { expectedActivePublication, reason } = proposal
        requireCondition(expectedActivePublication?.kind === 'published', 'invalid_request')
        const sections = proposal.changes.map(({ section }) => section)
        assertSettingsScope(state, action, sections)
        const changes = [...proposal.changes].sort((a, b) => a.section.localeCompare(b.section))
        const digest = fingerprint(canonicalJSON({ ...proposal, changes, ...(commerceTransition ? { commerceTransition } : {}) }))
        const previous = await replay(tx, actor.accountId, action, requestId, digest)
        if (previous) return previous
        const json = JSON.stringify(proposal)
        // Publication keeps the unfiltered context here and asserts the authoritative route
        // registry at the commit seam instead (assertCommerceRoutes; Topic 12.1 §2.2).
        const validation = await publication.context(tx, state.runtime.policies.identity?.qualification,
          draftQualification(json),
          ...(state.runtime.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []),
          ...draftEligibilityQualifications(json), privacyQualificationId,
          state.runtime.policies.legal?.qualification, draftLegalQualification(json), ...draftCommerceQualifications(json))
        const result = validateDraft(json, { base: state.runtime, runtime: validation, allowedSections: sections })
        requireCondition(result.status === 'valid', result.status === 'stale' ? 'conflict' :
          result.status === 'unavailable' ? 'unavailable' : 'invalid_request')
        const next = newPublication(state.published,
          versionDraftPolicies(result.candidate, state.runtime.policies, result.effects, randomUUID(), () => randomUUID()))
        return commitSettings(tx, actor, action, { requestId, reason, digest, commerceTransition },
          result.effects.map(({ section }) => section), state.published, next, validation, state)
      })
    },

    rollbackSettings(actor: Actor, input: unknown) {
      return transact(actor, true, async (tx) => {
        const parsed = rollbackSettingsInput.safeParse(input)
        requireCondition(parsed.success, 'invalid_request')
        const { requestId, reason, expectedActivePublication, target, commerceTransition } = parsed.data
        const state = await operatorState(tx, actor, Boolean(commerceTransition))
        requireCondition(publication && state.published, 'unavailable')
        const action = 'settings.rollback'
        requireCondition(state.permissions.some((permission) => permission.action === action), 'access_denied')
        const next = await publication.load(tx, target)
        requireCondition(next, 'not_found')
        requireCondition(canonicalJSON(next.policies.governance) === canonicalJSON(state.policy) &&
          next.source.catalog.id === state.published.source.catalog.id, 'access_denied')
        const previous = await findRequest(tx, actor.accountId, action, requestId)
        const digest = fingerprint(canonicalJSON({ reason, expectedActivePublication, target,
          ...(commerceTransition ? { commerceTransition } : {}),
        }))
        if (previous) {
          const summary = publicationDiff.parse(previous.changeSummary)
          const sections = summary.sections.filter((section) => section !== 'governance')
          assertSettingsScope(state, action, sections)
          requireCondition(previous.requestDigest === digest, 'conflict')
          return { auditId: previous.id, targetId: previous.targetId }
        }
        const sections = settingsSections.filter((section) => {
          if (section === 'eligibility') {
            return !sameEligibilityPolicyContent(next.policies.eligibility, state.runtime.policies.eligibility)
          }
          if (section === 'legal') {
            return !sameLegalPolicyContent(next.policies.legal, state.runtime.policies.legal)
          }
          if (section === 'commerce') {
            return !sameCommercePolicyContent(next.policies.commerce, state.runtime.policies.commerce)
          }
          return canonicalJSON(next.policies[section]) !== canonicalJSON(state.runtime.policies[section])
        })
        if (sections.length) assertSettingsScope(state, action, sections)
        requireCondition(canonicalJSON(baseReference(state.runtime)) === canonicalJSON(expectedActivePublication), 'conflict')
        requireCondition(sections.length, 'invalid_request')
        const validation = await publication.context(tx, state.runtime.policies.identity?.qualification,
          next.policies.identity?.qualification,
          ...(state.runtime.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []),
          ...(next.policies.eligibility?.markets.map(({ qualification }) => qualification) ?? []),
          privacyQualificationId,
          state.runtime.policies.legal?.qualification,
          next.policies.legal?.qualification,
          ...(next.policies.commerce?.routes.map(({ qualification }) => qualification) ?? []))
        let policies = next.policies
        if (sections.includes('privacy') && next.policies.privacy) {
          if (!readRuntime(next, validation).privacy) throw new GovernanceError('unavailable')
          policies = { ...policies, privacy: { ...next.policies.privacy, version: randomUUID() } }
        }
        if (sections.includes('eligibility')) {
          if (next.policies.eligibility) {
            const readEligibility = readRuntime(next, validation).eligibility
            if (!readEligibility || readEligibility.markets.length !== next.policies.eligibility.markets.length) {
              throw new GovernanceError('unavailable')
            }
          }
          const reVersioned = rollbackEligibilityPolicy(
            next.policies.eligibility,
            state.runtime.policies.eligibility,
            randomUUID(),
            () => randomUUID(),
          )
          if (reVersioned) {
            policies = { ...policies, eligibility: reVersioned }
          } else {
            const { eligibility: _removed, ...rest } = policies
            policies = rest
          }
        } else if (state.runtime.policies.eligibility) {
          policies = { ...policies, eligibility: state.runtime.policies.eligibility }
        } else if (policies.eligibility) {
          const { eligibility: _removed, ...rest } = policies
          policies = rest
        }
        if (sections.includes('legal')) {
          if (next.policies.legal && !readRuntime(next, validation).legal) {
            throw new GovernanceError('unavailable')
          }
          const reVersionedLegal = rollbackLegalPolicy(
            next.policies.legal,
            state.runtime.policies.legal,
            randomUUID(),
            () => randomUUID(),
          )
          if (reVersionedLegal) {
            policies = { ...policies, legal: reVersionedLegal }
          } else {
            const { legal: _removed, ...rest } = policies
            policies = rest
          }
        } else if (state.runtime.policies.legal) {
          policies = { ...policies, legal: state.runtime.policies.legal }
        } else if (policies.legal) {
          const { legal: _removed, ...rest } = policies
          policies = rest
        }
        if (sections.includes('commerce')) {
          // Topic 12.1 §1.4.5: restoring an offer set requires a fresh catalog publication, never a
          // rollback target. A same-catalog rollback may restore seller routes, but it must never
          // change the offers policy in either direction (introducing, re-pricing or removing
          // offers). The offer content is compared independently of commerce-section presence, so
          // route-only rollback — including to a target before commerce was configured — stays
          // available whenever neither publication carries offers.
          requireCondition(sameCommerceOffersContent(next.policies.commerce?.offers,
            state.runtime.policies.commerce?.offers), 'access_denied')
          policies = next.policies.commerce
            ? { ...policies, commerce: versionCommercePolicy(next.policies.commerce,
              state.runtime.policies.commerce, randomUUID()) }
            : (() => { const { commerce: _removed, ...rest } = policies; return rest })()
        } else if (state.runtime.policies.commerce) {
          policies = { ...policies, commerce: state.runtime.policies.commerce }
        }
        const freshSettings = (sections.includes('privacy') && next.policies.privacy !== undefined) ||
          canonicalJSON(policies.eligibility) !== canonicalJSON(next.policies.eligibility) ||
          canonicalJSON(policies.legal) !== canonicalJSON(next.policies.legal) ||
          canonicalJSON(policies.commerce) !== canonicalJSON(next.policies.commerce)
        return commitSettings(tx, actor, action, { requestId, reason, digest, commerceTransition }, sections, state.published,
          newPublication(state.published, policies, next, freshSettings), validation, state)
      })
    },

    approveCommerce(actor: Actor, input: unknown) {
      return releaseAuthority(actor, async (tx, authorityTx) => {
        requireCondition(deployment.commerceCredentials, 'unavailable')
        const parsed = commerceApprovalInput.safeParse(input)
        requireCondition(parsed.success, 'invalid_request')
        const approval = parsed.data
        const state = await operatorState(tx, actor, true)
        requireCondition(state.published && state.currentOwner.accountId === actor.accountId &&
          ownerRoles(state.policy, state.members, actor.accountId).length, 'access_denied')
        requireCondition(state.currentOwner.version === approval.expectedDesignation &&
          state.published.source.publication.id === approval.expectedPublicationId, 'conflict')
        const action = 'commerce.approve'
        const digest = fingerprint(canonicalJSON(approval))
        const previous = await replay(tx, actor.accountId, action, approval.requestId, digest)
        if (previous) return previous
        const { rows } = await authorityTx.execute<{ auditId: string; targetId: string }>(sql`
          select audit_id as "auditId", target_id as "targetId" from governance_access.record_commerce_approval(
            ${environment}, ${deploymentId}, ${issuer}, ${actor.identity.subject}, ${actor.accountId},
            ${approval.expectedPublicationId}, ${approval.expectedDesignation},
            ${approval.purpose}, ${approval.targetEvidenceDigest}, ${approval.requestId}, ${digest}, ${approval.reason})
        `)
        requireCondition(rows[0], 'unavailable')
        return rows[0]
      })
    },

    publicationHistory(actor: Actor, input: unknown) {
      return transact(actor, false, async (tx) => {
        requireCondition(publication, 'unavailable')
        // Settings history stays readable while a stored offers section is malformed: the isolated
        // operator state keeps authorization, ownership and redaction unchanged (Topic 12.1 §2.3).
        const state = await operatorState(tx, actor, false, [], true)
        const parsed = settingsHistoryInput.safeParse(input)
        requireCondition(parsed.success, 'invalid_request')
        assertSettingsScope(state, 'settings.history.read', parsed.data.sections)
        const entries = await publication.history(tx, parsed.data.sections)
        return entries.map(({ changes, occurredAt, ...entry }) =>
          ({ ...entry, occurredAt: occurredAt.toISOString(), changes: publicationDiff.parse(changes) }))
      })
    },

    settingsHistory<T>(actor: Actor, sections: readonly SettingsSection[],
      load: (tx: Tx, allowed: readonly SettingsSection[]) => Promise<readonly { sections: readonly SettingsSection[]; projection: T }[]>) {
      return transact(actor, false, async (tx) => {
        requireCondition(!publication, 'unavailable')
        assertSettingsScope(await operatorState(tx, actor), 'settings.history.read', sections)
        const entries = await load(tx, sections)
        return entries.filter((entry) => entry.sections.length && entry.sections.every((section) => sections.includes(section)))
          .map(({ projection }) => projection)
      })
    },

    settingsWrite<T>(actor: Actor, action: 'settings.publish' | 'settings.rollback', expected: BaseReference,
      loadTarget: (tx: Tx) => Promise<unknown>, commit: (tx: Tx, target: RuntimeSnapshot) => Promise<T>) {
      return transact(actor, true, async (tx) => {
        const state = await operatorState(tx, actor)
        requireCondition(!publication && (action === 'settings.publish' || action === 'settings.rollback'), 'invalid_request')
        requireCondition(state.permissions.some((permission) => permission.action === action), 'access_denied')
        const next = decodeRuntime(await loadTarget(tx))
        requireCondition(next.success && next.data.environment === environment && next.data.source.kind === 'fixture', 'not_found')
        requireCondition(JSON.stringify(next.data.policies.governance) === JSON.stringify(state.policy), 'access_denied')
        const sections = settingsSections.filter((section) =>
          JSON.stringify(next.data.policies[section]) !== JSON.stringify(state.runtime.policies[section]))
        assertSettingsScope(state, action, sections)
        requireCondition(JSON.stringify(baseReference(state.runtime)) === JSON.stringify(expected), 'conflict')
        readRuntime(next.data, runtimeContext)
        ensureTime(actor)
        return commit(tx, next.data)
      })
    },

    policyWrite(actor: Actor, expected: BaseReference, proposal: unknown,
      usedRoleIds: (tx: Tx) => Promise<ReadonlySet<string>>,
      commit: (tx: Tx, policy: GovernancePolicy, receipt: { auditId: string; targetId: string }) => Promise<void>) {
      requireCondition(!publication, 'unavailable')
      return applyPolicy(actor, proposal, { expected, usedRoleIds, commit })
    },

    publishGovernance(actor: Actor, input: unknown) {
      requireCondition(publication, 'unavailable')
      return applyPolicy(actor, input)
    },


    withCurrentOwner<T>(actor: Actor, expectedDesignation: number, commit: (tx: Tx) => Promise<T>) {
      return transact(actor, true, async (tx) => {
        const state = await operatorState(tx, actor, true)
        requireCondition(state.currentOwner.accountId === actor.accountId &&
          ownerRoles(state.policy, state.members, actor.accountId).length, 'access_denied')
        requireCondition(state.currentOwner.version === expectedDesignation, 'conflict')
        ensureTime(actor)
        return commit(tx)
      })
    },
  }
}
