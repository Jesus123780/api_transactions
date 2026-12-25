import { createHash } from 'node:crypto'
import { createWompiProvider, WompiEvents, wompiIntegritySignature } from '../../src/modules/billing/infrastructure/payments/wompi/wompi-provider'
import { ProviderSignatureError, ProviderUnavailableError } from '../../src/modules/billing/application/ports/services'

/** Simulated responses only. The real sandbox is exercised by `npm run sandbox:wompi:check`. */
const cfg = {
  environment: 'sandbox' as const,
  apiBase: 'https://sandbox.wompi.co/v1',
  checkoutUrl: 'https://checkout.wompi.co/p/',
  publicKey: 'pub_test_FAKEFAKE',
  privateKey: 'prv_test_FAKEFAKE',
  integritySecret: 'test_integrity_FAKEFAKE',
  eventsSecret: 'test_events_FAKEFAKE',
  timeoutMs: 50
}
const sha = (s: string): string => createHash('sha256').update(s).digest('hex')

const signedEvent = (tx: Record<string, unknown>, secret = cfg.eventsSecret, env = 'test'): { raw: Buffer, checksum: string } => {
  const timestamp = 1_800_000_000
  const props = ['transaction.id', 'transaction.status', 'transaction.amount_in_cents']
  const checksum = sha(`${String(tx.id)}${String(tx.status)}${String(tx.amount_in_cents)}${timestamp}${secret}`)
  const body = { event: 'transaction.updated', data: { transaction: tx }, environment: env, signature: { properties: props, checksum }, timestamp, sent_at: '2027-01-01T00:00:00.000Z' }
  return { raw: Buffer.from(JSON.stringify(body)), checksum }
}

describe('Wompi integrity signature', () => {
  it('concatenates reference + amount + currency + expiration + secret (doc: Paso 3)', () => {
    const sig = wompiIntegritySignature({ reference: 'R-1', amountCents: 2490000, currency: 'COP', expirationTime: '2027-06-09T20:28:50.000Z' }, 'test_integrity_X')
    expect(sig).toBe(sha('R-12490000COP2027-06-09T20:28:50.000Ztest_integrity_X'))
  })

  it('fails safely when the signature cannot be built', () => {
    expect(() => wompiIntegritySignature({ reference: 'R', amountCents: 100, currency: 'COP' }, '')).toThrow(ProviderSignatureError)
    expect(() => wompiIntegritySignature({ reference: 'R', amountCents: 0, currency: 'COP' }, 's')).toThrow(ProviderSignatureError)
  })

  it('checkout carries server amount and signature, never private keys', async () => {
    const p = createWompiProvider(cfg, async () => { throw new Error('no network') })
    const s = await p.checkout.createCheckout({ reference: 'SUB-1-x', amountCents: 5000000, currency: 'COP', expiresAt: new Date('2027-01-01T01:00:00Z'), redirectUrl: 'https://portal/return', description: 'x' })
    expect(s.url).toContain('signature%3Aintegrity=')
    expect(s.params['amount-in-cents']).toBe(5000000)
    expect(JSON.stringify(s)).not.toContain(cfg.privateKey)
    expect(JSON.stringify(s)).not.toContain(cfg.integritySecret)
  })
})

describe('Wompi events (checksum)', () => {
  const events = new WompiEvents(cfg.eventsSecret, 'sandbox')
  const tx = { id: '1234-1610641025-49201', status: 'APPROVED', amount_in_cents: 4490000, reference: 'SUB-1-abc' }

  it('accepts a valid event and derives a stable dedupe key', () => {
    const { raw, checksum } = signedEvent(tx)
    const ev = events.verifyEvent(raw, { 'x-event-checksum': checksum })
    expect(ev).toEqual({ eventKey: 'transaction.updated:1234-1610641025-49201:APPROVED', eventType: 'transaction.updated', providerTxId: tx.id, reference: tx.reference })
  })

  it('rejects tampered data, wrong secret, header mismatch and wrong environment', () => {
    const { raw } = signedEvent(tx)
    const tampered = Buffer.from(raw.toString().replace('4490000', '100'))
    expect(() => events.verifyEvent(tampered, {})).toThrow(ProviderSignatureError)
    expect(() => events.verifyEvent(signedEvent(tx, 'test_events_OTHER').raw, {})).toThrow(ProviderSignatureError)
    expect(() => events.verifyEvent(raw, { 'x-event-checksum': 'deadbeef' })).toThrow(ProviderSignatureError)
    expect(() => events.verifyEvent(signedEvent(tx, cfg.eventsSecret, 'prod').raw, {})).toThrow(ProviderSignatureError)
    expect(() => events.verifyEvent(Buffer.from('not json'), {})).toThrow(ProviderSignatureError)
  })
})

describe('Wompi transaction lookup (mocked HTTP)', () => {
  it('maps the transaction and uses the private key server-side', async () => {
    let auth = ''
    const p = createWompiProvider(cfg, async (url, init) => {
      auth = String((init?.headers as Record<string, string>).Authorization)
      expect(url).toBe('https://sandbox.wompi.co/v1/transactions/tx-1')
      return new Response(JSON.stringify({ data: { id: 'tx-1', reference: 'R', status: 'APPROVED', amount_in_cents: 100, currency: 'COP', payment_method_type: 'NEQUI', finalized_at: '2027-01-31T14:43:00.000Z' } }), { status: 200 })
    })
    const t = await p.query.getTransaction('tx-1')
    expect(auth).toBe(`Bearer ${cfg.privateKey}`)
    expect(t).toEqual({ providerTxId: 'tx-1', reference: 'R', status: 'APPROVED', amountCents: 100, currency: 'COP', paymentMethodType: 'NEQUI', finalizedAt: new Date('2027-01-31T14:43:00.000Z') })
  })

  it('404 → null; 5xx, timeout and unexpected payloads → ProviderUnavailableError', async () => {
    expect(await createWompiProvider(cfg, async () => new Response('{}', { status: 404 })).query.getTransaction('x')).toBeNull()
    await expect(createWompiProvider(cfg, async () => new Response('{}', { status: 503 })).query.getTransaction('x')).rejects.toBeInstanceOf(ProviderUnavailableError)
    await expect(createWompiProvider(cfg, async () => { throw new Error('timeout') }).query.getTransaction('x')).rejects.toBeInstanceOf(ProviderUnavailableError)
    await expect(createWompiProvider(cfg, async () => new Response(JSON.stringify({ data: { status: 'WEIRD' } }), { status: 200 })).query.getTransaction('x')).rejects.toBeInstanceOf(ProviderUnavailableError)
    await expect(createWompiProvider(cfg, async () => new Response('<html>', { status: 200 })).query.getTransaction('x')).rejects.toBeInstanceOf(ProviderUnavailableError)
    expect(await createWompiProvider(cfg, async () => { throw new Error('must not be called') }).query.getTransaction('../etc')).toBeNull()
  })

  it('finds by reference: exact matches only; a withdrawn or unintelligible answer is null, an outage is retried', async () => {
    const tx = (over: Record<string, unknown>): Record<string, unknown> => ({ id: 'tx-1', reference: 'SUB-1-a_b', status: 'APPROVED', amount_in_cents: 100, currency: 'COP', ...over })
    const find = async (res: () => Response): Promise<unknown> => await createWompiProvider(cfg, async (url) => {
      expect(url).toBe('https://sandbox.wompi.co/v1/transactions?reference=SUB-1-a_b')
      return res()
    }).query.findByReference?.('SUB-1-a_b')
    const ok = (data: unknown) => () => new Response(JSON.stringify({ data }), { status: 200 })
    expect(await find(ok([tx({}), tx({ id: 'tx-2', reference: 'OTHER' }), tx({ id: 'tx-3', status: 'WEIRD' })]))).toEqual([expect.objectContaining({ providerTxId: 'tx-1', status: 'APPROVED', amountCents: 100 })])
    expect(await find(ok([]))).toEqual([])
    expect(await find(ok([tx({ id: 'tx-2', reference: 'OTHER' })]))).toEqual([])
    for (const code of [400, 404, 422]) expect(await find(() => new Response('{}', { status: code }))).toBeNull()
    for (const data of [undefined, null, {}, [tx({ status: 'WEIRD' })], [null]]) expect(await find(ok(data))).toBeNull()
    await expect(find(() => new Response('<html>', { status: 200 }))).rejects.toBeInstanceOf(ProviderUnavailableError)
    await expect(find(() => new Response('{}', { status: 401 }))).rejects.toBeInstanceOf(ProviderUnavailableError)
    await expect(find(() => new Response('{}', { status: 503 }))).rejects.toBeInstanceOf(ProviderUnavailableError)
  })
})
