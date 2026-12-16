import { type BillingDeps } from '../context'
import { type OutboxEvent } from '../ports/repositories'

/**
 * Fiscal integration as an outbox subscriber: the subscription core only emits PAYMENT_APPLIED /
 * PAYMENT_REVERSED. Invoices and credit notes are separate records from obligations, transactions,
 * payment receipts and refunds. Plugging a real DIAN provider = new ElectronicInvoicePort adapter.
 */
export const invoicingHandlers = (d: BillingDeps): Record<string, (e: OutboxEvent) => Promise<void>> => ({
  PAYMENT_APPLIED: async (e) => {
    const p = e.payload as { applicationId: string, storeId: string, amountCents: number, currency: string, periodStartAt: string, periodEndAt: string, paidAt: string, description: string }
    const r = await d.invoicer.issueInvoice({
      applicationId: p.applicationId,
      storeId: p.storeId,
      amountCents: p.amountCents,
      currency: p.currency,
      description: p.description,
      periodStartAt: new Date(p.periodStartAt),
      periodEndAt: new Date(p.periodEndAt),
      paidAt: new Date(p.paidAt)
    })
    await d.repo.upsertInvoice({ applicationId: p.applicationId, status: r.status, provider: d.invoicer.name, externalId: r.externalId, lastError: null })
  },
  PAYMENT_REVERSED: async (e) => {
    // Credit notes require an issued invoice; with the no-op adapter nothing is issued.
    d.logger.info('reversal recorded for invoicing', { applicationId: (e.payload as { applicationId: string }).applicationId })
  }
})
