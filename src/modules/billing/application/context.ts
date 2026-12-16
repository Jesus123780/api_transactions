import { DomainError } from '../domain/errors'
import { type BillingRepository, type UnitOfWork } from './ports/repositories'
import {
  type Clock, type ElectronicInvoicePort, type EntitlementSigner, type IdentityAssertionVerifier,
  type NotificationPort, type OwnerSessionPort, type PaymentProvider, type DeviceSignatureVerifier, type LoggerPort
} from './ports/services'

export interface BillingConfig {
  issuer: string
  portalAudience: string
  checkoutRedirectUrl: string
  defaultProvider: string
  /** Owner portal base URL; when set, portal links are returned ready to open (`<url>#link=<code>`). */
  portalUrl?: string | null
}

/** Registry of payment adapters. Adding a provider = registering an adapter; the domain never branches by brand. */
export class ProviderRegistry {
  private readonly providers = new Map<string, PaymentProvider>()

  register (p: PaymentProvider): this {
    if (this.providers.has(p.name)) throw new Error(`provider already registered: ${p.name}`)
    this.providers.set(p.name, p)
    return this
  }

  get (name: string): PaymentProvider {
    const p = this.providers.get(name)
    if (p === undefined) throw new DomainError('PROVIDER_NOT_AVAILABLE', `payment provider not available: ${name}`)
    return p
  }

  has (name: string): boolean { return this.providers.has(name) }
  names (): string[] { return [...this.providers.keys()] }
}

export interface BillingDeps {
  repo: BillingRepository
  uow: UnitOfWork
  clock: Clock
  providers: ProviderRegistry
  signer: EntitlementSigner
  identity: IdentityAssertionVerifier
  sessions: OwnerSessionPort
  notifier: NotificationPort
  invoicer: ElectronicInvoicePort
  logger: LoggerPort
  deviceSignatures: DeviceSignatureVerifier
  config: BillingConfig
}
