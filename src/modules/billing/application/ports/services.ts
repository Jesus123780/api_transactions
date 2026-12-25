import { type LinkScope, type OwnerPrincipal } from '../../domain/owner-access'
import { type ProviderTxStatus } from '../../domain/payment'
import { type PermitClaims } from '../../domain/entitlement'

export interface Clock { now: () => Date }

/* ---------------------------------------------------------------- payments */

export interface CheckoutRequest {
  reference: string
  amountCents: number
  currency: string
  expiresAt: Date
  redirectUrl: string
  description: string
}

/** What the client needs to pay. Never contains private secrets. */
export interface CheckoutSession {
  kind: 'REDIRECT' | 'INSTRUCTIONS'
  url: string | null
  params: Record<string, string | number>
  instructions?: string
}

export interface ProviderTransaction {
  providerTxId: string
  reference: string
  status: ProviderTxStatus
  amountCents: number
  currency: string
  paymentMethodType: string | null
  /** Effective approval/finalization instant reported by the provider. */
  finalizedAt: Date | null
}

export interface VerifiedProviderEvent {
  /** Stable dedupe key (same logical event → same key). */
  eventKey: string
  eventType: string
  providerTxId: string | null
  reference: string | null
}

export interface ProviderCapabilities {
  checkout: boolean
  query: boolean
  events: boolean
  refunds: boolean
  authorizedCharges: boolean
  currencies: string[]
}

export interface PaymentCheckoutPort { createCheckout: (r: CheckoutRequest) => Promise<CheckoutSession> }
/** Must call the provider with server credentials: browser redirects are never trusted. */
export interface PaymentQueryPort {
  getTransaction: (providerTxId: string) => Promise<ProviderTransaction | null>
  /**
   * Optional: transactions created for a reference (recovers payments whose webhook and browser
   * return were both lost). An empty list means "the provider knows no payment"; null means the lookup is not
   * available or its answer is not understood, so nothing can be concluded. Providers without a lookup leave it undefined.
   */
  findByReference?: (reference: string) => Promise<ProviderTransaction[] | null>
}
/** Verifies authenticity (signature/checksum) and parses. Throws on invalid signature. */
export interface PaymentEventsPort { verifyEvent: (rawBody: Buffer, headers: Record<string, string | string[] | undefined>) => VerifiedProviderEvent }
export interface PaymentRefundsPort { requestRefund: (providerTxId: string, amountCents: number) => Promise<{ refundRef: string }> }
/** Prepared for automatic debits (tokenized sources with explicit, revocable consent). Not implemented in the MVP. */
export interface AuthorizedChargesPort {
  createSource: (input: { storeId: string, token: string, acceptanceTokens: string[], customerEmail: string }) => Promise<{ sourceRef: string }>
  charge: (input: { sourceRef: string, reference: string, amountCents: number, currency: string }) => Promise<ProviderTransaction>
  revokeSource: (sourceRef: string) => Promise<void>
}

export interface PaymentProvider {
  readonly name: string
  readonly capabilities: ProviderCapabilities
  readonly checkout: PaymentCheckoutPort
  readonly query: PaymentQueryPort
  readonly events?: PaymentEventsPort
  readonly refunds?: PaymentRefundsPort
  readonly authorizedCharges?: AuthorizedChargesPort
}

export class ProviderSignatureError extends Error {}
export class ProviderUnavailableError extends Error {}

/* ---------------------------------------------------------------- identity */

/** Identity proven by an external IdP (today: auth-broker-service with Google). Domain never sees Google. */
export interface ExternalIdentity {
  issuer: string
  subject: string
  email: string | null
  emailVerified: boolean
  tokenId: string
  expiresAt: Date
}

export interface IdentityAssertionVerifier {
  /** Verifies signature, issuer, audience and lifetime. Throws on failure. */
  verify: (assertion: string, expectedAudience: string) => ExternalIdentity
}

export interface PortalLinkClaims {
  ownerId: string
  storeId: string
  installationId: string
  scope: LinkScope
  tokenId: string
  expiresAt: Date
}

export interface OwnerSessionPort {
  /** Without restriction the session is FULL (identity verified by the IdP). */
  issue: (ownerId: string, restriction?: { storeId: string, scope: LinkScope }) => { token: string, expiresAt: Date }
  verify: (token: string) => OwnerPrincipal
  /** One-use, short-lived code that a register hands to the owner's browser to open the portal. */
  issuePortalLink: (c: { ownerId: string, storeId: string, installationId: string, scope: LinkScope }) => { code: string, tokenId: string, expiresAt: Date }
  verifyPortalLink: (code: string) => PortalLinkClaims
}

/* ---------------------------------------------------------------- permits */

export interface EntitlementSigner {
  sign: (claims: PermitClaims) => string
  jwks: () => { keys: Array<Record<string, unknown>> }
}

/* ---------------------------------------------------------------- fiscal / notifications */

export interface InvoiceRequest {
  applicationId: string
  storeId: string
  amountCents: number
  currency: string
  description: string
  periodStartAt: Date
  periodEndAt: Date
  paidAt: Date
}

/**
 * Electronic invoicing (DIAN). Independent from the payment receipt: a provider voucher is NOT an invoice.
 * The concrete tax obligation must be validated before production.
 */
export interface ElectronicInvoicePort {
  readonly name: string
  issueInvoice: (r: InvoiceRequest) => Promise<{ status: 'ISSUED' | 'NOT_CONFIGURED', externalId: string | null }>
  issueCreditNote: (r: { invoiceExternalId: string, amountCents: number, reason: string }) => Promise<{ externalId: string | null }>
}

export interface NotificationPort {
  notify: (n: { type: string, storeId: string, data: Record<string, unknown> }) => Promise<void>
}

/** Structured logger (implemented by shared/logger with redaction of sensitive keys). */
export interface LoggerPort {
  debug: (msg: string, data?: Record<string, unknown>) => void
  info: (msg: string, data?: Record<string, unknown>) => void
  warn: (msg: string, data?: Record<string, unknown>) => void
  error: (msg: string, data?: Record<string, unknown>) => void
}

/** Verifies signatures made with a POS installation key (EdDSA). Keeps cryptography out of use cases. */
export interface DeviceSignatureVerifier {
  /** Normalizes a device public key (SPKI PEM or JWK) to SPKI PEM; throws if it is not Ed25519. */
  normalizePublicKey: (value: string) => string
  /** Verifies a compact JWS and its time claims with the device key; returns the payload. Throws if invalid. */
  verify: (token: string, publicKeyPem: string, nowSeconds: number, maxLifetimeSeconds: number) => Record<string, unknown>
}
