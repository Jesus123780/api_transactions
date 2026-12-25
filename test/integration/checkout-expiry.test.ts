import request from 'supertest'
import { bog, Harness } from '../helpers/harness'

const h = new Harness()
beforeEach(async () => { await h.reset(); h.clock.set(bog('2027-03-01T09:00:00')) })
afterAll(async () => { await h.close() })

const MONTH = { unit: 'MONTH' as const, count: 1 }
const start = async (): Promise<{ storeId: string, monthly: string, attemptId: string, reference: string }> => {
  const { storeId } = await h.enroll(h.newDevice(), 'o1', { localStoreId: 'l1', name: 'S' })
  const monthly = await h.price(MONTH, 5_000_000)
  const token = await h.ownerToken('o1')
  const res = await h.checkout(token, storeId, monthly)
  return { storeId, monthly, attemptId: res.body.attemptId, reference: res.body.checkout.params.reference }
}
const poll = async (c: { attemptId: string }): Promise<request.Response> =>
  await request(h.app).get(`/api/v1/billing/owner/checkout-attempts/${c.attemptId}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`)
const pay = async (c: { storeId: string, monthly: string }): Promise<request.Response> => await h.checkout(await h.ownerToken('o1'), c.storeId, c.monthly)
const MIN = 60_000

describe('buyer waiting for a payment result', () => {
  it('a paid link is confirmed by the next poll without webhook nor worker', async () => {
    const c = await start()
    h.gateway.pay(c.reference, 5_000_000, 'APPROVED', h.clock.now())
    expect((await poll(c)).body.status).toBe('APPROVED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it('stays open while the link is valid and expires right after, freeing the choice of plan', async () => {
    const c = await start()
    const open = await poll(c)
    expect(open.body).toMatchObject({ status: 'CREATED', expiresAt: bog('2027-03-01T10:00:00').toISOString() })
    h.clock.advance(61 * MIN) // inside the grace
    expect((await poll(c)).body.status).toBe('CREATED')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    h.clock.advance(MIN)
    expect((await poll(c)).body.status).toBe('EXPIRED')
    const again = await pay(c)
    expect(again.status).toBe(201)
    expect(again.body.attemptId).not.toBe(c.attemptId)
  })

  it('the worker alone also expires it when the link ends', async () => {
    const c = await start()
    for (const minutes of [11, 25, 26]) { h.clock.advance(minutes * MIN); await h.drain() }
    const [rows] = await h.sequelize.query('SELECT status FROM payment_attempts')
    expect(rows).toEqual([{ status: 'EXPIRED' }])
    expect((await poll(c)).body.status).toBe('EXPIRED')
  })

  it('never expires with a bank payment pending, nor while the provider cannot be asked', async () => {
    const c = await start()
    h.gateway.failQueries = true
    h.clock.advance(2 * 60 * MIN)
    const outage = await poll(c)
    expect([outage.status, outage.body.status]).toEqual([200, 'CREATED'])
    h.gateway.failQueries = false
    h.gateway.pay(c.reference, 5_000_000, 'PENDING', h.clock.now())
    h.clock.advance(MIN)
    expect((await poll(c)).body.status).toBe('PENDING')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
  })

  it('a late approval of an expired link is still credited once', async () => {
    const c = await start()
    h.clock.advance(63 * MIN)
    expect((await poll(c)).body.status).toBe('EXPIRED')
    await h.webhook(h.gateway.pay(c.reference, 5_000_000, 'APPROVED', h.clock.now()).providerTxId)
    expect((await poll(c)).body.status).toBe('APPROVED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it('polling asks the provider at most once per interval', async () => {
    const c = await start()
    const spy = jest.spyOn(h.services.payments, 'reconcileAttempt')
    await Promise.all(Array.from({ length: 6 }, async () => await poll(c)))
    expect(spy).toHaveBeenCalledTimes(1)
    h.clock.advance(9_000)
    await poll(c)
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
  })
})

describe('new link after an earlier one', () => {
  it.each([
    ['paid with the webhook lost', async () => {}],
    ['declined first, then paid in the same page', async (reference: string) => { await h.webhook(h.gateway.pay(reference, 5_000_000, 'DECLINED', h.clock.now()).providerTxId) }]
  ])('%s: credits it and does not sell the next period', async (_name, before) => {
    const c = await start()
    await before(c.reference)
    h.gateway.pay(c.reference, 5_000_000, 'APPROVED', h.clock.now())
    const again = await pay(c)
    expect([again.status, again.body.error.code]).toEqual([409, 'PAYMENT_ALREADY_APPROVED'])
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
    const [rows] = await h.sequelize.query('SELECT status FROM obligations')
    expect(rows).toEqual([{ status: 'PAID' }])
  })

  it('provider down: no second link is created', async () => {
    const c = await start()
    h.gateway.failQueries = true
    expect((await pay(c)).status).toBe(503)
    const [rows] = await h.sequelize.query('SELECT count(*)::int AS n FROM payment_attempts')
    expect(rows).toEqual([{ n: 1 }])
  })
})
