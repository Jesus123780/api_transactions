import request from 'supertest'
import { ProviderUnavailableError } from '../../src/modules/billing/application/ports/services'
import { ADMIN_TOKEN, bog, Harness } from '../helpers/harness'

const h = new Harness()
beforeEach(async () => { await h.reset(); h.gateway.referenceLookup = true; h.clock.set(bog('2027-03-01T09:00:00')) })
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
const rows = async (sql: string): Promise<Array<Record<string, any>>> => (await h.sequelize.query(sql))[0] as Array<Record<string, any>>
const status = async (attemptId: string): Promise<string | undefined> => (await h.services.repo.findAttempt(attemptId))?.status
const incidents = async (): Promise<string[]> => (await rows('SELECT kind FROM payment_incidents ORDER BY created_at')).map(r => r.kind)
/** Payment whose webhook never arrives. */
const silent = (reference: string, s: 'PENDING' | 'APPROVED' | 'DECLINED' | 'ERROR' | 'VOIDED', amount = 5_000_000): string => h.gateway.pay(reference, amount, s, h.clock.now()).providerTxId
const resolve = async (resolution: string): Promise<request.Response> => {
  const [{ id }] = await rows('SELECT id FROM payment_incidents')
  return await request(h.app).post(`/api/v1/billing/admin/incidents/${id as string}/resolve`).set('Authorization', `Bearer ${ADMIN_TOKEN}`).send({ resolution, note: 'conciliado por soporte' })
}
/** The lookup by reference fails while the lookup by id works (Wompi does not document the first one). */
const failReference = (): jest.SpyInstance => jest.spyOn(h.services.deps.providers.get('fake').query, 'findByReference' as never).mockRejectedValue(new ProviderUnavailableError('wompi status 403') as never)
const pendingTasks = async (): Promise<number> => (await rows('SELECT count(*)::int AS n FROM due_tasks WHERE kind = \'RECONCILE_ATTEMPT\' AND done_at IS NULL'))[0].n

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

describe('refused and retried in the same link', () => {
  it.each(['DECLINED', 'ERROR', 'VOIDED'] as const)('%s, then a pending retry: waits for it, sells nothing else and credits it', async (first) => {
    const c = await start()
    await h.webhook(silent(c.reference, first))
    expect(await status(c.attemptId)).toBe(first)
    const retry = silent(c.reference, 'PENDING')
    await h.webhook(retry)
    expect((await poll(c)).body.status).toBe('PENDING')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    expect(await rows('SELECT count(*)::int AS n FROM payment_attempts')).toEqual([{ n: 1 }])
    h.gateway.setStatus(retry, 'APPROVED')
    h.clock.advance(3 * MIN)
    await h.drain()
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it('a pending payment on an expired link is reconciled again by the worker', async () => {
    const c = await start()
    h.clock.advance(62 * MIN)
    await h.drain()
    expect(await status(c.attemptId)).toBe('EXPIRED')
    const late = silent(c.reference, 'PENDING')
    await h.webhook(late)
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    expect(await rows('SELECT count(*)::int AS n FROM due_tasks WHERE kind = \'RECONCILE_ATTEMPT\' AND done_at IS NULL')).toEqual([{ n: 1 }])
    h.gateway.setStatus(late, 'APPROVED')
    h.clock.advance(3 * MIN)
    await h.drain()
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it.each([[['DECLINED', 'PENDING']], [['PENDING', 'DECLINED']]] as const)('both webhooks lost (%s): the order of the lookup does not matter', async (order) => {
    const c = await start()
    const planned = (await h.services.repo.findAttempt(c.attemptId))?.nextReconcileAt
    for (const s of order) silent(c.reference, s)
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    // Never closed and reopened on the way: its reconciliation keeps the original time.
    expect(await h.services.repo.findAttempt(c.attemptId)).toMatchObject({ status: 'PENDING', nextReconcileAt: planned })
  })

  it.each(['webhook', 'worker'])('reopened by the %s: a single chain of reconciliations', async (who) => {
    const c = await start()
    const first = silent(c.reference, 'PENDING')
    await h.webhook(first)
    h.gateway.setStatus(first, 'DECLINED')
    if (who === 'webhook') await h.webhook(first)
    const second = silent(c.reference, 'PENDING')
    if (who === 'webhook') await h.webhook(second)
    else {
      h.clock.advance(10 * MIN)
      // The next runs would share the instant with a frozen clock.
      const spy = jest.spyOn(h.services.payments, 'reconcileAttempt')
      await h.drain()
      expect(await spy.mock.results[0].value).toBeNull()
      spy.mockRestore()
    }
    expect(await status(c.attemptId)).toBe('PENDING')
    expect(await rows('SELECT count(*)::int AS n FROM due_tasks WHERE kind = \'RECONCILE_ATTEMPT\' AND done_at IS NULL')).toEqual([{ n: 1 }])
  })

  it.each(['poll', 'browser return'])('refused, then approved in the same page without webhook: the %s confirms it', async (how) => {
    const c = await start()
    await h.webhook(silent(c.reference, 'DECLINED'))
    const retry = silent(c.reference, 'APPROVED')
    h.gateway.referenceLookup = how === 'poll' // the returned id is enough by itself
    const res = how === 'poll'
      ? await poll(c)
      : await request(h.app).get(`/api/v1/billing/owner/checkout-attempts/${c.attemptId}?providerTransactionId=${retry}`).set('Authorization', `Bearer ${await h.ownerToken('o1')}`)
    expect(res.body.status).toBe('APPROVED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it.each([['ERROR', 61.9, 1], ['DECLINED', 62, 0], ['VOIDED', 10, 0], ['APPROVED', 10, 0]] as const)('%s, polled after %s min: %s lookups', async (result, minutes, lookups) => {
    const c = await start()
    await h.webhook(silent(c.reference, result))
    h.clock.advance(minutes * MIN)
    const spy = jest.spyOn(h.services.payments, 'reconcileAttempt')
    for (let i = 0; i < 3; i++) expect((await poll(c)).body.status).toBe(result)
    expect(spy).toHaveBeenCalledTimes(lookups)
    spy.mockRestore()
  })

  it('the late refusal of the first payment does not close the attempt while the second is pending', async () => {
    const c = await start()
    const first = silent(c.reference, 'PENDING')
    const second = silent(c.reference, 'PENDING')
    await h.webhook(second)
    await h.webhook(first)
    h.gateway.setStatus(first, 'DECLINED')
    await h.webhook(first)
    expect(await h.services.repo.findAttempt(c.attemptId)).toMatchObject({ status: 'PENDING', lastProviderTxId: second })
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
  })

  it('a stale PENDING of the refused transaction never reopens the attempt', async () => {
    const c = await start()
    const id = silent(c.reference, 'DECLINED')
    await h.webhook(id)
    h.gateway.setStatus(id, 'PENDING')
    expect(await h.services.payments.syncTransaction('fake', id)).toBe('IGNORED_STALE')
    expect(await status(c.attemptId)).toBe('DECLINED')
    expect((await pay(c)).status).toBe(201)
  })

  it.each(['new checkout', 'worker'])('pending, then refused and approved in a retry with both webhooks lost: %s credits it', async (who) => {
    const c = await start()
    const first = silent(c.reference, 'PENDING')
    await h.webhook(first)
    h.gateway.setStatus(first, 'DECLINED')
    silent(c.reference, 'APPROVED')
    if (who === 'worker') { h.clock.advance(11 * MIN); await h.drain() } else expect((await pay(c)).body.error.code).toBe('PAYMENT_ALREADY_APPROVED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
    expect(await status(c.attemptId)).toBe('APPROVED')
  })

  it('refused, then paid at the last minute with the webhook lost and no other checkout: the worker credits it', async () => {
    const c = await start()
    await h.webhook(silent(c.reference, 'DECLINED'))
    h.clock.advance(59 * MIN)
    await h.drain()
    silent(c.reference, 'APPROVED')
    h.clock.advance(3 * MIN)
    await h.drain()
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it.each([['APPROVED', 'DUPLICATE_APPROVAL'], ['PENDING', 'UNRESOLVED_ATTEMPT']] as const)('a second payment pending in a paid link ends %s with its webhook lost: incident, one credit', async (result, kind) => {
    const c = await start()
    const second = silent(c.reference, 'PENDING')
    await h.webhook(second)
    await h.payAndNotify(c.reference, 5_000_000)
    h.clock.advance(62 * MIN)
    await h.drain()
    h.gateway.setStatus(second, result)
    for (let i = 0; i < 26; i++) { h.clock.advance(60 * MIN); await h.drain() }
    expect(await incidents()).toEqual([kind])
    expect(await status(c.attemptId)).toBe('APPROVED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
    expect(await rows('SELECT count(*)::int AS n FROM due_tasks WHERE kind = \'RECONCILE_ATTEMPT\' AND done_at IS NULL')).toEqual([{ n: 0 }])
  })

  it.each([['APPROVED', 'DUPLICATE_APPROVAL'], ['PENDING', 'UNRESOLVED_ATTEMPT']] as const)('the paid transaction is voided with another one pending that ends %s: still followed', async (result, kind) => {
    const c = await start()
    const second = silent(c.reference, 'PENDING')
    await h.webhook(second)
    const applied = await h.payAndNotify(c.reference, 5_000_000)
    h.clock.advance(62 * MIN)
    await h.drain()
    h.gateway.setStatus(applied, 'VOIDED')
    h.clock.advance(60 * MIN)
    await h.drain() // the void is discovered by the follow-up itself
    expect([await status(c.attemptId), await pendingTasks()]).toEqual(['VOIDED', 1])
    h.gateway.setStatus(second, result)
    for (let i = 0; i < 26; i++) { h.clock.advance(60 * MIN); await h.drain() }
    expect(await incidents()).toEqual(['PAYMENT_REVERSED', kind])
    expect(await pendingTasks()).toBe(0)
  })

  it('voiding the payment that gave the coverage marks the attempt; voiding a duplicate does not', async () => {
    const c = await start()
    const applied = await h.payAndNotify(c.reference, 5_000_000)
    const duplicate = await h.payAndNotify(c.reference, 5_000_000)
    h.gateway.setStatus(duplicate, 'VOIDED')
    await h.webhook(duplicate)
    expect(await status(c.attemptId)).toBe('APPROVED')
    await h.payAndNotify(c.reference, 5_000_000) // another duplicate, still approved when the applied one is voided
    h.gateway.setStatus(applied, 'VOIDED')
    await h.webhook(applied)
    expect(await status(c.attemptId)).toBe('VOIDED')
  })
})

describe('link replaced by a price change', () => {
  const change = async (): Promise<{ old: Awaited<ReturnType<typeof start>>, next: { storeId: string, monthly: string, attemptId: string, reference: string } }> => {
    const old = await start()
    const annual = await h.price({ unit: 'MONTH', count: 12 }, 50_000_000)
    const res = await pay({ storeId: old.storeId, monthly: annual })
    expect([res.status, await status(old.attemptId)]).toEqual([201, 'EXPIRED'])
    return { old, next: { storeId: old.storeId, monthly: annual, attemptId: res.body.attemptId, reference: res.body.checkout.params.reference } }
  }

  it('paid with the webhook lost while the new link is live: incident without another checkout, one credit', async () => {
    const { old, next } = await change()
    silent(old.reference, 'APPROVED')
    h.clock.advance(11 * MIN)
    await h.drain()
    expect(await incidents()).toEqual(['UNAPPLIED_PAYMENT'])
    expect((await h.subscription(old.storeId)).paidSeq).toBe(0)
    await h.payAndNotify(next.reference, 50_000_000)
    expect((await h.subscription(old.storeId)).paidSeq).toBe(1)
    expect(await incidents()).toEqual(['UNAPPLIED_PAYMENT'])
  })

  it.each([null, 'REFUND', 'NO_ACTION'])('its incident (resolved: %s) is not credited when the new link is refused later', async (resolution) => {
    const { old, next } = await change()
    const paid = silent(old.reference, 'APPROVED')
    h.clock.advance(11 * MIN)
    await h.drain()
    if (resolution !== null) expect((await resolve(resolution)).status).toBe(200)
    await h.webhook(silent(next.reference, 'DECLINED', 50_000_000))
    h.clock.advance(52 * MIN)
    await h.drain() // the paid link is asked once more when it ends
    expect(await h.services.payments.syncTransaction('fake', paid)).toBe('UNAPPLIED')
    expect((await h.subscription(old.storeId)).paidSeq).toBe(0)
    expect(await rows('SELECT status FROM payment_incidents')).toEqual([{ status: resolution === null ? 'OPEN' : 'RESOLVED' }])
    if (resolution !== null) return
    expect((await resolve('CREDIT_NEXT_PERIOD')).status).toBe(200) // the explicit decision still works
    expect((await h.subscription(old.storeId)).paidSeq).toBe(1)
  })

  it('money that pays a period cannot be refunded through an incident', async () => {
    const { old } = await change()
    silent(old.reference, 'APPROVED')
    h.clock.advance(11 * MIN)
    await h.drain()
    const [{ tx, obligation, sub }] = await rows('SELECT i.provider_transaction_id AS tx, i.obligation_id AS obligation, s.id AS sub FROM payment_incidents i JOIN subscriptions s ON s.store_id = i.store_id')
    await h.sequelize.query('INSERT INTO payment_applications (obligation_id, provider_transaction_id, subscription_id, period_start_at, period_end_at, applied_at) VALUES ($1, $2, $3, now(), now() + interval \'1 month\', now())', { bind: [obligation, tx, sub] })
    expect((await resolve('REFUND')).status).toBe(422)
    expect(await rows('SELECT count(*)::int AS n FROM refunds')).toEqual([{ n: 0 }])
  })

  it('paid in the last minute when nothing else can pay the period: credited; the follow-up ends with the link', async () => {
    const { old, next } = await change()
    await h.webhook(silent(next.reference, 'DECLINED', 50_000_000))
    h.clock.advance(59 * MIN)
    await h.drain()
    silent(old.reference, 'APPROVED')
    h.clock.advance(3 * MIN)
    await h.drain()
    expect((await h.subscription(old.storeId)).paidSeq).toBe(1)
    expect(await incidents()).toEqual([])
    expect(await rows('SELECT count(*)::int AS n FROM due_tasks WHERE kind = \'RECONCILE_ATTEMPT\' AND done_at IS NULL')).toEqual([{ n: 0 }])
  })

  it('never paid: the follow-up stops after the link ends', async () => {
    const { old } = await change()
    h.clock.advance(62 * MIN)
    await h.drain()
    const spy = jest.spyOn(h.services.payments, 'reconcileAttempt')
    h.clock.advance(5 * 60 * MIN)
    await h.drain()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    expect(await status(old.attemptId)).toBe('EXPIRED')
  })

  it.each([['APPROVED', 'PAYMENT_ALREADY_APPROVED', 1], ['PENDING', 'PAYMENT_IN_PROGRESS', 0]] as const)('a new checkout also asks for the replaced link (%s)', async (result, code, paidSeq) => {
    const { old, next } = await change()
    await h.webhook(silent(next.reference, 'DECLINED', 50_000_000))
    silent(old.reference, result)
    expect((await pay(next)).body.error.code).toBe(code)
    expect((await h.subscription(old.storeId)).paidSeq).toBe(paidSeq)
    expect(await rows('SELECT count(*)::int AS n FROM payment_attempts')).toEqual([{ n: 2 }])
  })
})

describe('new checkout while something changes underneath', () => {
  /** Runs `then` between the questions to the provider and the transaction. */
  const afterAsking = (then: () => Promise<void> | void): jest.SpyInstance => {
    const original = h.services.payments.settleEarlierAttempts.bind(h.services.payments)
    return jest.spyOn(h.services.payments, 'settleEarlierAttempts').mockImplementationOnce(async (...a) => { const r = await original(...a); await then(); return r })
  }

  it('the earlier payment is credited in between: the following period is not sold', async () => {
    const c = await start()
    const spy = afterAsking(async () => { await h.payAndNotify(c.reference, 5_000_000) })
    expect((await pay(c)).body.error.code).toBe('PAYMENT_ALREADY_APPROVED')
    spy.mockRestore()
    expect(await rows('SELECT seq, status FROM obligations')).toEqual([{ seq: 1, status: 'PAID' }])
    expect((await pay(c)).status).toBe(201) // a deliberate renewal still works
  })

  it.each([['ends', 59.9], ['finishes its grace', 61.9]])('the link %s in between: "no payment" was asked too early, so it waits', async (_name, minutes) => {
    const c = await start()
    h.clock.advance(minutes * MIN)
    const spy = afterAsking(() => { h.clock.advance(0.2 * MIN) })
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    spy.mockRestore()
  })

  it('asks for the latest links, not the oldest ones', async () => {
    const c = await start()
    let last = c.reference
    for (let i = 0; i < 4; i++) {
      h.clock.advance(63 * MIN)
      last = (await pay(c)).body.checkout.params.reference
    }
    silent(last, 'APPROVED')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_ALREADY_APPROVED')
  })
})

describe('provider that cannot be asked by reference', () => {
  it('does not expire with the link nor block a new one; the worker closes it after 24 h without failures', async () => {
    h.gateway.referenceLookup = false
    const c = await start()
    h.clock.advance(61 * MIN)
    const again = await pay(c)
    expect(again.status).toBe(201)
    h.clock.advance(63 * MIN)
    expect((await poll({ attemptId: again.body.attemptId })).body.status).toBe('CREATED')
    for (let i = 0; i < 26; i++) { await h.drain(); h.clock.advance(60 * MIN) }
    expect(await status(again.body.attemptId)).toBe('EXPIRED')
    expect(await rows('SELECT count(*)::int AS n FROM due_tasks WHERE attempts > 0 OR done_at IS NULL')).toEqual([{ n: 0 }])
  })

  it('a provider removed from the configuration does not break the checkout nor the worker', async () => {
    const c = await start()
    await h.sequelize.query('UPDATE payment_attempts SET provider = \'retired\', status = \'PENDING\', last_provider_tx_id = \'x\'')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    await h.sequelize.query('UPDATE payment_attempts SET status = \'CREATED\', last_provider_tx_id = NULL')
    expect((await pay(c)).status).toBe(201)
    h.clock.advance(11 * MIN)
    expect((await h.services.scheduler.runOnce()).failed).toBe(0)
  })

  it('known payment approved while the lookup by reference fails: already approved, the next period is not sold', async () => {
    const c = await start()
    const id = silent(c.reference, 'PENDING')
    await h.webhook(id)
    const spy = failReference()
    expect((await pay(c)).status).toBe(503) // still without result: nothing is concluded
    h.gateway.setStatus(id, 'APPROVED')
    expect((await pay(c)).body.error.code).toBe('PAYMENT_ALREADY_APPROVED')
    spy.mockRestore()
    expect(await rows('SELECT seq, status FROM obligations')).toEqual([{ seq: 1, status: 'PAID' }])
  })

  it('paid at the end of the link with the lookup by reference failing: asked again, a second charge is not lost', async () => {
    const c = await start()
    await h.payAndNotify(c.reference, 5_000_000)
    silent(c.reference, 'APPROVED')
    const spy = failReference()
    h.clock.advance(62 * MIN)
    await h.drain()
    spy.mockRestore()
    h.clock.advance(60 * MIN)
    await h.drain()
    expect(await incidents()).toEqual(['DUPLICATE_APPROVAL'])
    expect(await pendingTasks()).toBe(0)
  })

  it('failing for the whole window: the worker closes it with an incident instead of abandoning the task', async () => {
    const c = await start()
    await h.webhook(silent(c.reference, 'PENDING'))
    h.gateway.failQueries = true
    for (let i = 0; i < 26; i++) { h.clock.advance(60 * MIN); await h.drain() }
    expect(await status(c.attemptId)).toBe('UNKNOWN')
    expect([await incidents(), await pendingTasks()]).toEqual([['UNRESOLVED_ATTEMPT'], 0])
    h.gateway.failQueries = false
    expect((await pay(c)).status).toBe(201)
  })

  it('an open attempt whose task was abandoned is closed by the next checkout, also when it is not among the latest', async () => {
    const c = await start()
    const id = silent(c.reference, 'PENDING')
    const attempt = await h.services.repo.findAttempt(c.attemptId)
    if (attempt === null) throw new Error('attempt missing')
    for (let i = 0; i < 4; i++) {
      h.clock.advance(MIN)
      await h.services.deps.uow.run(async tx => { await h.services.repo.createAttempt({ ...attempt, id: undefined, reference: `later-${i}`, status: 'EXPIRED', createdAt: undefined } as unknown as typeof attempt, tx) })
    }
    await h.webhook(id)
    await h.sequelize.query('UPDATE due_tasks SET failed_at = now() WHERE kind = \'RECONCILE_ATTEMPT\'')
    h.clock.advance(23 * 60 * MIN)
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
    h.clock.advance(60 * MIN)
    expect((await pay(c)).status).toBe(201)
    expect([await status(c.attemptId), await incidents()]).toEqual(['UNKNOWN', ['UNRESOLVED_ATTEMPT']])
    // That incident is no decision about money: a late approval is still credited.
    h.gateway.setStatus(id, 'APPROVED')
    await h.webhook(id)
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
  })

  it('a known transaction the provider does not find keeps the stored state', async () => {
    const c = await start()
    const id = silent(c.reference, 'PENDING')
    await h.webhook(id)
    h.gateway.transactions.delete(id)
    const res = await poll(c)
    expect([res.status, res.body.status]).toEqual([200, 'PENDING'])
    expect((await pay(c)).body.error.code).toBe('PAYMENT_IN_PROGRESS')
  })
})

describe('repeated answers of the provider', () => {
  it('polling the same status writes nothing', async () => {
    const c = await start()
    await h.webhook(silent(c.reference, 'PENDING'))
    const snapshot = async (): Promise<unknown> => await rows('SELECT (SELECT count(*)::int FROM audit_log WHERE action LIKE \'payment.%\') AS audits, updated_at FROM payment_attempts')
    const before = await snapshot()
    for (let i = 0; i < 3; i++) { h.clock.advance(MIN); await poll(c) }
    expect(await snapshot()).toEqual(before)
  })

  it('an approval stored but not applied is applied by the retry', async () => {
    const c = await start()
    const id = silent(c.reference, 'APPROVED')
    await h.services.deps.uow.run(async tx => { await h.services.repo.insertProviderTx({ provider: 'fake', providerTxId: id, reference: c.reference, status: 'APPROVED', amountCents: 5_000_000, currency: 'COP', paymentMethodType: null, finalizedAt: null }, tx) })
    expect(await h.services.payments.syncTransaction('fake', id)).toBe('APPLIED')
    expect((await h.subscription(c.storeId)).paidSeq).toBe(1)
    expect(await status(c.attemptId)).toBe('APPROVED')
  })
})

it('the obligations of a period are read with an index that covers every status', async () => {
  expect(await rows('SELECT indexdef FROM pg_indexes WHERE indexname = \'obligations_subscription_seq_idx\'')).toEqual([{ indexdef: expect.stringMatching(/\(subscription_id, seq\)$/) }])
})
