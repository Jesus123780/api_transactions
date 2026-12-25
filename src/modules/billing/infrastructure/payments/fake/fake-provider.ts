import { createHash } from 'node:crypto'
import { type ProviderTxStatus } from '../../../domain/payment'
import { type PaymentProvider, type ProviderTransaction, ProviderSignatureError, ProviderUnavailableError } from '../../../application/ports/services'

/**
 * Simulated gateway for local development and automated tests (forbidden in production by config).
 * Events are signed with a local secret so the webhook path (verification, inbox, dedupe) is exercised.
 */
export class FakeGateway {
  readonly transactions = new Map<string, ProviderTransaction>()
  failQueries = false
  /** Simulates providers with and without a lookup by reference. */
  referenceLookup = true
  private seq = 0

  constructor (readonly secret = 'fake-events-secret') {}

  pay (reference: string, amountCents: number, status: ProviderTxStatus, finalizedAt: Date, currency = 'COP'): ProviderTransaction {
    const tx: ProviderTransaction = { providerTxId: `fake-${++this.seq}`, reference, status, amountCents, currency, paymentMethodType: 'CARD', finalizedAt }
    this.transactions.set(tx.providerTxId, tx)
    return tx
  }

  setStatus (providerTxId: string, status: ProviderTxStatus): void {
    const tx = this.transactions.get(providerTxId)
    if (tx !== undefined) this.transactions.set(providerTxId, { ...tx, status })
  }

  /** Builds a signed webhook body for a transaction snapshot. */
  event (tx: ProviderTransaction): { body: Buffer, headers: Record<string, string> } {
    const payload = { event: 'transaction.updated', data: { id: tx.providerTxId, status: tx.status, reference: tx.reference } }
    const raw = JSON.stringify(payload)
    const checksum = createHash('sha256').update(raw + this.secret).digest('hex')
    return { body: Buffer.from(raw), headers: { 'x-fake-signature': checksum } }
  }

  provider (): PaymentProvider {
    return {
      name: 'fake',
      capabilities: { checkout: true, query: true, events: true, refunds: false, authorizedCharges: false, currencies: ['COP'] },
      checkout: {
        createCheckout: async (r) => {
          if (r.reference === '' || r.amountCents <= 0) throw new ProviderSignatureError('cannot sign')
          return { kind: 'REDIRECT', url: `https://fake.local/pay?reference=${encodeURIComponent(r.reference)}`, params: { reference: r.reference, amountCents: r.amountCents, currency: r.currency } }
        }
      },
      query: {
        getTransaction: async (id) => {
          if (this.failQueries) throw new ProviderUnavailableError('fake outage')
          return this.transactions.get(id) ?? null
        },
        findByReference: async (reference) => {
          if (this.failQueries) throw new ProviderUnavailableError('fake outage')
          if (!this.referenceLookup) return null
          return [...this.transactions.values()].filter(t => t.reference === reference)
        }
      },
      events: {
        verifyEvent: (raw, headers) => {
          const sig = headers['x-fake-signature']
          const expected = createHash('sha256').update(raw.toString('utf8') + this.secret).digest('hex')
          if (sig !== expected) throw new ProviderSignatureError('bad signature')
          const body = JSON.parse(raw.toString('utf8')) as { event: string, data: { id: string, status: string, reference: string } }
          return { eventKey: `${body.event}:${body.data.id}:${body.data.status}`, eventType: body.event, providerTxId: body.data.id, reference: body.data.reference }
        }
      }
    }
  }
}
