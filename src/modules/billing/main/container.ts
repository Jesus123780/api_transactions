import { type Sequelize, UniqueConstraintError } from 'sequelize'
import { type Logger } from '../../../shared/logger'
import { type BillingConfig, type BillingDeps, ProviderRegistry } from '../application/context'
import {
  type Clock, type ElectronicInvoicePort, type EntitlementSigner, type IdentityAssertionVerifier,
  type NotificationPort, type OwnerSessionPort, type PaymentProvider
} from '../application/ports/services'
import { AccountService } from '../application/use-cases/accounts'
import { CatalogService } from '../application/use-cases/catalog'
import { CheckoutService } from '../application/use-cases/checkout'
import { IncidentService } from '../application/use-cases/incidents'
import { invoicingHandlers } from '../application/use-cases/invoicing'
import { type ApplyOutcome, PaymentProcessor } from '../application/use-cases/payments'
import { Scheduler } from '../application/use-cases/scheduler'
import { SubscriptionService } from '../application/use-cases/subscriptions'
import { defineBillingModels } from '../infrastructure/sequelize/models'
import { SequelizeBillingRepository, SequelizeUnitOfWork } from '../infrastructure/sequelize/repository'
import { createManualProvider } from '../infrastructure/payments/manual/manual-provider'
import { Ed25519DeviceVerifier } from '../infrastructure/identity/ed25519-device-verifier'
import { LogNotifier, NotConfiguredInvoicing } from '../infrastructure/invoicing/noop-invoicing'

export interface BillingServices {
  deps: BillingDeps
  repo: SequelizeBillingRepository
  accounts: AccountService
  catalog: CatalogService
  subscriptions: SubscriptionService
  checkout: CheckoutService
  payments: PaymentProcessor
  incidents: IncidentService
  scheduler: Scheduler
  recordManualPayment: (actor: string, p: { reference: string, amountCents: number, currency: string, status: 'APPROVED' | 'DECLINED' | 'VOIDED', externalRef: string }) => Promise<ApplyOutcome | 'ALREADY_RECORDED'>
}

export interface BillingWiring {
  sequelize: Sequelize
  clock: Clock
  logger: Logger
  config: BillingConfig
  signer: EntitlementSigner
  identity: IdentityAssertionVerifier
  sessions: OwnerSessionPort
  /** External providers (wompi, fake…). The manual provider is always registered when enabled. */
  providers: PaymentProvider[]
  manualProviderEnabled: boolean
  invoicer?: ElectronicInvoicePort
  notifier?: NotificationPort
}

/** Composition root of the billing module. */
export const buildBilling = (w: BillingWiring): BillingServices => {
  const models = defineBillingModels(w.sequelize)
  const repo = new SequelizeBillingRepository(models, w.sequelize, w.clock)
  const providers = new ProviderRegistry()
  for (const p of w.providers) providers.register(p)
  if (w.manualProviderEnabled) providers.register(createManualProvider(repo))
  const deps: BillingDeps = {
    repo,
    uow: new SequelizeUnitOfWork(w.sequelize),
    clock: w.clock,
    providers,
    signer: w.signer,
    identity: w.identity,
    sessions: w.sessions,
    notifier: w.notifier ?? new LogNotifier(w.logger),
    invoicer: w.invoicer ?? new NotConfiguredInvoicing(),
    logger: w.logger,
    deviceSignatures: new Ed25519DeviceVerifier(),
    config: w.config
  }
  const payments = new PaymentProcessor(deps)
  const scheduler = new Scheduler(deps, payments)
  for (const [type, handler] of Object.entries(invoicingHandlers(deps))) scheduler.onOutbox(type, handler)
  scheduler.onOutbox('SUBSCRIPTION_STATUS_CHANGED', async e => { await deps.notifier.notify({ type: 'SUBSCRIPTION_STATUS_CHANGED', storeId: e.aggregateId, data: e.payload }) })

  const recordManualPayment: BillingServices['recordManualPayment'] = async (actor, p) => {
    const providerTxId = `manual-${p.externalRef}`
    try {
      await repo.insertManualConfirmation({ reference: p.reference, providerTxId, amountCents: p.amountCents, currency: p.currency, status: p.status, confirmedBy: actor, confirmedAt: w.clock.now() })
    } catch (e) {
      if (!(e instanceof UniqueConstraintError)) throw e
      // Already recorded: still (re)apply idempotently, so a crash between both steps never loses a payment.
      await payments.syncTransaction('manual', providerTxId)
      return 'ALREADY_RECORDED'
    }
    return await payments.syncTransaction('manual', providerTxId)
  }

  return {
    deps,
    repo,
    accounts: new AccountService(deps),
    catalog: new CatalogService(deps),
    subscriptions: new SubscriptionService(deps),
    checkout: new CheckoutService(deps, payments),
    payments,
    incidents: new IncidentService(deps, payments),
    scheduler,
    recordManualPayment
  }
}
