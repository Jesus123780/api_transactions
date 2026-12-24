import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import request from 'supertest'
import { type BillingRepository } from '../../src/modules/billing/application/ports/repositories'
import { DomainError } from '../../src/modules/billing/domain/errors'
import { bog, Harness, iso } from '../helpers/harness'

/**
 * Financial audit (stage 2). Every test ends with the ledger invariants:
 * - each APPROVED provider transaction is either applied exactly once or has an open/resolved incident
 *   (money is never silently lost);
 * - applications = receipts = paid sequence per subscription (coverage is never applied twice);
 * - nothing financial is deleted (the audit trail only grows).
 */
const h = new Harness()
afterAll(async () => { await h.close() })
beforeEach(async () => { await h.reset(); h.gateway.referenceLookup = true; h.gateway.failQueries = false })
afterEach(async () => { await assertLedger() })

const M = (count: number): { unit: 'MONTH', count: number } => ({ unit: 'MONTH', count })
const ADMIN = 'Bearer test-admin-token-not-a-secret'

/** Test-only verification queries (aggregates over the ledger). */
const rows = async <T>(sql: string, bind: unknown[] = []): Promise<T[]> => (await h.sequelize.query(sql, { bind }))[0] as T[]
const n = async (sql: string, bind: unknown[] = []): Promise<number> => Number((await rows<{ n: string }>(sql, bind))[0].n)

const assertLedger = async (): Promise<void> => {
  const lost = await rows<{ id: string }>(`SELECT t.id FROM provider_transactions t
    WHERE t.status IN ('APPROVED','VOIDED')
      AND NOT EXISTS (SELECT 1 FROM payment_applications a WHERE a.provider_transaction_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM payment_incidents i WHERE i.provider_transaction_id = t.id)`)
  expect(lost).toEqual([])
  const subs = await rows<{ id: string, paid_seq: number, apps: string, receipts: string }>(`SELECT s.id, s.paid_seq,
      (SELECT count(a.id) FROM payment_applications a WHERE a.subscription_id = s.id) AS apps,
      (SELECT count(r.id) FROM payment_receipts r JOIN payment_applications a ON a.id = r.application_id WHERE a.subscription_id = s.id) AS receipts
    FROM subscriptions s`)
  for (const s of subs) {
    expect(Number(s.apps)).toBe(s.paid_seq)
    expect(Number(s.receipts)).toBe(s.paid_seq)
  }
  expect(await n('SELECT count(*) AS n FROM obligations WHERE status = \'OPEN\' GROUP BY subscription_id HAVING count(*) > 1 UNION ALL SELECT 0')).toBe(0)
}

const store = async (owner = 'o1', local = 'A'): Promise<{ storeId: string, device: ReturnType<Harness['newDevice']> }> => {
  const device = h.newDevice()
  const { storeId } = await h.enroll(device, owner, { localStoreId: local, name: local })
  return { storeId, device }
}
const checkout = async (owner: string, storeId: string, priceId?: string): Promise<{ reference: string, attemptId: string, obligationId: string, amount: number }> => {
  const res = await h.checkout(await h.ownerToken(owner), storeId, priceId)
  expect(res.status).toBe(201)
  return { reference: res.body.checkout.params.reference, attemptId: res.body.attemptId, obligationId: res.body.obligationId, amount: res.body.amountCents }
}
const incidents = async (status?: 'OPEN' | 'RESOLVED'): Promise<Array<Record<string, any>>> =>
  (await request(h.app).get(`/api/v1/billing/admin/incidents${status !== undefined ? `?status=${status}` : ''}`).set('Authorization', ADMIN).expect(200)).body.incidents
const resolve = async (id: string, resolution: string, note = 'conciliado por soporte'): Promise<request.Response> =>
  await request(h.app).post(`/api/v1/billing/admin/incidents/${id}/resolve`).set('Authorization', ADMIN).send({ resolution, note })

/** Replaces one repository method for the next calls (fault injection), restoring it afterwards. */
const injectFault = (method: keyof BillingRepository, times: number, error: () => Error): () => void => {
  const repo = h.services.deps.repo
  const original = repo[method] as (...a: unknown[]) => unknown
  let left = times
  const patched = async (...args: unknown[]): Promise<unknown> => {
    if (left > 0) { left--; throw error() }
    return await (original.apply(repo, args) as Promise<unknown>)
  }
  ;(repo as unknown as Record<string, unknown>)[method] = patched
  return () => { (repo as unknown as Record<string, unknown>)[method] = original }
}

describe('1. two different approved transactions for one obligation', () => {
  it('records both, applies coverage once and opens one conciliable incident (no automatic refund)', async () => {
    h.clock.set(bog('2027-01-10T09:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const c = await checkout('o1', storeId, monthly)
    const first = await h.payAndNotify(c.reference, c.amount)
    const second = h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now())
    await h.webhook(second.providerTxId)
    await h.webhook(second.providerTxId)
    expect(first).not.toBe(second.providerTxId)
    expect(await n('SELECT count(*) AS n FROM provider_transactions WHERE status = \'APPROVED\'')).toBe(2)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-02-10T09:00:00')))
    const open = await incidents('OPEN')
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ kind: 'DUPLICATE_APPROVAL', amountCents: 5_000_000, currency: 'COP', storeId })
    expect(await n('SELECT count(*) AS n FROM refunds')).toBe(0)
  })

  it('CREDIT_NEXT_PERIOD applies the excess exactly once as the next period', async () => {
    h.clock.set(bog('2027-01-10T09:00:00'))
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    await h.payAndNotify(c.reference, c.amount)
    await h.webhook(h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now()).providerTxId)
    const [inc] = await incidents('OPEN')
    const [a, b] = await Promise.all([resolve(inc.id, 'CREDIT_NEXT_PERIOD'), resolve(inc.id, 'CREDIT_NEXT_PERIOD')])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409])
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-03-10T09:00:00')))
    expect((await incidents('RESOLVED'))[0]).toMatchObject({ resolution: 'CREDIT_NEXT_PERIOD', resolvedBy: expect.any(String) })
    expect((await resolve(inc.id, 'REFUND')).status).toBe(409)
  })

  it('REFUND creates a single refund request and leaves coverage untouched; amount mismatch cannot be credited', async () => {
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    await h.payAndNotify(c.reference, c.amount)
    const coverage = iso((await h.subscription(storeId)).coverageEndsAt)
    await h.webhook(h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now()).providerTxId)
    const [dup] = await incidents('OPEN')
    expect((await resolve(dup.id, 'REFUND')).status).toBe(200)
    expect(await n('SELECT count(*) AS n FROM refunds WHERE status = \'REQUESTED\'')).toBe(1)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(coverage)

    await h.webhook(h.gateway.pay(c.reference, 100, 'APPROVED', h.clock.now()).providerTxId)
    const mismatch = (await incidents('OPEN')).find(i => i.kind === 'AMOUNT_MISMATCH')
    expect((await resolve(mismatch?.id, 'CREDIT_NEXT_PERIOD')).status).toBe(422)
    expect((await resolve(mismatch?.id, 'NO_ACTION', 'cliente pagó de menos; se contactó')).status).toBe(200)
  })
})

describe('2. two devices starting checkout at the same time', () => {
  it('same price: one obligation and one attempt shared by all concurrent requests', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const token = await h.ownerToken('o1')
    const res = await Promise.all(Array.from({ length: 12 }, async () => await h.checkout(token, storeId, monthly)))
    expect(res.map(r => r.status)).toEqual(Array(12).fill(201))
    expect(new Set(res.map(r => r.body.attemptId)).size).toBe(1)
    expect(await n('SELECT count(*) AS n FROM obligations')).toBe(1)
  })

  it('different prices concurrently: never two open obligations, no server errors', async () => {
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const annual = await h.price(M(12), 50_000_000)
    const token = await h.ownerToken('o1')
    const res = await Promise.all(Array.from({ length: 10 }, async (_, i) => await h.checkout(token, storeId, i % 2 === 0 ? monthly : annual)))
    expect(res.every(r => r.status === 201)).toBe(true)
    expect(await n('SELECT count(*) AS n FROM obligations WHERE status = \'OPEN\'')).toBe(1)
  })
})

describe('3. approved payment whose webhook never arrives', () => {
  it('reconciliation finds it by reference when the provider supports the lookup', async () => {
    h.clock.set(bog('2027-02-01T10:00:00'))
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    h.gateway.pay(c.reference, c.amount, 'APPROVED', bog('2027-02-01T10:05:00')) // no webhook, no browser return
    h.clock.set(bog('2027-02-01T10:11:00'))
    await h.drain()
    const sub = await h.subscription(storeId)
    expect(sub.paidSeq).toBe(1)
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2027-03-01T10:05:00'))) // starts at the verified approval
  })

  it('without lookup: the attempt expires, nothing is invented, and support recovers it from the receipt id', async () => {
    h.gateway.referenceLookup = false
    h.clock.set(bog('2027-02-01T10:00:00'))
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(c.reference, c.amount, 'APPROVED', bog('2027-02-01T10:05:00'))
    for (const hours of [1, 6, 12, 25]) { h.clock.set(new Date(bog('2027-02-01T10:00:00').getTime() + hours * 3600_000)); await h.drain() }
    expect((await h.subscription(storeId)).paidSeq).toBe(0)
    expect(await n('SELECT count(*) AS n FROM payment_attempts WHERE status = \'EXPIRED\'')).toBe(1)
    const sync = await request(h.app).post('/api/v1/billing/admin/payments/sync').set('Authorization', ADMIN).send({ provider: 'fake', providerTransactionId: tx.providerTxId })
    expect(sync.body.outcome).toBe('APPLIED')
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-03-01T10:05:00')))
    expect(await n('SELECT count(*) AS n FROM audit_log WHERE action = \'payment.manual_sync\'')).toBe(1)
  })

  it('a pending transaction that never resolves becomes UNKNOWN with an incident and stops blocking new payments', async () => {
    h.clock.set(bog('2027-02-01T10:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const c = await checkout('o1', storeId, monthly)
    await h.webhook(h.gateway.pay(c.reference, c.amount, 'PENDING', h.clock.now()).providerTxId)
    expect((await h.checkout(await h.ownerToken('o1'), storeId, monthly)).status).toBe(409)
    for (const hours of [1, 12, 24, 25]) { h.clock.set(new Date(bog('2027-02-01T10:00:00').getTime() + hours * 3600_000)); await h.drain() }
    expect(await n('SELECT count(*) AS n FROM payment_attempts WHERE status = \'UNKNOWN\'')).toBe(1)
    expect((await incidents('OPEN')).map(i => i.kind)).toEqual(['UNRESOLVED_ATTEMPT'])
    expect((await h.checkout(await h.ownerToken('o1'), storeId, monthly)).status).toBe(201)
  })
})

describe('4. payment approved after the checkout expired', () => {
  it('is applied from its approval instant; a second approval from a newer attempt becomes an incident', async () => {
    h.clock.set(bog('2027-03-01T09:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const old = await checkout('o1', storeId, monthly)
    h.clock.set(bog('2027-03-01T11:00:00')) // link expired (60 min)
    const fresh = await checkout('o1', storeId, monthly)
    expect(fresh.obligationId).toBe(old.obligationId)
    expect(fresh.attemptId).not.toBe(old.attemptId)
    h.clock.set(bog('2027-03-01T11:30:00'))
    await h.webhook(h.gateway.pay(old.reference, old.amount, 'APPROVED', bog('2027-03-01T11:30:00')).providerTxId)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-04-01T11:30:00')))
    await h.payAndNotify(fresh.reference, fresh.amount)
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
    expect((await incidents('OPEN')).map(i => i.kind)).toEqual(['DUPLICATE_APPROVAL'])
  })
})

describe('5. payment approved while the suspension is being processed', () => {
  it('concurrent status refresh and approval never deadlock; the store ends active from the approval', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const monthly = await h.price(M(1), 5_000_000)
    const stores = await Promise.all(Array.from({ length: 15 }, async (_, i) => await store(`s${i}`, `S${i}`)))
    const refs: string[] = []
    for (const [i, s] of stores.entries()) {
      const c = await checkout(`s${i}`, s.storeId, monthly)
      await h.payAndNotify(c.reference, c.amount)
    }
    h.clock.set(bog('2027-02-01T09:00:00')) // coverage ends now
    for (const [i, s] of stores.entries()) refs.push((await checkout(`s${i}`, s.storeId, monthly)).reference)
    const txs = refs.map(r => h.gateway.pay(r, 5_000_000, 'APPROVED', bog('2027-02-01T09:00:00')))
    const results = await Promise.allSettled(stores.flatMap((s, i) => [
      h.services.scheduler.refreshStatus(s.storeId),
      h.services.payments.syncTransaction('fake', txs[i].providerTxId),
      h.services.scheduler.runOnce(5)
    ]))
    expect(results.filter(r => r.status === 'rejected')).toEqual([])
    for (const s of stores) {
      const sub = await h.subscription(s.storeId)
      expect(sub.paidSeq).toBe(2)
      expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2027-03-01T09:00:00')))
    }
    await h.drain()
    expect(await n('SELECT count(*) AS n FROM subscriptions WHERE status <> \'ACTIVE\'')).toBe(0)
  })
})

describe('5b. owner actions concurrent with approvals (lock order store -> subscription)', () => {
  it('renewal, price change, revocation and approvals on the same stores never deadlock', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const monthly = await h.price(M(1), 5_000_000)
    const quarterly = await h.price(M(3), 14_000_000)
    const stores = await Promise.all(Array.from({ length: 12 }, async (_, i) => await store(`l${i}`, `L${i}`)))
    const owners = await Promise.all(stores.map(async s => (await rows<{ owner_id: string }>('SELECT owner_id FROM stores WHERE id = $1', [s.storeId]))[0].owner_id))
    const refs: string[] = []
    for (const [i, s] of stores.entries()) refs.push((await checkout(`l${i}`, s.storeId, monthly)).reference)
    const txs = refs.map(r => h.gateway.pay(r, 5_000_000, 'APPROVED', bog('2027-01-01T09:00:00')))
    const [[before]] = await h.sequelize.query('SELECT deadlocks::int AS d FROM pg_stat_database WHERE datname = current_database()') as [[{ d: number }], unknown]
    const results = await Promise.allSettled(stores.flatMap((s, i) => [
      h.services.payments.syncTransaction('fake', txs[i].providerTxId),
      h.services.subscriptions.setRenewal(owners[i], s.storeId, i % 2 === 0),
      h.services.subscriptions.schedulePriceChange(owners[i], s.storeId, quarterly),
      h.services.accounts.revokeInstallation(owners[i], s.storeId, s.device.installationId),
      h.services.scheduler.refreshStatus(s.storeId)
    ]))
    // Business refusals are allowed (e.g. a change while the payment is uncertain); infrastructure errors are not.
    const unexpected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected' && !(r.reason instanceof DomainError))
    expect(unexpected.map(r => String(r.reason))).toEqual([])
    const [[after]] = await h.sequelize.query('SELECT deadlocks::int AS d FROM pg_stat_database WHERE datname = current_database()') as [[{ d: number }], unknown]
    expect(after.d - before.d).toBe(0)
    await h.drain()
  })

  it('deterministic interleaving: a renewal holding its locks while the status refresh runs does not deadlock', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const monthly = await h.price(M(1), 5_000_000)
    const s = await store('dl', 'DL')
    const owner = (await rows<{ owner_id: string }>('SELECT owner_id FROM stores WHERE id = $1', [s.storeId]))[0].owner_id
    const first = await checkout('dl', s.storeId, monthly)
    await h.payAndNotify(first.reference, first.amount)
    // setRenewal pauses right before it updates the store row, keeping every lock it took until then.
    const repo = h.services.deps.repo
    const original = repo.bumpEntitlementSeq.bind(repo)
    const gate = { paused: false }
    repo.bumpEntitlementSeq = async (...a: Parameters<typeof original>) => {
      if (!gate.paused) { gate.paused = true; await new Promise(resolve => setTimeout(resolve, 300)) }
      return await original(...a)
    }
    try {
      const renewal = h.services.subscriptions.setRenewal(owner, s.storeId, false)
      for (let i = 0; i < 200 && !gate.paused; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(gate.paused).toBe(true)
      const refresh = h.services.scheduler.refreshStatus(s.storeId) // store -> subscription
      const results = await Promise.allSettled([renewal, refresh])
      expect(results.filter(r => r.status === 'rejected').map(r => String((r as PromiseRejectedResult).reason))).toEqual([])
    } finally { repo.bumpEntitlementSeq = original }
    expect((await h.subscription(s.storeId)).cancelAtPeriodEnd).toBe(true)
    await h.drain()
  }, 15_000)

  it('the use cases themselves refuse another owner (not only the HTTP layer)', async () => {
    const a = await store('own-a', 'A')
    const b = await store('own-b', 'B')
    const ownerB = (await rows<{ owner_id: string }>('SELECT owner_id FROM stores WHERE id = $1', [b.storeId]))[0].owner_id
    const monthly = await h.price(M(1), 5_000_000)
    await expect(h.services.subscriptions.setRenewal(ownerB, a.storeId, false)).rejects.toMatchObject({ code: 'STORE_NOT_FOUND' })
    await expect(h.services.subscriptions.schedulePriceChange(ownerB, a.storeId, monthly)).rejects.toMatchObject({ code: 'STORE_NOT_FOUND' })
    await expect(h.services.subscriptions.cancelPriceChange(ownerB, a.storeId)).rejects.toMatchObject({ code: 'STORE_NOT_FOUND' })
    await expect(h.services.accounts.revokeInstallation(ownerB, a.storeId, a.device.installationId)).rejects.toMatchObject({ code: 'STORE_NOT_FOUND' })
    expect(await n('SELECT count(*) AS n FROM installations WHERE store_id = $1 AND status = \'ACTIVE\'', [a.storeId])).toBe(1)
  })
})

describe('6. refund of a partially consumed annual subscription', () => {
  it('removes only the unconsumed time, blocks with PAYMENT_REVERSED and keeps the whole history', async () => {
    h.clock.set(bog('2027-01-01T09:00:00'))
    const { storeId, device } = await store()
    const c = await checkout('o1', storeId, await h.price(M(12), 120_000_000))
    const txId = await h.payAndNotify(c.reference, c.amount)
    const auditBefore = await n('SELECT count(*) AS n FROM audit_log')
    h.clock.set(bog('2027-04-01T09:00:00'))
    h.gateway.setStatus(txId, 'VOIDED')
    await h.webhook(txId)
    const sub = await h.subscription(storeId)
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2027-04-01T09:00:00')))
    expect((await h.permit(device)).claims).toMatchObject({ allowed: false, reason: 'PAYMENT_REVERSED' })
    expect(await n('SELECT count(*) AS n FROM obligations WHERE status = \'REVERSED\'')).toBe(1)
    expect(await n('SELECT count(*) AS n FROM payment_applications WHERE reversed_at IS NOT NULL')).toBe(1)
    expect(await n('SELECT count(*) AS n FROM payment_receipts')).toBe(1)
    expect(await n('SELECT count(*) AS n FROM audit_log')).toBeGreaterThan(auditBefore)
    const [inc] = await incidents('OPEN')
    expect(inc).toMatchObject({ kind: 'PAYMENT_REVERSED', amountCents: 120_000_000 })
    expect(inc.details).toMatchObject({ coverageBefore: iso(bog('2028-01-01T09:00:00')), coverageAfter: iso(bog('2027-04-01T09:00:00')) })
  })
})

describe('7. reversal of an earlier payment when a later period is already paid', () => {
  const setup = async (): Promise<{ storeId: string, tx1: string, tx2: string }> => {
    h.clock.set(bog('2027-01-10T09:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const c1 = await checkout('o1', storeId, monthly)
    const tx1 = await h.payAndNotify(c1.reference, c1.amount)
    h.clock.set(bog('2027-02-01T09:00:00'))
    const c2 = await checkout('o1', storeId, monthly)
    const tx2 = await h.payAndNotify(c2.reference, c2.amount)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-03-10T09:00:00')))
    return { storeId, tx1, tx2 }
  }

  it('reversing period 1 inside period 1 keeps the paid period 2 (only unconsumed days removed)', async () => {
    const { storeId, tx1 } = await setup()
    h.clock.set(bog('2027-02-05T09:00:00'))
    h.gateway.setStatus(tx1, 'VOIDED')
    await h.webhook(tx1)
    const sub = await h.subscription(storeId)
    // 5 unconsumed days of period 1 removed: 2027-03-10 → 2027-03-05.
    expect(iso(sub.coverageEndsAt)).toBe(iso(bog('2027-03-05T09:00:00')))
    expect(sub.reversed).toBe(false)
  })

  it('reversing the future period 2 removes exactly that period', async () => {
    const { storeId, tx2 } = await setup()
    h.clock.set(bog('2027-02-05T09:00:00'))
    h.gateway.setStatus(tx2, 'VOIDED')
    await h.webhook(tx2)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-02-10T09:00:00')))
  })

  it('reversing an already consumed period removes nothing and leaves an incident to collect', async () => {
    const { storeId, tx1 } = await setup()
    h.clock.set(bog('2027-02-20T09:00:00'))
    h.gateway.setStatus(tx1, 'VOIDED')
    await h.webhook(tx1)
    expect(iso((await h.subscription(storeId)).coverageEndsAt)).toBe(iso(bog('2027-03-10T09:00:00')))
    expect((await incidents('OPEN')).map(i => i.kind)).toEqual(['PAYMENT_REVERSED'])
  })
})

describe('8. plan change while a payment is pending', () => {
  it('is refused while the result is uncertain, then a late approval keeps the requested change', async () => {
    h.clock.set(bog('2027-01-31T09:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const annual = await h.price(M(12), 50_000_000)
    const c = await checkout('o1', storeId, monthly)
    const pending = h.gateway.pay(c.reference, c.amount, 'PENDING', h.clock.now())
    await h.webhook(pending.providerTxId)
    const token = await h.ownerToken('o1')
    const change = async (key: string): Promise<request.Response> => await request(h.app).post(`/api/v1/billing/owner/stores/${storeId}/price-change`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send({ priceId: annual })
    expect((await change('chg-0000001')).status).toBe(409)
    expect((await h.checkout(token, storeId, annual)).status).toBe(409)
    h.gateway.setStatus(pending.providerTxId, 'APPROVED')
    await h.webhook(pending.providerTxId)
    expect((await change('chg-0000002')).status).toBe(202)
    // Coverage and the scheduled change stay consistent: annual starts at the end of the paid month.
    const [chg] = await rows<{ status: string, effective_at: Date }>('SELECT status, effective_at FROM scheduled_price_changes')
    expect(chg.status).toBe('PENDING')
    expect(iso(chg.effective_at)).toBe(iso((await h.subscription(storeId)).coverageEndsAt))
  })

  it('a late approval of the voided old-price obligation keeps the change and moves its date', async () => {
    h.clock.set(bog('2027-01-31T09:00:00'))
    const { storeId } = await store()
    const monthly = await h.price(M(1), 5_000_000)
    const annual = await h.price(M(12), 50_000_000)
    const c = await checkout('o1', storeId, monthly)
    h.clock.set(bog('2027-01-31T11:00:00')) // link expired, nothing in flight
    const token = await h.ownerToken('o1')
    await request(h.app).post(`/api/v1/billing/owner/stores/${storeId}/price-change`).set('Authorization', `Bearer ${token}`).set('Idempotency-Key', 'chg-0000003').send({ priceId: annual }).expect(202)
    await h.webhook(h.gateway.pay(c.reference, c.amount, 'APPROVED', bog('2027-01-31T11:05:00')).providerTxId)
    const [chg] = await rows<{ status: string, effective_at: Date }>('SELECT status, effective_at FROM scheduled_price_changes')
    expect(chg.status).toBe('PENDING')
    expect(iso(chg.effective_at)).toBe(iso(bog('2027-02-28T11:05:00')))
  })
})

describe('9. server restart during the credit', () => {
  it('a crash in the middle of the application rolls everything back; the retry applies once', async () => {
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now())
    // Twice: the in-process fast path and the durable task both crash at the same point.
    const restore = injectFault('createReceipt', 2, () => new Error('process killed'))
    await h.webhook(tx.providerTxId)
    restore()
    expect((await h.subscription(storeId)).paidSeq).toBe(0)
    expect(await n('SELECT count(*) AS n FROM payment_applications')).toBe(0)
    expect(await n('SELECT count(*) AS n FROM provider_events WHERE processed_at IS NULL')).toBe(1)
    h.clock.advance(5 * 60_000)
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })

  it('a worker that dies after claiming a task: the lease expires and another worker finishes it once', async () => {
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now())
    const ev = h.gateway.event(tx)
    // Ingest without the in-process fast path, then simulate a worker that claims and dies.
    await h.services.payments.ingestWebhook('fake', ev.body, ev.headers)
    // The idle worker must see the event as due right now, never sleep past it.
    expect((await h.services.repo.nextPendingAt())?.getTime()).toBeLessThanOrEqual(h.clock.now().getTime())
    const claimed = await h.services.repo.claimDueTasks(h.clock.now(), 10, 120)
    expect(claimed.map(t => t.kind)).toContain('PROCESS_EVENT')
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(0) // still leased by the dead worker
    h.clock.advance(3 * 60_000)
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })
})

describe('10. database outage during processing', () => {
  it('transient errors are retried with backoff and never apply twice', async () => {
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now())
    const restore = injectFault('findAttemptByReference', 3, () => Object.assign(new Error('connect ECONNREFUSED'), { name: 'SequelizeConnectionRefusedError' }))
    await h.webhook(tx.providerTxId)
    h.clock.advance(60_000); await h.drain()
    h.clock.advance(120_000); await h.drain()
    restore()
    h.clock.advance(10 * 60_000); await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
    expect(await n('SELECT count(*) AS n FROM payment_applications')).toBe(1)
  })

  const state = path.join(tmpdir(), 'api-transactions-test-pg.json')
  const realCluster = existsSync(state) && process.env.CI === undefined
  ;(realCluster ? it : it.skip)('real PostgreSQL stop/start: webhook gets 5xx (provider retries), then recovers and applies once', async () => {
    const { bin, data, dir } = JSON.parse(readFileSync(state, 'utf8')) as { bin: string, data: string, dir: string }
    const port = new URL(String(process.env.TEST_DATABASE_URL)).port
    const pgctl = path.join(bin, 'pg_ctl')
    const { storeId } = await store()
    const c = await checkout('o1', storeId, await h.price(M(1), 5_000_000))
    const tx = h.gateway.pay(c.reference, c.amount, 'APPROVED', h.clock.now())
    const ev = h.gateway.event(tx)
    // 'fast' (clean) stop: the throw-away cluster runs with synchronous_commit=off, so an immediate stop could drop test data.
    execFileSync(pgctl, ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' })
    try {
      const down = await request(h.app).post('/api/v1/billing/webhooks/fake').set(ev.headers).set('Content-Type', 'application/json').send(ev.body.toString('utf8'))
      expect(down.status).toBeGreaterThanOrEqual(500)
      await expect(h.services.scheduler.runOnce()).rejects.toThrow()
    } finally {
      execFileSync(pgctl, ['-D', data, '-l', path.join(dir, 'pg.log'), '-w', '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c max_connections=200`, 'start'], { stdio: 'ignore' })
    }
    let up: request.Response | null = null
    for (let i = 0; i < 5 && up?.status !== 200; i++) {
      up = await request(h.app).post('/api/v1/billing/webhooks/fake').set(ev.headers).set('Content-Type', 'application/json').send(ev.body.toString('utf8'))
    }
    expect(up?.status).toBe(200)
    await h.drain()
    expect((await h.subscription(storeId)).paidSeq).toBe(1)
  })
})
