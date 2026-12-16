import request from 'supertest'
import { bog, Harness, iso } from '../helpers/harness'

const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })

const store = async (owner = 'o1', local = 'A'): Promise<{ storeId: string, device: ReturnType<Harness['newDevice']> }> => {
  const device = h.newDevice()
  const { storeId } = await h.enroll(device, owner, { localStoreId: local, name: local })
  return { storeId, device }
}

/** Test-only aggregate checks (plain SQL is acceptable in tests for verification counts). */
const scalar = async (sql: string, bind: unknown[] = []): Promise<number> => {
  const [rows] = await h.sequelize.query(sql, { bind })
  return Number((rows as Array<{ n: string | number }>)[0].n)
}

describe('payment processing', () => {
  it('duplicated, late and out-of-order events: one application; late decline does not undo approval', async () => {
    h.clock.set(bog('2027-01-31T09:40:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 9_900_000)
    const res = await h.checkout(await h.ownerToken('o1'), storeId, monthly)
    const reference = res.body.checkout.params.reference as string
    const declined = h.gateway.pay(reference, 9_900_000, 'DECLINED', bog('2027-01-31T09:41:00'))
    h.clock.set(bog('2027-01-31T09:43:00'))
    const approved = h.gateway.pay(reference, 9_900_000, 'APPROVED', bog('2027-01-31T09:43:00'))
    await h.webhook(approved.providerTxId)
    await h.webhook(approved.providerTxId)
    await h.webhook(declined.providerTxId) // older decline arrives last
    const sub = await h.subscription(storeId)
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2027-02-28T09:43:00')))
    expect(sub.paidSeq).toBe(1)
    expect(await scalar('SELECT count(*) AS n FROM payment_applications')).toBe(1)
    const attempt = await request(h.app).get(`/api/v1/billing/owner/checkout-attempts/${res.body.attemptId as string}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`)
    expect(attempt.body.status).toBe('APPROVED')
    expect(await scalar('SELECT count(*) AS n FROM provider_events')).toBe(2)
  })

  it('50 concurrent deliveries of the same approval apply exactly once', async () => {
    const { storeId } = await store()
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(res.body.checkout.params.reference, 5_000_000, 'APPROVED', h.clock.now())
    const results = await Promise.allSettled(Array.from({ length: 50 }, async () => await h.services.payments.syncTransaction('fake', tx.providerTxId)))
    const outcomes = results.map(r => (r.status === 'fulfilled' ? r.value : 'ERROR'))
    expect(outcomes.filter(o => o === 'APPLIED')).toHaveLength(1)
    expect(await scalar('SELECT count(*) AS n FROM payment_applications')).toBe(1)
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('two different approved transactions for the same period: second is flagged for conciliation, coverage extended once', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const res = await h.checkout(await h.ownerToken('o1'), storeId, monthly)
    const ref = res.body.checkout.params.reference as string
    await h.payAndNotify(ref, 5_000_000)
    const second = h.gateway.pay(ref, 5_000_000, 'APPROVED', h.clock.now())
    await h.webhook(second.providerTxId)
    await h.webhook(second.providerTxId)
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
    expect(await scalar('SELECT count(*) AS n FROM payment_incidents WHERE kind = \'DUPLICATE_APPROVAL\'')).toBe(1)
    // Conciliable incident; no automatic refund (resolved explicitly by an operator).
    expect(await scalar('SELECT count(*) AS n FROM refunds')).toBe(0)
    expect(await scalar('SELECT count(*) AS n FROM payment_incidents WHERE status = \'OPEN\' AND amount_cents = 5000000')).toBe(1)
  })

  it('amount mismatch is never applied', async () => {
    const { storeId } = await store()
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    await h.payAndNotify(res.body.checkout.params.reference, 100)
    expect((await h.subscription(storeId)).paidSeq).toBe(0)
    expect(await scalar('SELECT count(*) AS n FROM payment_incidents WHERE kind = \'AMOUNT_MISMATCH\'')).toBe(1)
  })

  it('invalid webhook signature is rejected and stores nothing', async () => {
    const res = await request(h.app).post('/api/v1/billing/webhooks/fake').set('x-fake-signature', 'bad').set('Content-Type', 'application/json').send('{"event":"transaction.updated","data":{"id":"x","status":"APPROVED","reference":"r"}}')
    expect(res.status).toBe(401)
    expect(await scalar('SELECT count(*) AS n FROM provider_events')).toBe(0)
  })

  it('provider outage: event stays in the inbox and is retried until the provider answers', async () => {
    const { storeId } = await store()
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(res.body.checkout.params.reference, 5_000_000, 'APPROVED', h.clock.now())
    h.gateway.failQueries = true
    const ev = h.gateway.event(tx)
    await request(h.app).post('/api/v1/billing/webhooks/fake').set(ev.headers).set('Content-Type', 'application/json').send(ev.body.toString()).expect(200)
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(0)
    expect(await scalar('SELECT count(*) AS n FROM due_tasks WHERE kind = \'PROCESS_EVENT\' AND done_at IS NULL AND attempts > 0')).toBe(1)
    h.gateway.failQueries = false
    h.clock.advance(10 * 60_000)
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('lost webhook: the browser return id is verified with the provider; a foreign id is rejected', async () => {
    const { storeId } = await store()
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    const other = h.gateway.pay('SOMEONE-ELSE', 5_000_000, 'APPROVED', h.clock.now())
    const token = await h.ownerToken('o1')
    const bad = await request(h.app).get(`/api/v1/billing/owner/checkout-attempts/${res.body.attemptId as string}?providerTransactionId=${other.providerTxId}`).set('Authorization', `Bearer ${token}`)
    expect(bad.status).toBe(403)
    const tx = h.gateway.pay(res.body.checkout.params.reference, 5_000_000, 'APPROVED', h.clock.now())
    const ok = await request(h.app).get(`/api/v1/billing/owner/checkout-attempts/${res.body.attemptId as string}?providerTransactionId=${tx.providerTxId}`).set('Authorization', `Bearer ${token}`)
    expect(ok.body.status).toBe('APPROVED')
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('uncertain outcome (pending tx) blocks a new charge until reconciled', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const res = await h.checkout(await h.ownerToken('o1'), storeId, monthly)
    const pending = h.gateway.pay(res.body.checkout.params.reference, 5_000_000, 'PENDING', h.clock.now())
    await h.webhook(pending.providerTxId)
    h.clock.advance(2 * 3600_000) // checkout link expired, result still unknown
    expect((await h.checkout(await h.ownerToken('o1'), storeId, monthly)).status).toBe(409)
    h.gateway.setStatus(pending.providerTxId, 'APPROVED')
    h.clock.advance(3600_000)
    await h.drain() // reconciliation task queries the provider
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('checkout is idempotent per Idempotency-Key and reuses the single open obligation', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const token = await h.ownerToken('o1')
    const a = await h.checkout(token, storeId, monthly, 'same-key-123')
    const b = await h.checkout(token, storeId, monthly, 'same-key-123')
    expect(b.headers['idempotent-replayed']).toBe('true')
    expect(b.body.attemptId).toBe(a.body.attemptId)
    const c = await h.checkout(token, storeId, monthly, 'other-key-456')
    expect(c.body.obligationId).toBe(a.body.obligationId)
    const reused = await request(h.app).post(`/api/v1/billing/owner/stores/${storeId}/checkout`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'same-key-123').send({})
    expect(reused.status).toBe(422)
    expect(await scalar('SELECT count(*) AS n FROM obligations WHERE status = \'OPEN\'')).toBe(1)
  })

  it('reversal (VOIDED after APPROVED) suspends from the event time with its own reason; a new payment restores access', async () => {
    h.clock.set(bog('2027-05-01T10:00:00'))
    const { storeId, device } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const res = await h.checkout(await h.ownerToken('o1'), storeId, monthly)
    const txId = await h.payAndNotify(res.body.checkout.params.reference, 5_000_000)
    h.clock.set(bog('2027-05-10T10:00:00'))
    h.gateway.setStatus(txId, 'VOIDED')
    await h.webhook(txId)
    expect((await h.permit(device)).claims).toMatchObject({ allowed: false, reason: 'PAYMENT_REVERSED' })
    const again = await h.checkout(await h.ownerToken('o1'), storeId, monthly)
    await h.payAndNotify(again.body.checkout.params.reference, 5_000_000)
    expect((await h.permit(device)).claims.allowed).toBe(true)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-06-10T10:00:00')))
  })

  it('manual provider: operator confirmation applies through the same contract', async () => {
    const { storeId } = await store()
    const res = await request(h.app).post(`/api/v1/billing/owner/stores/${storeId}/checkout`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`).set('Idempotency-Key', 'manual-key-1').send({ priceId: await h.price(M(1), 5_000_000), provider: 'manual' })
    expect(res.body.checkout.kind).toBe('INSTRUCTIONS')
    const admin = 'Bearer test-admin-token-not-a-secret'
    const body = { reference: res.body.checkout.params.reference, amountCents: 5_000_000, currency: 'COP', status: 'APPROVED', externalRef: 'BANK-0001' }
    expect((await request(h.app).post('/api/v1/billing/admin/manual-payments').set('Authorization', admin).send(body)).body.outcome).toBe('APPLIED')
    expect((await request(h.app).post('/api/v1/billing/admin/manual-payments').set('Authorization', admin).send(body)).body.outcome).toBe('ALREADY_RECORDED')
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('price change voids the old open obligation; never two open obligations', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const annual = await h.price(M(12), 50_000_000)
    const token = await h.ownerToken('o1')
    const a = await h.checkout(token, storeId, monthly)
    h.clock.advance(2 * 3600_000) // link expired without any provider transaction
    const b = await h.checkout(token, storeId, annual)
    expect(b.body.obligationId).not.toBe(a.body.obligationId)
    expect(await scalar('SELECT count(*) AS n FROM obligations WHERE status = \'OPEN\'')).toBe(1)
    // A late approval of the voided monthly obligation is honoured (nothing else paid that period).
    await h.payAndNotify(a.body.checkout.params.reference, 5_000_000)
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
    expect(await scalar('SELECT count(*) AS n FROM obligations WHERE status = \'OPEN\'')).toBe(0)
  })

  it('payment receipts are separate from electronic invoices (not configured)', async () => {
    const { storeId } = await store()
    const res = await h.checkout(await h.ownerToken('o1'), storeId, await h.price(M(1), 5_000_000))
    await h.payAndNotify(res.body.checkout.params.reference, 5_000_000)
    await h.drain()
    const receipts = await request(h.app).get(`/api/v1/billing/owner/stores/${storeId}/receipts`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`)
    expect(receipts.body.receipts).toHaveLength(1)
    expect(receipts.body.notice).toMatch(/Not an electronic invoice/)
    expect(await scalar('SELECT count(*) AS n FROM electronic_invoices WHERE status = \'NOT_CONFIGURED\'')).toBe(1)
  })
})
