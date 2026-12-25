import { DomainError } from '../../domain/errors'
import { mayStillBePaid } from '../../domain/payment'
import { type BillingDeps } from '../context'
import { type IncidentKind, type IncidentRecord, type IncidentResolution, type Tx } from '../ports/repositories'
import { type PaymentProcessor } from './payments'

/** Which explicit decisions each incident admits. Crediting requires the exact price of one period. */
const ALLOWED: Record<IncidentKind, readonly IncidentResolution[]> = {
  DUPLICATE_APPROVAL: ['REFUND', 'CREDIT_NEXT_PERIOD', 'NO_ACTION'],
  UNAPPLIED_PAYMENT: ['REFUND', 'CREDIT_NEXT_PERIOD', 'NO_ACTION'],
  AMOUNT_MISMATCH: ['REFUND', 'NO_ACTION'],
  ORPHAN_TRANSACTION: ['REFUND', 'NO_ACTION'],
  PAYMENT_REVERSED: ['NO_ACTION'],
  UNRESOLVED_ATTEMPT: ['NO_ACTION']
}

/**
 * Conciliation of payment incidents. Every decision is explicit, audited and exactly-once:
 * an incident is resolved once, a refund request is unique per transaction and a credit creates
 * a single application (UNIQUE provider_transaction_id).
 */
export class IncidentService {
  constructor (private readonly d: BillingDeps, private readonly payments: PaymentProcessor) {}

  async list (filter: { status?: IncidentRecord['status'], storeId?: string, limit?: number }): Promise<IncidentRecord[]> {
    return await this.d.repo.listIncidents({ ...filter, limit: Math.min(filter.limit ?? 100, 500) })
  }

  async resolve (actor: string, incidentId: string, input: { resolution: IncidentResolution, note: string }): Promise<IncidentRecord> {
    const now = this.d.clock.now()
    await this.d.uow.run(async tx => {
      const peek = await this.d.repo.findIncident(incidentId, tx)
      if (peek === null) throw new DomainError('NOT_FOUND', 'incident not found')
      // Global lock order: store → subscription → … → incident.
      if (peek.storeId !== null) {
        await this.d.repo.findStore(peek.storeId, tx, true)
        await this.d.repo.findSubscriptionByStore(peek.storeId, tx, true)
      }
      const incident = await this.d.repo.findIncident(incidentId, tx, true)
      if (incident === null) throw new DomainError('NOT_FOUND', 'incident not found')
      if (incident.status !== 'OPEN') throw new DomainError('INCIDENT_ALREADY_RESOLVED', 'incident already resolved')
      if (!ALLOWED[incident.kind].includes(input.resolution)) throw new DomainError('RESOLUTION_NOT_ALLOWED', `${input.resolution} is not allowed for ${incident.kind}`)

      let creditedApplicationId: string | null = null
      if (input.resolution === 'REFUND') {
        if (incident.providerTransactionId === null || incident.amountCents === null || incident.currency === null) throw new DomainError('RESOLUTION_NOT_ALLOWED', 'incident has no refundable transaction')
        const application = await this.d.repo.findApplicationByProviderTx(incident.providerTransactionId, tx)
        if (application !== null && application.reversedAt === null) throw new DomainError('RESOLUTION_NOT_ALLOWED', 'transaction pays a period; void it at the provider instead')
        await this.d.repo.createRefundRequest({ providerTransactionId: incident.providerTransactionId, amountCents: incident.amountCents, currency: incident.currency, reason: incident.kind }, tx)
      } else if (input.resolution === 'CREDIT_NEXT_PERIOD') {
        creditedApplicationId = await this.credit(incident, now, tx)
      }
      await this.d.repo.resolveIncident(incident.id, { resolution: input.resolution, resolvedBy: actor, note: input.note, creditedApplicationId, at: now }, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: 'payment.incident_resolved', subjectType: 'incident', subjectId: incident.id, data: { kind: incident.kind, resolution: input.resolution, note: input.note, creditedApplicationId } }, tx)
    })
    const done = await this.d.repo.findIncident(incidentId)
    if (done === null) throw new DomainError('NOT_FOUND', 'incident not found')
    return done
  }

  /** Applies the excess payment to the next period of the same price (same snapshot, same amount). */
  private async credit (incident: IncidentRecord, now: Date, tx: Tx): Promise<string> {
    if (incident.storeId === null || incident.obligationId === null || incident.providerTransactionId === null) throw new DomainError('RESOLUTION_NOT_ALLOWED', 'incident cannot be credited')
    const source = await this.d.repo.findObligation(incident.obligationId, tx)
    const sub = await this.d.repo.findSubscriptionByStore(incident.storeId, tx, true)
    if (source === null || sub === null) throw new DomainError('NOT_FOUND', 'obligation or subscription not found')
    if (incident.amountCents !== source.amountCents || incident.currency !== source.currency) throw new DomainError('RESOLUTION_NOT_ALLOWED', 'amount differs from one period; refund instead')
    const ptx = await this.d.repo.findProviderTxById(incident.providerTransactionId, tx, true)
    if (ptx === null || ptx.status !== 'APPROVED') throw new DomainError('RESOLUTION_NOT_ALLOWED', 'transaction is not approved')
    if (await this.d.repo.findApplicationByProviderTx(ptx.id, tx) !== null) throw new DomainError('RESOLUTION_NOT_ALLOWED', 'transaction already applied')

    const open = await this.d.repo.findOpenObligation(sub.id, tx, true)
    if (open !== null) {
      if ((await this.d.repo.listAttempts(open.id, tx)).some(a => mayStillBePaid(a, now))) throw new DomainError('PAYMENT_IN_PROGRESS', 'a payment for the next period is in progress')
      await this.d.repo.markObligation(open.id, { status: 'VOIDED', voidReason: 'SUPERSEDED_BY_CREDIT' }, tx)
    }
    const obligation = await this.d.repo.createObligation({ subscriptionId: sub.id, seq: sub.paidSeq + 1, priceId: source.priceId, priceSnapshot: source.priceSnapshot, amountCents: source.amountCents, currency: source.currency }, tx)
    const application = await this.payments.applyToObligation(sub, obligation, ptx, now, now, tx)
    return application.id
  }
}
