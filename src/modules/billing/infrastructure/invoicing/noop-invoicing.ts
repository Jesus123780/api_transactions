import { type Logger } from '../../../../shared/logger'
import { type ElectronicInvoicePort, type NotificationPort } from '../../application/ports/services'

/**
 * Placeholder until the DIAN obligation is validated: records NOT_CONFIGURED, issues nothing.
 * A real provider adapter implements ElectronicInvoicePort; the subscription core does not change.
 */
export class NotConfiguredInvoicing implements ElectronicInvoicePort {
  readonly name = 'not-configured'
  async issueInvoice (): Promise<{ status: 'NOT_CONFIGURED', externalId: null }> { return { status: 'NOT_CONFIGURED', externalId: null } }
  async issueCreditNote (): Promise<{ externalId: null }> { return { externalId: null } }
}

/** Notification placeholder (email/WhatsApp/push adapters come later). Logs only ids, never personal data. */
export class LogNotifier implements NotificationPort {
  constructor (private readonly logger: Logger) {}
  async notify (n: { type: string, storeId: string, data: Record<string, unknown> }): Promise<void> {
    this.logger.info('billing notification', { type: n.type, storeId: n.storeId, dueAt: n.data.dueAt })
  }
}
