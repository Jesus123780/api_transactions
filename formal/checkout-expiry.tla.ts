/**
 * Two consecutive payment links (attempts) of the same obligation, same price, with the webhook lost or late.
 *
 * Transcribed: PaymentProcessor.reconcileAttempt/expireUnpaid/applyProviderTransaction and CheckoutService.startCheckout.
 * `clock` = LIVE (link payable) → CLOSING (ended, within CHECKOUT_EXPIRY_GRACE_SECONDS) → CLOSED. A payment submitted while
 * LIVE becomes visible at the provider before CLOSED: that is the assumption behind the grace period.
 * `lookup1`/`expire1` and `settle2`/`create2` are split because another actor can act between the provider call and the lock.
 *
 * Bounds: one obligation, two links, one transaction per link. Out of the model: price change while a link is live
 * (it opens an incident by policy), declined retries, Wompi withdrawing the lookup by reference, real SQL locks.
 */
type Clock = 'LIVE' | 'CLOSING' | 'CLOSED'
type Provider = 'NONE' | 'SENT' | 'PENDING' | 'APPROVED'
type Local = 'NONE' | 'CREATED' | 'PENDING' | 'APPROVED' | 'EXPIRED'

let clock1: Clock = 'LIVE'
let provider1: Provider = 'NONE'
let provider2: Provider = 'NONE'
let local1: Local = 'CREATED'
let local2: Local = 'NONE'
/** Worker or poll: the provider answered "nothing" after the grace period. */
let sawNothing = false
/** New checkout: earlier links were asked and none was paid; `askedClosed` = the question was made after the grace period. */
let settled = false
let askedClosed = false
let credits = 0

const credit = (): void => { if (credits === 0) credits += 1 }

/** The link ends; a payment sent in the last second becomes visible before the grace is over. */
export function tick () {
  if (clock1 === 'LIVE') clock1 = 'CLOSING'
  else if (clock1 === 'CLOSING' && provider1 !== 'SENT') clock1 = 'CLOSED'
}

export function buyerSubmits () { if (clock1 === 'LIVE' && provider1 === 'NONE') provider1 = 'SENT' }
export function providerRegisters () { if (provider1 === 'SENT') provider1 = 'PENDING' }
export function bankApproves () { if (provider1 === 'PENDING') provider1 = 'APPROVED' }

/** Webhook or lookup result applied under lock. */
export function applyResult1 () {
  if (provider1 === 'PENDING' && local1 === 'CREATED') local1 = 'PENDING'
  else if (provider1 === 'APPROVED' && local1 !== 'APPROVED') { local1 = 'APPROVED'; credit() }
}

export function lookup1 () { if (clock1 === 'CLOSED' && provider1 === 'NONE' && local1 === 'CREATED') sawNothing = true }
export function expire1 () { if (sawNothing && local1 === 'CREATED') local1 = 'EXPIRED' }

export function settle2 () {
  if (local2 !== 'NONE' || settled) return
  if (provider1 === 'APPROVED') { if (local1 !== 'APPROVED') { local1 = 'APPROVED'; credit() } return }
  if (provider1 === 'PENDING' && local1 === 'CREATED') { local1 = 'PENDING'; return }
  settled = true
  askedClosed = clock1 === 'CLOSED'
}

/** In the transaction: pending result, closing link and paid obligation are refused; a live link is reused. */
export function create2 () {
  if (!settled || local2 !== 'NONE' || credits > 0) return
  if (local1 === 'PENDING' || !askedClosed) { settled = false; return }
  if (local1 === 'CREATED') local1 = 'EXPIRED'
  local2 = 'CREATED'
}

export function buyerPays2 () { if (local2 === 'CREATED' && provider2 === 'NONE') provider2 = 'APPROVED' }
export function applyResult2 () { if (provider2 === 'APPROVED' && local2 === 'CREATED') { local2 = 'APPROVED'; credit() } }

/** The buyer is never charged twice for the same period. */
export const neverChargedTwice = () => !(provider1 !== 'NONE' && provider2 !== 'NONE')
/** "Expired" is only said when no payment exists at the provider. */
export const expiredMeansUnpaid = () => local1 !== 'EXPIRED' || provider1 === 'NONE'
export const creditedAtMostOnce = () => credits <= 1
/** Coverage only comes from an approved transaction. */
export const creditNeedsApproval = () => credits === 0 || provider1 === 'APPROVED' || provider2 === 'APPROVED'
