import { type PaymentProvider } from '../../src/modules/billing/application/ports/services'
import { createWompiProvider } from '../../src/modules/billing/infrastructure/payments/wompi/wompi-provider'
import { Harness } from '../helpers/harness'

/**
 * Contract every payment adapter must pass (fake, manual, Wompi with simulated HTTP).
 * A new provider (Mercado Pago, PayU, Stripe…) adds one entry here; the domain does not change.
 */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeAll(async () => { await h.reset() })

interface Subject { provider: PaymentProvider, seed: (reference: string, amountCents: number) => Promise<string> }

const wompiStore = new Map<string, Record<string, unknown>>()
const subjects: Record<string, () => Subject> = {
  fake: () => ({ provider: h.gateway.provider(), seed: async (r, a) => h.gateway.pay(r, a, 'APPROVED', h.clock.now()).providerTxId }),
  manual: () => ({
    provider: h.services.deps.providers.get('manual'),
    seed: async (r, a) => {
      const id = `manual-contract-${r}`
      await h.services.repo.insertManualConfirmation({ reference: r, providerTxId: id, amountCents: a, currency: 'COP', status: 'APPROVED', confirmedBy: 'test', confirmedAt: h.clock.now() })
      return id
    }
  }),
  wompi: () => ({
    provider: createWompiProvider({ environment: 'sandbox', apiBase: 'https://sandbox.wompi.co/v1', checkoutUrl: 'https://checkout.wompi.co/p/', publicKey: 'pub_test_x', privateKey: 'prv_test_x', integritySecret: 'test_integrity_x', eventsSecret: 'test_events_x', timeoutMs: 100 },
      async (url) => {
        const id = url.split('/').pop() ?? ''
        const data = wompiStore.get(id)
        return data === undefined ? new Response('{}', { status: 404 }) : new Response(JSON.stringify({ data }), { status: 200 })
      }),
    seed: async (r, a) => {
      const id = `w-${r}`
      wompiStore.set(id, { id, reference: r, status: 'APPROVED', amount_in_cents: a, currency: 'COP', payment_method_type: 'CARD', finalized_at: new Date().toISOString() })
      return id
    }
  })
}

describe.each(Object.keys(subjects))('payment provider contract: %s', (name) => {
  const s = (): Subject => subjects[name]()

  it('declares capabilities and supports COP', () => {
    const p = s().provider
    expect(p.name).toBe(name)
    expect(p.capabilities.checkout && p.capabilities.query).toBe(true)
    expect(p.capabilities.currencies).toContain('COP')
  })

  it('checkout uses the server amount and reference and leaks no secret', async () => {
    const c = await s().provider.checkout.createCheckout({ reference: `REF-${name}-1`, amountCents: 123_400, currency: 'COP', expiresAt: new Date('2030-01-01T00:00:00Z'), redirectUrl: 'https://portal.test/r', description: 'd' })
    const text = JSON.stringify(c)
    expect(text).toContain(`REF-${name}-1`)
    expect(text).toContain('123400')
    expect(text).not.toMatch(/prv_|integrity_x|events_x|fake-events-secret/)
  })

  it('unknown transaction → null; known transaction → verified data', async () => {
    const subject = s()
    expect(await subject.provider.query.getTransaction('does-not-exist')).toBeNull()
    const id = await subject.seed(`REF-${name}-2`, 50_000)
    expect(await subject.provider.query.getTransaction(id)).toMatchObject({ providerTxId: id, reference: `REF-${name}-2`, status: 'APPROVED', amountCents: 50_000, currency: 'COP' })
  })
})
