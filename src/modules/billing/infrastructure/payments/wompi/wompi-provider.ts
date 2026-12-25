import { createHash, timingSafeEqual } from 'node:crypto'
import { type ProviderTxStatus } from '../../../domain/payment'
import {
  type CheckoutRequest, type CheckoutSession, type PaymentEventsPort, type PaymentProvider,
  type ProviderTransaction, ProviderSignatureError, ProviderUnavailableError, type VerifiedProviderEvent
} from '../../../application/ports/services'

/**
 * Wompi Colombia adapter (Checkout Web + transaction lookup + event verification).
 * Docs (read 2026-12-13): widget-checkout-web (Paso 3 firma de integridad), eventos (Seguridad: checksum),
 * seguimiento-de-transacciones (GET /v1/transactions/:id con llave privada), ambientes-y-llaves.
 * Secrets stay in this adapter; nothing secret is returned to clients or logged.
 */
export interface WompiConfig {
  environment: 'sandbox' | 'production'
  apiBase: string
  checkoutUrl: string
  publicKey: string
  privateKey: string
  integritySecret: string
  eventsSecret: string
  timeoutMs: number
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

const safeEqualHex = (a: string, b: string): boolean => {
  const x = Buffer.from(a.toLowerCase(), 'utf8')
  const y = Buffer.from(b.toLowerCase(), 'utf8')
  return x.length === y.length && timingSafeEqual(x, y)
}

const STATUS: Record<string, ProviderTxStatus> = { PENDING: 'PENDING', APPROVED: 'APPROVED', DECLINED: 'DECLINED', VOIDED: 'VOIDED', ERROR: 'ERROR' }

/** Firma de integridad: SHA256(<reference><amount_in_cents><currency>[<expiration_time>]<integrity_secret>). */
export const wompiIntegritySignature = (r: { reference: string, amountCents: number, currency: string, expirationTime?: string }, secret: string): string => {
  if (secret === '' || r.reference === '' || !Number.isSafeInteger(r.amountCents) || r.amountCents <= 0) throw new ProviderSignatureError('cannot build integrity signature')
  return sha256(`${r.reference}${r.amountCents}${r.currency}${r.expirationTime ?? ''}${secret}`)
}

const readPath = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((acc, k) => (acc !== null && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), obj)

export class WompiEvents implements PaymentEventsPort {
  constructor (private readonly secret: string, private readonly environment: 'sandbox' | 'production') {}

  verifyEvent (rawBody: Buffer, headers: Record<string, string | string[] | undefined>): VerifiedProviderEvent {
    let body: Record<string, any>
    try { body = JSON.parse(rawBody.toString('utf8')) } catch { throw new ProviderSignatureError('invalid JSON') }
    const props = body?.signature?.properties
    const checksum = body?.signature?.checksum
    const timestamp = body?.timestamp
    if (!Array.isArray(props) || props.length === 0 || typeof checksum !== 'string' || (typeof timestamp !== 'number' && typeof timestamp !== 'string')) {
      throw new ProviderSignatureError('missing signature')
    }
    // Properties are read from each event (Wompi may change the list) and point into `data`.
    const values = props.map((p: unknown) => {
      if (typeof p !== 'string') throw new ProviderSignatureError('invalid signature property')
      const v = readPath(body.data, p)
      if (v === undefined || v === null || typeof v === 'object') throw new ProviderSignatureError('signature property missing')
      return String(v)
    })
    const expected = sha256(`${values.join('')}${String(timestamp)}${this.secret}`)
    if (!safeEqualHex(expected, checksum)) throw new ProviderSignatureError('checksum mismatch')
    const header = headers['x-event-checksum']
    const headerValue = Array.isArray(header) ? header[0] : header
    if (headerValue !== undefined && !safeEqualHex(headerValue, checksum)) throw new ProviderSignatureError('header checksum mismatch')
    const expectedEnv = this.environment === 'production' ? 'prod' : 'test'
    if (body.environment !== undefined && body.environment !== expectedEnv) throw new ProviderSignatureError('event environment mismatch')

    const tx = body?.data?.transaction ?? {}
    const id = typeof tx.id === 'string' || typeof tx.id === 'number' ? String(tx.id) : null
    return {
      eventKey: `${String(body.event)}:${id ?? 'none'}:${String(tx.status ?? '')}`,
      eventType: String(body.event ?? 'unknown'),
      providerTxId: body.event === 'transaction.updated' ? id : null,
      reference: typeof tx.reference === 'string' ? tx.reference : null
    }
  }
}

/** Validated provider transaction, or null when the payload is not a transaction this adapter understands. */
const toTransaction = (d: Record<string, any> | null | undefined): ProviderTransaction | null => {
  const status = STATUS[String(d?.status)]
  if (d == null || status === undefined || typeof d.reference !== 'string') return null
  const amount = Number(d.amount_in_cents)
  if (!Number.isSafeInteger(amount)) return null
  return {
    providerTxId: String(d.id),
    reference: d.reference,
    status,
    amountCents: amount,
    currency: String(d.currency),
    paymentMethodType: typeof d.payment_method_type === 'string' ? d.payment_method_type : null,
    finalizedAt: typeof d.finalized_at === 'string' ? new Date(d.finalized_at) : null
  }
}

export const createWompiProvider = (cfg: WompiConfig, fetchFn: FetchFn = fetch): PaymentProvider => {
  const http = async (path: string): Promise<Response> => {
    try {
      return await fetchFn(`${cfg.apiBase.replace(/\/$/, '')}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${cfg.privateKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(cfg.timeoutMs)
      })
    } catch {
      throw new ProviderUnavailableError('wompi unreachable or timeout')
    }
  }

  /** A body that is not JSON (proxy page, cut connection) is an outage, not a result. */
  const readBody = async (res: Response): Promise<{ data?: unknown } | null> => {
    try {
      return await res.json() as { data?: unknown } | null
    } catch {
      throw new ProviderUnavailableError('unreadable wompi response')
    }
  }

  return {
    name: 'wompi',
    capabilities: { checkout: true, query: true, events: true, refunds: false, authorizedCharges: false, currencies: ['COP'] },
    checkout: {
      async createCheckout (r: CheckoutRequest): Promise<CheckoutSession> {
        const expirationTime = r.expiresAt.toISOString()
        // Throws ProviderSignatureError: the caller's transaction is rolled back, nothing is created.
        const signature = wompiIntegritySignature({ reference: r.reference, amountCents: r.amountCents, currency: r.currency, expirationTime }, cfg.integritySecret)
        const params: Record<string, string | number> = {
          'public-key': cfg.publicKey,
          currency: r.currency,
          'amount-in-cents': r.amountCents,
          reference: r.reference,
          'signature:integrity': signature,
          'redirect-url': r.redirectUrl,
          'expiration-time': expirationTime
        }
        const url = new URL(cfg.checkoutUrl)
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v))
        return { kind: 'REDIRECT', url: url.toString(), params }
      }
    },
    query: {
      async getTransaction (id: string): Promise<ProviderTransaction | null> {
        if (!/^[A-Za-z0-9-]{1,64}$/.test(id)) return null
        const res = await http(`/transactions/${encodeURIComponent(id)}`)
        if (res.status === 404) return null
        if (res.status >= 500 || res.status === 429) throw new ProviderUnavailableError(`wompi status ${res.status}`)
        if (!res.ok) throw new ProviderUnavailableError(`wompi rejected lookup (${res.status})`)
        const t = toTransaction((await readBody(res))?.data as Record<string, any> | null | undefined)
        if (t === null) throw new ProviderUnavailableError('unexpected wompi response')
        return t
      },
      /**
       * GET /v1/transactions?reference= works (sandbox, verified 2026-12-24) but Wompi does not document it.
       * A withdrawn endpoint (400/404/422) or an answer this adapter does not understand is null, never "no payment":
       * the attempt follows its normal 24 h window instead of expiring with the link or failing the task forever.
       */
      async findByReference (reference: string): Promise<ProviderTransaction[] | null> {
        const res = await http(`/transactions?reference=${encodeURIComponent(reference)}`)
        if ([400, 404, 422].includes(res.status)) return null
        if (!res.ok) throw new ProviderUnavailableError(`wompi status ${res.status}`)
        const data = (await readBody(res))?.data
        if (!Array.isArray(data)) return null
        const own = (data as Array<Record<string, any> | null>).filter(d => typeof d?.reference !== 'string' || d.reference === reference)
        const found = own.map(d => toTransaction(d)).filter((t): t is ProviderTransaction => t !== null)
        return found.length === 0 && own.length > 0 ? null : found
      }
    },
    events: new WompiEvents(cfg.eventsSecret, cfg.environment)
  }
}
