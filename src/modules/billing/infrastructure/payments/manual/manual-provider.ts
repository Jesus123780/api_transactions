import { type BillingRepository } from '../../../application/ports/repositories'
import { type PaymentProvider, type ProviderTransaction } from '../../../application/ports/services'

/**
 * Second adapter: manual payments (bank transfer, cash at office) confirmed by an operator through the
 * admin API. Proves that a provider without webhooks plugs in without touching the domain or the POS.
 */
export const createManualProvider = (repo: BillingRepository): PaymentProvider => ({
  name: 'manual',
  capabilities: { checkout: true, query: true, events: false, refunds: false, authorizedCharges: false, currencies: ['COP'] },
  checkout: {
    async createCheckout (r) {
      return {
        kind: 'INSTRUCTIONS',
        url: null,
        params: { reference: r.reference, amountCents: r.amountCents, currency: r.currency, expiresAt: r.expiresAt.toISOString() },
        instructions: `Pague ${r.amountCents / 100} ${r.currency} indicando la referencia ${r.reference}. El pago se acredita cuando un operador lo confirme.`
      }
    }
  },
  query: {
    async getTransaction (id: string): Promise<ProviderTransaction | null> {
      const c = await repo.findManualConfirmation(id)
      if (c === null) return null
      return { providerTxId: c.providerTxId, reference: c.reference, status: c.status, amountCents: c.amountCents, currency: c.currency, paymentMethodType: 'MANUAL', finalizedAt: c.confirmedAt }
    }
  }
})
