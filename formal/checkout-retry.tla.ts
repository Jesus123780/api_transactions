/**
 * One link (A) with a retry in the same page, optionally replaced by a price change (B) while it is live; every
 * webhook may be lost, late or out of order.
 *
 * Transcribed: mergeAttemptStatus, PaymentProcessor.applyProviderTransaction/applyApproval/reconcileAttempt and
 * CheckoutService.startCheckout. `ask`/`create` are split because another actor can act between the provider call
 * and the lock. A = obligation 1 (voided when B is created); B = obligation 2 of the same period.
 *
 * Bounds: one period, two links, two transactions in A (the second only after the first was refused or is still
 * pending) and one in B, one replacement. B's own follow-up is the same code as A's and is not repeated here.
 * Out of the model: the 24 h window (UNKNOWN + UNRESOLVED_ATTEMPT), amounts, voids, a lookup that is not
 * available, real SQL locks. A payment sent while the link is live is visible before `ended` (the grace period).
 */
type Tx = 'NONE' | 'PENDING' | 'DECLINED' | 'APPROVED'
type Fate = 'NONE' | 'CREDITED' | 'INCIDENT' | 'BOTH'

/** At the provider. */
let a1: Tx = 'NONE'
let a2: Tx = 'NONE'
let b: Tx = 'NONE'
let ended = false
/** Stored by us. */
let k1: Tx = 'NONE'
let k2: Tx = 'NONE'
let kb: Tx = 'NONE'
let fate1: Fate = 'NONE'
let fate2: Fate = 'NONE'
let fateB: Fate = 'NONE'
let paidSeq = 0
let linkB = false
let endedB = false
let bVoided = false
/** The worker still has a task for A. */
let watched = true
/** New checkout: the provider was asked; ghosts: which transactions were pending at that moment. */
let asked = false
let seen1 = false
let seen2 = false
let soldOverPending = false

const waiting = (): boolean => k1 !== 'APPROVED' && k2 !== 'APPROVED' && (k1 === 'PENDING' || k2 === 'PENDING')
/** The worker looks further than the attempt status: a second transaction may be pending in a link already paid. */
const anyPending = (): boolean => k1 === 'PENDING' || k2 === 'PENDING'
/** mayStillBePaid(B): its link is live, or a payment of it is known and has no result. */
const replacementInFlight = (): boolean => linkB && !bVoided && (kb === 'PENDING' || (kb === 'NONE' && !endedB))
/** Period already paid, or the replacement may still be paid: incident. Otherwise credit and void the replacement. */
const settleA = (): Fate => {
  if (paidSeq > 0 || replacementInFlight()) return 'INCIDENT'
  paidSeq += 1
  if (linkB) bVoided = true
  return 'CREDITED'
}
/** Lookups repeat an approval already recorded: with an application or an incident nothing else happens. */
const settleOnce = (fate: Fate): Fate => {
  if (fate !== 'NONE') return fate
  const outcome = settleA()
  return fate === 'NONE' ? outcome : outcome === 'CREDITED' ? 'BOTH' : fate
}
const apply1 = (): void => {
  if (a1 === 'NONE') return
  k1 = a1
  if (k1 === 'APPROVED') fate1 = settleOnce(fate1)
}
const apply2 = (): void => {
  if (a2 === 'NONE') return
  k2 = a2
  if (k2 === 'APPROVED') fate2 = settleOnce(fate2)
}

export function pay1 () { if (!ended && a1 === 'NONE') a1 = 'PENDING' }
export function pay2 () { if (!ended && a2 === 'NONE' && (a1 === 'DECLINED' || a1 === 'PENDING')) a2 = 'PENDING' }
export function payB () { if (linkB && !endedB && b === 'NONE') b = 'PENDING' }
export function approve1 () { if (a1 === 'PENDING') a1 = 'APPROVED' }
export function decline1 () { if (a1 === 'PENDING') a1 = 'DECLINED' }
export function approve2 () { if (a2 === 'PENDING') a2 = 'APPROVED' }
export function decline2 () { if (a2 === 'PENDING') a2 = 'DECLINED' }
export function approveB () { if (b === 'PENDING') b = 'APPROVED' }
export function declineB () { if (b === 'PENDING') b = 'DECLINED' }
export function endLink () { ended = true }
export function endLinkB () { if (linkB) endedB = true }

/** Webhooks: none is guaranteed to happen, and they arrive in any order. */
export function webhook1 () { apply1() }
export function webhook2 () { apply2() }
export function webhookB () {
  if (b === 'NONE' || kb === b) return
  kb = b
  if (kb !== 'APPROVED') return
  if (paidSeq > 0) { fateB = 'INCIDENT'; return }
  paidSeq += 1
  fateB = 'CREDITED'
}

/** The worker follows A, also refused, replaced or paid, until the provider answers once after the link ended. */
export function reconcile () {
  if (!watched) return
  apply1()
  apply2()
  if (ended && !anyPending()) watched = false
}

export function ask () {
  if (linkB || asked) return
  apply1()
  apply2()
  asked = true
  seen1 = a1 === 'PENDING'
  seen2 = a2 === 'PENDING'
}
export function create () {
  if (!asked) return
  asked = false
  if (paidSeq > 0 || waiting()) return
  soldOverPending = (seen1 && a1 === 'PENDING') || (seen2 && a2 === 'PENDING')
  linkB = true
}

/** H1: no other link is sold while a payment seen when asking has no result (one sent after asking ends in noSilentMoney). */
export const neverSoldOverPending = () => !soldOverPending
/** H2: when the follow-up of A ends, all its approved money is credited or has an incident. */
export const noSilentMoney = () => watched || ((a1 !== 'APPROVED' || fate1 !== 'NONE') && (a2 !== 'APPROVED' || fate2 !== 'NONE'))
/** The follow-up never ends with a transaction that can still be approved. */
export const followUpEndsWithResults = () => watched || (a1 !== 'PENDING' && a2 !== 'PENDING')
export const knownApprovalHasFate = () => (k1 !== 'APPROVED' || fate1 !== 'NONE') && (k2 !== 'APPROVED' || fate2 !== 'NONE') && (kb !== 'APPROVED' || fateB !== 'NONE')
export const creditedAtMostOnce = () => paidSeq <= 1 && Number(fate1 === 'CREDITED' || fate1 === 'BOTH') + Number(fate2 === 'CREDITED' || fate2 === 'BOTH') + Number(fateB === 'CREDITED') === paidSeq
/** Money handed over to support (which may be refunding it) is never credited by a repeated approval. */
export const creditedXorIncident = () => fate1 !== 'BOTH' && fate2 !== 'BOTH'
