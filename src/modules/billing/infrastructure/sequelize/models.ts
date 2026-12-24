import { DataTypes, type Model, type ModelStatic, type Sequelize } from 'sequelize'

/**
 * Sequelize models for the billing schema (DDL lives in versioned migrations; models never sync()).
 * Attribute names are camelCase; `underscored` maps them to snake_case columns.
 */
export type Row = Model<Record<string, any>, Record<string, any>>
export type M = ModelStatic<Row>

export interface BillingModels {
  Setting: M
  Owner: M
  Store: M
  Installation: M
  UsedToken: M
  Plan: M
  Price: M
  Trial: M
  Subscription: M
  ScheduledChange: M
  Obligation: M
  Attempt: M
  ProviderTx: M
  Application: M
  Receipt: M
  Refund: M
  Incident: M
  ProviderEvent: M
  Invoice: M
  DueTask: M
  DomainEvent: M
  Idempotency: M
  Audit: M
  ManualConfirmation: M
}

const uuidPk = { type: DataTypes.UUID, primaryKey: true, defaultValue: DataTypes.UUIDV4 }
const ts = (allowNull = true): { type: typeof DataTypes.DATE, allowNull: boolean } => ({ type: DataTypes.DATE, allowNull })

export const defineBillingModels = (s: Sequelize): BillingModels => {
  const opts = (tableName: string): { tableName: string, underscored: true, timestamps: false } => ({ tableName, underscored: true, timestamps: false })
  const d = (name: string, attrs: Record<string, any>, table: string): M => s.define(name, attrs, opts(table)) as M

  return {
    Setting: d('Setting', { key: { type: DataTypes.TEXT, primaryKey: true }, value: DataTypes.JSONB, updatedBy: DataTypes.TEXT, updatedAt: ts(false) }, 'billing_settings'),
    Owner: d('Owner', { id: uuidPk, identityIssuer: DataTypes.TEXT, identitySubject: DataTypes.TEXT, email: DataTypes.TEXT, createdAt: ts(), updatedAt: ts() }, 'owner_accounts'),
    Store: d('Store', {
      id: uuidPk,
      ownerId: DataTypes.UUID,
      product: DataTypes.TEXT,
      localStoreId: DataTypes.TEXT,
      name: DataTypes.TEXT,
      adminHold: DataTypes.BOOLEAN,
      adminHoldReason: DataTypes.TEXT,
      enforcementMode: DataTypes.TEXT,
      entitlementSeq: DataTypes.BIGINT,
      createdAt: ts(),
      updatedAt: ts()
    }, 'stores'),
    Installation: d('Installation', {
      id: uuidPk,
      installationId: DataTypes.TEXT,
      storeId: DataTypes.UUID,
      publicKeyPem: DataTypes.TEXT,
      status: DataTypes.TEXT,
      enrolledAt: ts(),
      revokedAt: ts(),
      lastSeenAt: ts()
    }, 'installations'),
    UsedToken: d('UsedToken', { jti: { type: DataTypes.TEXT, primaryKey: true }, expiresAt: ts(false) }, 'used_token_ids'),
    Plan: d('Plan', { id: uuidPk, product: DataTypes.TEXT, code: DataTypes.TEXT, name: DataTypes.TEXT, description: DataTypes.TEXT, entitlements: DataTypes.JSONB, status: DataTypes.TEXT, createdAt: ts(), updatedAt: ts() }, 'plans'),
    Price: d('Price', {
      id: uuidPk,
      planId: DataTypes.UUID,
      code: DataTypes.TEXT,
      version: DataTypes.INTEGER,
      intervalUnit: DataTypes.TEXT,
      intervalCount: DataTypes.INTEGER,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      graceDays: DataTypes.INTEGER,
      label: DataTypes.TEXT,
      status: DataTypes.TEXT,
      publishedAt: ts(),
      retiredAt: ts(),
      createdAt: ts()
    }, 'plan_prices'),
    Trial: d('Trial', { storeId: { type: DataTypes.UUID, primaryKey: true }, startedAt: ts(false), endsAt: ts(false), activatedByInstallation: DataTypes.TEXT, createdAt: ts() }, 'trials'),
    Subscription: d('Subscription', {
      id: uuidPk,
      storeId: DataTypes.UUID,
      status: DataTypes.TEXT,
      currentPriceId: DataTypes.UUID,
      anchorAt: ts(),
      anchorIntervalUnit: DataTypes.TEXT,
      anchorIntervalCount: DataTypes.INTEGER,
      periodsSinceAnchor: DataTypes.INTEGER,
      coverageEndsAt: ts(),
      graceDays: DataTypes.INTEGER,
      paidSeq: DataTypes.INTEGER,
      cancelAtPeriodEnd: DataTypes.BOOLEAN,
      reversed: DataTypes.BOOLEAN,
      version: DataTypes.INTEGER,
      createdAt: ts(),
      updatedAt: ts()
    }, 'subscriptions'),
    ScheduledChange: d('ScheduledChange', { id: uuidPk, subscriptionId: DataTypes.UUID, newPriceId: DataTypes.UUID, effectiveAt: ts(false), status: DataTypes.TEXT, createdAt: ts(), updatedAt: ts() }, 'scheduled_price_changes'),
    Obligation: d('Obligation', {
      id: uuidPk,
      subscriptionId: DataTypes.UUID,
      seq: DataTypes.INTEGER,
      priceId: DataTypes.UUID,
      priceSnapshot: DataTypes.JSONB,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      status: DataTypes.TEXT,
      voidReason: DataTypes.TEXT,
      periodStartAt: ts(),
      periodEndAt: ts(),
      paidAt: ts(),
      createdAt: ts(),
      updatedAt: ts()
    }, 'obligations'),
    Attempt: d('Attempt', {
      id: uuidPk,
      obligationId: DataTypes.UUID,
      storeId: DataTypes.UUID,
      provider: DataTypes.TEXT,
      reference: DataTypes.TEXT,
      status: DataTypes.TEXT,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      expiresAt: ts(false),
      checkout: DataTypes.JSONB,
      lastProviderTxId: DataTypes.TEXT,
      nextReconcileAt: ts(),
      createdAt: ts(),
      updatedAt: ts()
    }, 'payment_attempts'),
    ProviderTx: d('ProviderTx', {
      id: uuidPk,
      provider: DataTypes.TEXT,
      providerTxId: DataTypes.TEXT,
      reference: DataTypes.TEXT,
      status: DataTypes.TEXT,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      paymentMethodType: DataTypes.TEXT,
      finalizedAt: ts(),
      createdAt: ts(),
      updatedAt: ts()
    }, 'provider_transactions'),
    Application: d('Application', {
      id: uuidPk,
      obligationId: DataTypes.UUID,
      providerTransactionId: DataTypes.UUID,
      subscriptionId: DataTypes.UUID,
      periodStartAt: ts(false),
      periodEndAt: ts(false),
      appliedAt: ts(false),
      reversedAt: ts()
    }, 'payment_applications'),
    Receipt: d('Receipt', {
      id: uuidPk,
      receiptNumber: DataTypes.BIGINT,
      storeId: DataTypes.UUID,
      applicationId: DataTypes.UUID,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      provider: DataTypes.TEXT,
      providerTxId: DataTypes.TEXT,
      periodStartAt: ts(false),
      periodEndAt: ts(false),
      issuedAt: ts(false)
    }, 'payment_receipts'),
    Refund: d('Refund', {
      id: uuidPk,
      providerTransactionId: DataTypes.UUID,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      reason: DataTypes.TEXT,
      status: DataTypes.TEXT,
      providerRefundRef: DataTypes.TEXT,
      createdAt: ts(),
      updatedAt: ts()
    }, 'refunds'),
    Incident: d('Incident', {
      id: uuidPk,
      kind: DataTypes.TEXT,
      storeId: DataTypes.UUID,
      providerTransactionId: DataTypes.UUID,
      obligationId: DataTypes.UUID,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      details: DataTypes.JSONB,
      status: DataTypes.TEXT,
      resolution: DataTypes.TEXT,
      resolvedBy: DataTypes.TEXT,
      resolutionNote: DataTypes.TEXT,
      creditedApplicationId: DataTypes.UUID,
      createdAt: ts(),
      resolvedAt: ts()
    }, 'payment_incidents'),
    ProviderEvent: d('ProviderEvent', {
      id: uuidPk,
      provider: DataTypes.TEXT,
      eventKey: DataTypes.TEXT,
      eventType: DataTypes.TEXT,
      providerTxId: DataTypes.TEXT,
      payload: DataTypes.JSONB,
      receivedAt: ts(),
      processedAt: ts(),
      attempts: DataTypes.INTEGER,
      lastError: DataTypes.TEXT
    }, 'provider_events'),
    Invoice: d('Invoice', {
      id: uuidPk,
      applicationId: DataTypes.UUID,
      status: DataTypes.TEXT,
      provider: DataTypes.TEXT,
      externalId: DataTypes.TEXT,
      lastError: DataTypes.TEXT,
      createdAt: ts(),
      updatedAt: ts()
    }, 'electronic_invoices'),
    DueTask: d('DueTask', {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      kind: DataTypes.TEXT,
      subjectId: DataTypes.TEXT,
      runAt: ts(false),
      payload: DataTypes.JSONB,
      attempts: DataTypes.INTEGER,
      lockedUntil: ts(),
      lastError: DataTypes.TEXT,
      doneAt: ts(),
      failedAt: ts(),
      createdAt: ts()
    }, 'due_tasks'),
    DomainEvent: d('DomainEvent', {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      type: DataTypes.TEXT,
      aggregateId: DataTypes.TEXT,
      payload: DataTypes.JSONB,
      occurredAt: ts(),
      availableAt: ts(),
      lockedUntil: ts(),
      attempts: DataTypes.INTEGER,
      lastError: DataTypes.TEXT,
      dispatchedAt: ts()
    }, 'domain_events'),
    Idempotency: d('Idempotency', {
      actor: { type: DataTypes.TEXT, primaryKey: true },
      key: { type: DataTypes.TEXT, primaryKey: true },
      requestHash: DataTypes.TEXT,
      state: DataTypes.TEXT,
      statusCode: DataTypes.INTEGER,
      responseBody: DataTypes.JSONB,
      createdAt: ts()
    }, 'idempotency_keys'),
    Audit: d('Audit', {
      id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
      actorType: DataTypes.TEXT,
      actorId: DataTypes.TEXT,
      action: DataTypes.TEXT,
      subjectType: DataTypes.TEXT,
      subjectId: DataTypes.TEXT,
      data: DataTypes.JSONB,
      at: ts()
    }, 'audit_log'),
    ManualConfirmation: d('ManualConfirmation', {
      id: uuidPk,
      reference: DataTypes.TEXT,
      providerTxId: DataTypes.TEXT,
      amountCents: DataTypes.BIGINT,
      currency: DataTypes.CHAR(3),
      status: DataTypes.TEXT,
      confirmedBy: DataTypes.TEXT,
      confirmedAt: ts(false)
    }, 'manual_payment_confirmations')
  }
}
