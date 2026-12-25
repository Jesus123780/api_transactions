import { type Product } from '../../domain/product'
import { type BillingInterval } from '../../domain/interval'
import { type AttemptStatus, type ObligationStatus, type ProviderTxStatus } from '../../domain/payment'
import { type PriceSnapshot, type SubscriptionState, type SubscriptionStatus, type Trial } from '../../domain/subscription'
import { type EnforcementMode } from '../../domain/entitlement'

/** Opaque transaction handle. Adapters decide what it is (a Sequelize transaction). */
export interface Tx { readonly __tx: unique symbol }

export interface UnitOfWork {
  /** Runs fn atomically. Rolls back on any thrown error. */
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>
}

export interface BillingSettings {
  trialDays: number
  defaultGraceDays: number
  timezone: string
  offlineMaxSeconds: number
  refreshSeconds: number
  openOrdersGraceSeconds: number
  enforcementModeDefault: EnforcementMode
  enforcementKillSwitch: boolean
  reminderOffsetsDays: number[]
  checkoutExpirationMinutes: number
  /** Trial plan of POS stores. */
  trialPlanCode: string | null
  /** Trial plan of the other products (POS uses trialPlanCode). */
  trialPlanCodeByProduct: Partial<Record<Product, string | null>>
  /** Trial length per product; a product without an entry uses trialDays. */
  trialDaysByProduct: Partial<Record<Product, number>>
  reconcileWindowHours: number
}

export interface OwnerRecord { id: string, identityIssuer: string, identitySubject: string, email: string | null }
export interface StoreRecord { id: string, ownerId: string, product: Product, localStoreId: string, name: string, adminHold: boolean, adminHoldReason: string | null, enforcementMode: EnforcementMode | null, entitlementSeq: number }
export interface InstallationRecord { id: string, installationId: string, storeId: string, publicKeyPem: string, status: 'ACTIVE' | 'REVOKED', enrolledAt: Date, revokedAt: Date | null }

export interface PlanRecord { id: string, product: Product, code: string, name: string, description: string | null, entitlements: { limits?: Record<string, unknown>, features?: string[] }, status: 'ACTIVE' | 'ARCHIVED' }
export interface PriceRecord {
  id: string
  planId: string
  code: string
  version: number
  interval: BillingInterval
  amountCents: number
  currency: string
  graceDays: number | null
  label: string
  status: 'DRAFT' | 'PUBLISHED' | 'RETIRED'
  publishedAt: Date | null
}

export interface ObligationRecord {
  id: string
  subscriptionId: string
  seq: number
  priceId: string
  priceSnapshot: PriceSnapshot
  amountCents: number
  currency: string
  status: ObligationStatus
  periodStartAt: Date | null
  periodEndAt: Date | null
  paidAt: Date | null
  createdAt: Date
}

export interface AttemptRecord {
  id: string
  obligationId: string
  storeId: string
  provider: string
  reference: string
  status: AttemptStatus
  amountCents: number
  currency: string
  expiresAt: Date
  checkout: Record<string, unknown>
  lastProviderTxId: string | null
  nextReconcileAt: Date | null
  createdAt: Date
}

export interface ProviderTxRecord {
  id: string
  provider: string
  providerTxId: string
  reference: string
  status: ProviderTxStatus
  amountCents: number
  currency: string
  paymentMethodType: string | null
  finalizedAt: Date | null
}

export interface ApplicationRecord { id: string, obligationId: string, providerTransactionId: string, subscriptionId: string, periodStartAt: Date, periodEndAt: Date, appliedAt: Date, reversedAt: Date | null }

export interface ReceiptRecord { id: string, receiptNumber: number, storeId: string, applicationId: string, amountCents: number, currency: string, provider: string, providerTxId: string, periodStartAt: Date, periodEndAt: Date, issuedAt: Date }

export type IncidentKind = 'DUPLICATE_APPROVAL' | 'AMOUNT_MISMATCH' | 'UNAPPLIED_PAYMENT' | 'ORPHAN_TRANSACTION' | 'PAYMENT_REVERSED' | 'UNRESOLVED_ATTEMPT'

export type IncidentResolution = 'REFUND' | 'CREDIT_NEXT_PERIOD' | 'NO_ACTION'

/** Conciliable incident: real money or an uncertain result that needs an explicit, audited decision. */
export interface IncidentRecord {
  id: string
  kind: IncidentKind
  storeId: string | null
  providerTransactionId: string | null
  obligationId: string | null
  amountCents: number | null
  currency: string | null
  details: Record<string, unknown>
  status: 'OPEN' | 'RESOLVED'
  resolution: IncidentResolution | null
  resolvedBy: string | null
  resolutionNote: string | null
  creditedApplicationId: string | null
  createdAt: Date
  resolvedAt: Date | null
}

export interface NewIncident { kind: IncidentKind, storeId: string | null, providerTransactionId: string | null, obligationId: string | null, amountCents?: number | null, currency?: string | null, details: Record<string, unknown> }

export interface ScheduledChangeRecord { id: string, subscriptionId: string, newPriceId: string, effectiveAt: Date, status: 'PENDING' | 'APPLIED' | 'CANCELED' }

export interface InboxEvent { id: string, provider: string, eventKey: string, providerTxId: string | null, payload: Record<string, unknown>, attempts: number, processedAt: Date | null }

export type TaskKind = 'SUBSCRIPTION_STATUS' | 'REMINDER' | 'RECONCILE_ATTEMPT' | 'PROCESS_EVENT'
export interface DueTask { id: string, kind: TaskKind, subjectId: string, runAt: Date, attempts: number, payload: Record<string, unknown> }

export interface OutboxEvent { id: string, type: string, aggregateId: string, payload: Record<string, unknown>, attempts: number }

export interface IdempotencyRecord { requestHash: string, state: 'IN_PROGRESS' | 'DONE', statusCode: number | null, responseBody: unknown }

export interface AuditEntry { actorType: 'OWNER' | 'DEVICE' | 'ADMIN' | 'SYSTEM' | 'PROVIDER', actorId: string | null, action: string, subjectType: string, subjectId: string, data?: Record<string, unknown> }

export interface ElectronicInvoiceRecord { id: string, applicationId: string, status: 'PENDING' | 'ISSUED' | 'FAILED' | 'NOT_CONFIGURED', provider: string | null, externalId: string | null, lastError: string | null }

export interface BillingRepository {
  getSettings: (tx?: Tx) => Promise<BillingSettings>
  updateSettings: (patch: Partial<BillingSettings>, actor: string, tx: Tx) => Promise<void>

  findOwnerByIdentity: (issuer: string, subject: string, tx?: Tx) => Promise<OwnerRecord | null>
  createOwner: (o: Omit<OwnerRecord, 'id'>, tx: Tx) => Promise<OwnerRecord>
  updateOwnerEmail: (ownerId: string, email: string | null, tx: Tx) => Promise<void>

  findStore: (storeId: string, tx?: Tx, lock?: boolean) => Promise<StoreRecord | null>
  findStoreByLocalId: (ownerId: string, product: Product, localStoreId: string, tx?: Tx) => Promise<StoreRecord | null>
  listStoresByOwner: (ownerId: string) => Promise<StoreRecord[]>
  createStore: (s: { ownerId: string, product: Product, localStoreId: string, name: string }, tx: Tx) => Promise<StoreRecord>
  setAdminHold: (storeId: string, hold: boolean, reason: string | null, tx: Tx) => Promise<void>
  setEnforcementMode: (storeId: string, mode: EnforcementMode | null, tx: Tx) => Promise<void>
  /** Atomically increments and returns the permit sequence (anti-rollback for the POS). */
  bumpEntitlementSeq: (storeId: string, tx: Tx) => Promise<number>

  findInstallation: (installationId: string, tx?: Tx, lock?: boolean) => Promise<InstallationRecord | null>
  countActiveInstallations: (storeId: string, tx: Tx) => Promise<number>
  listInstallations: (storeId: string) => Promise<InstallationRecord[]>
  upsertInstallation: (i: { installationId: string, storeId: string, publicKeyPem: string }, tx: Tx) => Promise<InstallationRecord>
  revokeInstallation: (installationId: string, at: Date, tx: Tx) => Promise<void>
  touchInstallation: (installationId: string, at: Date) => Promise<void>

  /** Inserts the token id; returns false if it was already used (replay). */
  consumeTokenId: (jti: string, expiresAt: Date) => Promise<boolean>

  findPlan: (planId: string, tx?: Tx) => Promise<PlanRecord | null>
  findPlanByCode: (code: string, tx?: Tx) => Promise<PlanRecord | null>
  createPlan: (p: Omit<PlanRecord, 'id'>, tx: Tx) => Promise<PlanRecord>
  findPrice: (priceId: string, tx?: Tx) => Promise<PriceRecord | null>
  listPublishedPrices: (product: Product) => Promise<Array<{ plan: PlanRecord, price: PriceRecord }>>
  nextPriceVersion: (planId: string, interval: BillingInterval, tx: Tx) => Promise<number>
  createPrice: (p: Omit<PriceRecord, 'id' | 'publishedAt'>, tx: Tx) => Promise<PriceRecord>
  setPriceStatus: (priceId: string, status: PriceRecord['status'], at: Date, tx: Tx) => Promise<void>

  findTrial: (storeId: string, tx?: Tx) => Promise<Trial | null>
  /** Inserts the trial if absent (unique per store) and returns the stored one. */
  insertTrialIfAbsent: (t: Trial & { installationId: string }, tx: Tx) => Promise<{ trial: Trial, created: boolean }>

  findSubscriptionByStore: (storeId: string, tx?: Tx, lock?: boolean) => Promise<SubscriptionState | null>
  findSubscription: (id: string, tx?: Tx, lock?: boolean) => Promise<SubscriptionState | null>
  createSubscription: (storeId: string, status: SubscriptionStatus, graceDays: number, tx: Tx) => Promise<SubscriptionState>
  /** Optimistic concurrency: throws CONCURRENT_MODIFICATION if version changed. */
  saveSubscription: (s: SubscriptionState, tx: Tx) => Promise<SubscriptionState>

  findPendingChange: (subscriptionId: string, tx?: Tx) => Promise<ScheduledChangeRecord | null>
  createScheduledChange: (c: Omit<ScheduledChangeRecord, 'id' | 'status'>, tx: Tx) => Promise<ScheduledChangeRecord>
  setScheduledChangeStatus: (id: string, status: ScheduledChangeRecord['status'], tx: Tx) => Promise<void>
  rescheduleChange: (id: string, effectiveAt: Date, tx: Tx) => Promise<void>

  findOpenObligation: (subscriptionId: string, tx?: Tx, lock?: boolean) => Promise<ObligationRecord | null>
  findObligation: (id: string, tx?: Tx, lock?: boolean) => Promise<ObligationRecord | null>
  createObligation: (o: Omit<ObligationRecord, 'id' | 'status' | 'periodStartAt' | 'periodEndAt' | 'paidAt' | 'createdAt'>, tx: Tx) => Promise<ObligationRecord>
  markObligation: (id: string, patch: Partial<Pick<ObligationRecord, 'status' | 'periodStartAt' | 'periodEndAt' | 'paidAt'>> & { voidReason?: string }, tx: Tx) => Promise<void>

  createAttempt: (a: Omit<AttemptRecord, 'id' | 'createdAt' | 'lastProviderTxId'>, tx: Tx) => Promise<AttemptRecord>
  findAttempt: (id: string, tx?: Tx, lock?: boolean) => Promise<AttemptRecord | null>
  findAttemptByReference: (provider: string, reference: string, tx?: Tx, lock?: boolean) => Promise<AttemptRecord | null>
  listAttempts: (obligationId: string, tx?: Tx) => Promise<AttemptRecord[]>
  /** Attempts of every obligation opened for a period, voided ones included (their links may still be paid). Oldest first. */
  listPeriodAttempts: (subscriptionId: string, seq: number, tx?: Tx) => Promise<AttemptRecord[]>
  updateAttempt: (id: string, patch: Partial<Pick<AttemptRecord, 'status' | 'lastProviderTxId' | 'nextReconcileAt'>>, tx: Tx) => Promise<void>

  findProviderTx: (provider: string, providerTxId: string, tx?: Tx, lock?: boolean) => Promise<ProviderTxRecord | null>
  findProviderTxById: (id: string, tx?: Tx, lock?: boolean) => Promise<ProviderTxRecord | null>
  listProviderTxs: (provider: string, reference: string, tx?: Tx) => Promise<ProviderTxRecord[]>
  insertProviderTx: (t: Omit<ProviderTxRecord, 'id'>, tx: Tx) => Promise<ProviderTxRecord>
  updateProviderTx: (id: string, patch: Partial<Pick<ProviderTxRecord, 'status' | 'finalizedAt' | 'paymentMethodType'>>, tx: Tx) => Promise<void>

  findApplicationByObligation: (obligationId: string, tx?: Tx) => Promise<ApplicationRecord | null>
  findApplicationByProviderTx: (providerTransactionId: string, tx?: Tx) => Promise<ApplicationRecord | null>
  createApplication: (a: Omit<ApplicationRecord, 'id' | 'reversedAt'>, tx: Tx) => Promise<ApplicationRecord>
  markApplicationReversed: (id: string, at: Date, tx: Tx) => Promise<void>
  createReceipt: (r: Omit<ReceiptRecord, 'id' | 'receiptNumber'>, tx: Tx) => Promise<ReceiptRecord>
  listReceipts: (storeId: string) => Promise<ReceiptRecord[]>

  /** Idempotent per (kind, provider transaction): returns false if it already existed. */
  recordIncident: (i: NewIncident, tx: Tx) => Promise<boolean>
  /** Incident of one of these kinds opened for a provider transaction, whatever its status. */
  findTransactionIncident: (providerTransactionId: string, kinds: readonly IncidentKind[], tx?: Tx) => Promise<IncidentRecord | null>
  findIncident: (id: string, tx?: Tx, lock?: boolean) => Promise<IncidentRecord | null>
  listIncidents: (filter: { status?: IncidentRecord['status'], storeId?: string, limit: number }) => Promise<IncidentRecord[]>
  resolveIncident: (id: string, r: { resolution: IncidentResolution, resolvedBy: string, note: string, creditedApplicationId: string | null, at: Date }, tx: Tx) => Promise<void>
  /** Applications of a subscription ordered by period start (used to realign reversals). */
  listApplications: (subscriptionId: string, tx?: Tx) => Promise<ApplicationRecord[]>
  createRefundRequest: (r: { providerTransactionId: string, amountCents: number, currency: string, reason: string }, tx: Tx) => Promise<void>

  /** Durable webhook inbox. Returns null if the same event key was already stored. */
  insertInboxEvent: (e: { provider: string, eventKey: string, eventType: string, providerTxId: string | null, payload: Record<string, unknown> }) => Promise<InboxEvent | null>
  findInboxEvent: (id: string, tx?: Tx) => Promise<InboxEvent | null>
  markInboxEvent: (id: string, patch: { processedAt?: Date, error?: string }, tx?: Tx) => Promise<void>

  scheduleTask: (t: { kind: TaskKind, subjectId: string, runAt: Date, payload?: Record<string, unknown> }, tx?: Tx) => Promise<void>
  cancelTasks: (kind: TaskKind, subjectId: string, tx: Tx) => Promise<void>
  /** Claims due tasks with FOR UPDATE SKIP LOCKED and a lease, so several workers can run safely. */
  claimDueTasks: (now: Date, limit: number, leaseSeconds: number) => Promise<DueTask[]>
  /** Earliest pending task or outbox event (possibly overdue); null when nothing is pending. */
  nextPendingAt: () => Promise<Date | null>
  completeTask: (id: string) => Promise<void>
  failTask: (id: string, error: string, retryAt: Date | null) => Promise<void>

  appendOutbox: (e: { type: string, aggregateId: string, payload: Record<string, unknown> }, tx: Tx) => Promise<void>
  claimOutbox: (limit: number, leaseSeconds: number) => Promise<OutboxEvent[]>
  completeOutbox: (id: string) => Promise<void>
  failOutbox: (id: string, error: string, retryAt: Date) => Promise<void>

  beginIdempotent: (actor: string, key: string, requestHash: string) => Promise<{ fresh: true } | { fresh: false, record: IdempotencyRecord }>
  completeIdempotent: (actor: string, key: string, statusCode: number, body: unknown) => Promise<void>
  releaseIdempotent: (actor: string, key: string) => Promise<void>

  audit: (e: AuditEntry, tx?: Tx) => Promise<void>

  upsertInvoice: (i: { applicationId: string, status: ElectronicInvoiceRecord['status'], provider: string | null, externalId: string | null, lastError: string | null }) => Promise<void>

  /** Manual provider storage (payments confirmed by an operator). */
  insertManualConfirmation: (c: { reference: string, providerTxId: string, amountCents: number, currency: string, status: ProviderTxStatus, confirmedBy: string, confirmedAt: Date }) => Promise<void>
  findManualConfirmation: (providerTxId: string) => Promise<{ reference: string, providerTxId: string, amountCents: number, currency: string, status: ProviderTxStatus, confirmedAt: Date } | null>
}
