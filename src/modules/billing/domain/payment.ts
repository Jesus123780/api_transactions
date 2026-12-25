/** Payment-side value types and monotonic status rules (provider independent). */

export type ProviderTxStatus = 'PENDING' | 'APPROVED' | 'DECLINED' | 'VOIDED' | 'ERROR'

export type AttemptStatus = 'CREATED' | 'PENDING' | 'APPROVED' | 'DECLINED' | 'ERROR' | 'VOIDED' | 'EXPIRED' | 'UNKNOWN'

export type ObligationStatus = 'OPEN' | 'PAID' | 'VOIDED' | 'REVERSED'

export const FINAL_TX: readonly ProviderTxStatus[] = ['APPROVED', 'DECLINED', 'VOIDED', 'ERROR']

/**
 * Allowed transitions of a provider transaction as seen by us.
 * Out-of-order events can never move a final status back to PENDING; APPROVED may only become VOIDED.
 */
export const canTransitionTx = (from: ProviderTxStatus, to: ProviderTxStatus): boolean => {
  if (from === to) return false
  if (from === 'PENDING') return true
  if (from === 'APPROVED') return to === 'VOIDED'
  return false
}

/**
 * An attempt (one reference) may receive several provider transactions (Wompi retry: declined + approved
 * with the same reference). The result depends on the set of known transactions, not on their arrival order:
 * an approval wins, then a transaction still pending keeps the attempt waiting, then the refusals.
 * `others` = stored statuses of the other transactions of the reference.
 */
export const mergeAttemptStatus = (current: AttemptStatus, tx: ProviderTxStatus, others: readonly ProviderTxStatus[] = []): AttemptStatus => {
  if (current === 'APPROVED' && tx !== 'VOIDED') return 'APPROVED'
  const known = [tx, ...others]
  if (known.includes('APPROVED')) return 'APPROVED'
  // UNKNOWN is under manual review: the refusal of one transaction does not reopen it while another is pending.
  if (known.includes('PENDING')) return current === 'UNKNOWN' && tx !== 'PENDING' ? 'UNKNOWN' : 'PENDING'
  if (current === 'VOIDED' || known.includes('VOIDED')) return 'VOIDED'
  return known.includes('DECLINED') ? 'DECLINED' : 'ERROR'
}

export const isAttemptInFlight = (s: AttemptStatus): boolean => s === 'CREATED' || s === 'PENDING' || s === 'UNKNOWN'

/** Still open on our side: the provider may yet report a result (UNKNOWN is closed and goes to manual review). */
export const isAttemptOpen = (s: AttemptStatus): boolean => s === 'CREATED' || s === 'PENDING'

interface AttemptView { status: AttemptStatus, lastProviderTxId: string | null, expiresAt: Date }

/** A provider transaction exists without a final result: charging again could double charge. */
export const isAwaitingProviderResult = (a: AttemptView): boolean => isAttemptOpen(a.status) && a.lastProviderTxId !== null

/** The obligation must not be voided or replaced while this attempt could still be paid. */
export const mayStillBePaid = (a: AttemptView, now: Date): boolean =>
  isAwaitingProviderResult(a) || (isAttemptOpen(a.status) && a.expiresAt.getTime() > now.getTime())

/** Room for a payment sent in the last second of the link and for clock differences with the provider. */
export const CHECKOUT_EXPIRY_GRACE_SECONDS = 120

/** The link can no longer be opened and no provider transaction is known. Only valid right after asking the provider. */
export const isExpiredUnpaid = (a: AttemptView, now: Date): boolean =>
  isAttemptOpen(a.status) && a.lastProviderTxId === null && now.getTime() >= a.expiresAt.getTime() + CHECKOUT_EXPIRY_GRACE_SECONDS * 1000

/** Refused, but the buyer can try again in the same page until the link ends. */
export const mayBeRetried = (a: AttemptView, now: Date): boolean =>
  (a.status === 'DECLINED' || a.status === 'ERROR') && now.getTime() < a.expiresAt.getTime() + CHECKOUT_EXPIRY_GRACE_SECONDS * 1000

/**
 * The link ended but "no payment" is not certain yet: the provider was asked (askedAt) before the end of the
 * grace period, so a payment sent in the last second may not have been visible.
 */
export const isLinkClosing = (a: AttemptView, now: Date, askedAt: Date): boolean =>
  isAttemptOpen(a.status) && a.lastProviderTxId === null && a.expiresAt.getTime() <= now.getTime() && !isExpiredUnpaid(a, askedAt)

export interface Money { amountCents: number, currency: string }

export const assertMoney = (m: Money): Money => {
  if (!Number.isSafeInteger(m.amountCents) || m.amountCents <= 0) throw new RangeError('amount must be a positive integer of cents')
  if (!/^[A-Z]{3}$/.test(m.currency)) throw new RangeError('currency must be ISO-4217')
  return m
}
