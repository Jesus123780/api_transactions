export type DomainErrorCode =
  | 'INVALID_INTERVAL'
  | 'INVALID_PRICE'
  | 'PRICE_NOT_AVAILABLE'
  | 'TRIAL_ALREADY_USED'
  | 'SUBSCRIPTION_NOT_FOUND'
  | 'STORE_NOT_FOUND'
  | 'FORBIDDEN'
  | 'OBLIGATION_NOT_PAYABLE'
  | 'PAYMENT_IN_PROGRESS'
  | 'PAYMENT_ALREADY_APPROVED'
  | 'CHANGE_ALREADY_SCHEDULED'
  | 'NO_SCHEDULED_CHANGE'
  | 'INSTALLATION_REVOKED'
  | 'INSTALLATION_CONFLICT'
  | 'PRODUCT_MISMATCH'
  | 'DEVICE_LIMIT_REACHED'
  | 'PROVIDER_NOT_AVAILABLE'
  | 'CURRENCY_NOT_SUPPORTED'
  | 'CONCURRENT_MODIFICATION'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'INCIDENT_ALREADY_RESOLVED'
  | 'RESOLUTION_NOT_ALLOWED'

/** Business rule violation. Mapped to HTTP 4xx by the interface layer. */
export class DomainError extends Error {
  constructor (readonly code: DomainErrorCode, message: string) {
    super(message)
    this.name = 'DomainError'
  }
}
