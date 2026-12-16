/**
 * Billing performance benchmark on a disposable PostgreSQL cluster with synthetic data.
 *
 *   npx ts-node --transpile-only test/bench/billing-bench.ts --scales 1000,10000,100000 --out bench.json
 *
 * Every number printed is measured in this run; nothing is extrapolated. Seeding uses plain SQL
 * (generate_series) because inserting 100k synthetic rows through the ORM would measure the seeder,
 * not the system; all measured paths go through the real services and HTTP API.
 */
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { cpus, tmpdir, totalmem } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { Sequelize } from 'sequelize'
import { signJws } from '../../src/shared/crypto/jws'
import { createMigrator } from '../../src/shared/db/migrator'
import { silentLogger } from '../../src/shared/logger'
import { createApp } from '../../src/server'
import { buildBilling, type BillingServices } from '../../src/modules/billing/main/container'
import { Ed25519EntitlementSigner } from '../../src/modules/billing/infrastructure/signing/ed25519-signer'
import { BrokerAssertionVerifier, HmacOwnerSessions } from '../../src/modules/billing/infrastructure/identity/broker-identity'
import { FakeGateway } from '../../src/modules/billing/infrastructure/payments/fake/fake-provider'

const arg = (name: string, def: string): string => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def }
const SCALES = arg('scales', '1000,10000,100000').split(',').map(Number)
const OUT = arg('out', path.join(tmpdir(), 'billing-bench.json'))
const POOL_MAX = Number(arg('pool', '20'))
const CONCURRENCY = Number(arg('concurrency', '32'))

const pct = (xs: number[], p: number): number => { const s = [...xs].sort((a, b) => a - b); return s.length === 0 ? 0 : s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] }
const stats = (xs: number[]): Record<string, number> => ({ n: xs.length, p50: +pct(xs, 50).toFixed(2), p95: +pct(xs, 95).toFixed(2), p99: +pct(xs, 99).toFixed(2), max: +Math.max(...xs).toFixed(2), mean: +(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length)).toFixed(2) })
const md5uuid = (s: string): string => { const h = createHash('md5').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` }
/** Installation ids must look like RFC 4122 v4 (the API validates the version and variant nibbles). */
const insId = (g: number): string => { const h = createHash('md5').update(`ins${g}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}` }
const INS_SQL = 'substr(md5(\'ins\'||g),1,8)||\'-\'||substr(md5(\'ins\'||g),9,4)||\'-4\'||substr(md5(\'ins\'||g),14,3)||\'-8\'||substr(md5(\'ins\'||g),18,3)||\'-\'||substr(md5(\'ins\'||g),21,12)'
const mb = (b: number): number => Math.round(b / 1048576)

const freePort = async (): Promise<number> => await new Promise((resolve, reject) => {
  const srv = createNetServer()
  srv.listen(0, '127.0.0.1', () => { const a = srv.address(); const p = typeof a === 'object' && a !== null ? a.port : 0; srv.close(() => { resolve(p) }) })
  srv.on('error', reject)
})
const pgBin = (): string => {
  for (const c of [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin']) if (c !== undefined && existsSync(path.join(c, 'initdb'))) return c
  const r = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' }); if (r.status === 0) return r.stdout.trim()
  throw new Error('PostgreSQL binaries not found (PG_BIN)')
}

/** Runs `fn` over `items` with bounded concurrency, returning per-item latency in ms. */
const runPool = async <T>(items: T[], concurrency: number, fn: (x: T) => Promise<void>): Promise<{ lat: number[], errors: number, ms: number }> => {
  const lat: number[] = []; let errors = 0; let i = 0
  const t0 = performance.now()
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const x = items[i++]
      const s = performance.now()
      try { await fn(x) } catch { errors++ }
      lat.push(performance.now() - s)
    }
  }))
  return { lat, errors, ms: performance.now() - t0 }
}

/** Samples pool usage, lock waits and memory while `work` runs. */
const observe = async <R>(app: Sequelize, mon: Sequelize, work: () => Promise<R>): Promise<{ result: R, pool: Record<string, number>, locks: Record<string, number>, memory: Record<string, number> }> => {
  const pool = (app as unknown as { connectionManager: { pool: { size: number, available: number, using: number, waiting: number } } }).connectionManager.pool
  let maxUsing = 0; let maxWaiting = 0; let maxSize = 0; let maxLockWaits = 0; let maxRss = 0; let maxHeap = 0; let samples = 0
  const state = { running: true }
  const sampler = (async () => {
    while (state.running) {
      maxUsing = Math.max(maxUsing, pool.using); maxWaiting = Math.max(maxWaiting, pool.waiting); maxSize = Math.max(maxSize, pool.size)
      const m = process.memoryUsage(); maxRss = Math.max(maxRss, m.rss); maxHeap = Math.max(maxHeap, m.heapUsed)
      // Monitoring query on pg catalogs (plain SQL: system views are not modelled).
      const [r] = await mon.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = \'Lock\'')
      maxLockWaits = Math.max(maxLockWaits, (r as Array<{ n: number }>)[0].n); samples++
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  })()
  const [[d0]] = await mon.query('SELECT deadlocks::int AS d, xact_rollback::int AS r FROM pg_stat_database WHERE datname = current_database()') as [[{ d: number, r: number }], unknown]
  try {
    const result = await work()
    return {
      result,
      pool: { max: POOL_MAX, maxUsing, maxWaiting, maxSize },
      locks: { maxSessionsWaitingOnLocks: maxLockWaits, deadlocks: (await deadlocks(mon)) - d0.d, samples },
      memory: { peakRssMB: mb(maxRss), peakHeapMB: mb(maxHeap) }
    }
  } finally { state.running = false; await sampler }
}
const deadlocks = async (mon: Sequelize): Promise<number> => ((await mon.query('SELECT deadlocks::int AS d FROM pg_stat_database WHERE datname = current_database()'))[0] as Array<{ d: number }>)[0].d

interface Ctx { url: string, services: BillingServices, app: Sequelize, mon: Sequelize, server: Server, base: string, gateway: FakeGateway, devicePriv: ReturnType<typeof generateKeyPairSync>['privateKey'], priceId: string, capture: string[] | null }

const setup = async (url: string): Promise<Ctx> => {
  let capture: string[] | null = null
  const app = new Sequelize(url, {
    dialect: 'postgres',
    logging: (sql: string) => { if (capture !== null) capture.push(sql.replace(/^Executing \([^)]*\): /, '')) },
    pool: { max: POOL_MAX, min: 0, idle: 10_000, acquire: 30_000 },
    dialectOptions: { application_name: 'bench' }
  })
  const mon = new Sequelize(url, { dialect: 'postgres', logging: false, pool: { max: 1 } })
  await createMigrator(app).up()
  const gateway = new FakeGateway()
  const broker = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const clock = { now: () => new Date() }
  const services = buildBilling({
    sequelize: app,
    clock,
    logger: silentLogger,
    config: { issuer: 'https://billing.bench', portalAudience: 'portal', checkoutRedirectUrl: 'https://portal.bench/return', defaultProvider: 'fake' },
    signer: new Ed25519EntitlementSigner(generateKeyPairSync('ed25519').privateKey, 'bench-1'),
    identity: new BrokerAssertionVerifier('https://broker.bench', broker.publicKey, clock),
    sessions: new HmacOwnerSessions('x'.repeat(48), 900, 'https://billing.bench', clock),
    providers: [gateway.provider()],
    manualProviderEnabled: false
  })
  const server = createHttpServer(createApp({ billing: services, adminTokenSha256: 'a'.repeat(64), logger: silentLogger, corsOrigins: [], trustProxy: false, docsEnabled: false }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const base = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`
  const plan = await services.catalog.createPlan('bench', { code: 'pos', name: 'POS', limits: { maxRegisters: 5 }, features: [] })
  const price = await services.catalog.createPrice('bench', { planId: plan.id, code: 'pos-month', interval: { unit: 'MONTH', count: 1 }, amountCents: 9_900_000, currency: 'COP', label: 'Mensual' })
  await services.catalog.setPriceStatus('bench', price.id, 'PUBLISHED')
  const device = generateKeyPairSync('ed25519')
  return { url, services, app, mon, server, base, gateway, devicePriv: device.privateKey, priceId: price.id, get capture () { return capture }, set capture (v) { capture = v } }
}

/** Synthetic tenants: owner, store, installation, expired trial, active monthly subscription with one paid period and its ledger. */
const seed = async (c: Ctx, n: number): Promise<{ dueTasks: number, ms: number }> => {
  const t0 = performance.now()
  const pub = (generateKeyPairSync('ed25519').publicKey).export({ type: 'spki', format: 'pem' }).toString()
  const devicePub = (await import('node:crypto')).createPublicKey(c.devicePriv).export({ type: 'spki', format: 'pem' }).toString()
  void pub
  const snap = JSON.stringify({ priceId: c.priceId, planId: null, planCode: 'pos', interval: { unit: 'MONTH', count: 1 }, amountCents: 9_900_000, currency: 'COP', graceDays: 0, label: 'Mensual', entitlements: {} })
  const q = async (sql: string, bind: unknown[] = []): Promise<void> => { await c.app.query(sql, { bind }) }
  await q('INSERT INTO owner_accounts (id, identity_issuer, identity_subject) SELECT md5(\'owner\'||g)::uuid, \'bench\', \'sub-\'||g FROM generate_series(1,$1) g', [n])
  await q('INSERT INTO stores (id, owner_id, local_store_id, name, entitlement_seq) SELECT md5(\'store\'||g)::uuid, md5(\'owner\'||g)::uuid, \'L\', \'Store \'||g, 1 FROM generate_series(1,$1) g', [n])
  await q(`INSERT INTO installations (installation_id, store_id, public_key_pem, status) SELECT ${INS_SQL}, md5('store'||g)::uuid, $2, 'ACTIVE' FROM generate_series(1,$1) g`, [n, devicePub])
  await q(`INSERT INTO trials (store_id, started_at, ends_at, activated_by_installation) SELECT md5('store'||g)::uuid, now() - interval '60 days', now() - interval '45 days', ${INS_SQL} FROM generate_series(1,$1) g`, [n])
  // 10 % of the subscriptions lapsed during the last 50 minutes (due work for the scheduler); the rest end within 30 days.
  await q(`INSERT INTO subscriptions (id, store_id, status, current_price_id, anchor_at, anchor_interval_unit, anchor_interval_count, periods_since_anchor, coverage_ends_at, paid_seq)
    SELECT md5('sub'||g)::uuid, md5('store'||g)::uuid, 'ACTIVE', $2::uuid, ce - interval '1 month', 'MONTH', 1, 1, ce, 1
    FROM (SELECT g, CASE WHEN g % 10 = 0 THEN now() - ((g % 50) || ' minutes')::interval ELSE now() + ((g % 30 + 1) || ' days')::interval END AS ce FROM generate_series(1,$1) g) x`, [n, c.priceId])
  await q(`INSERT INTO obligations (id, subscription_id, seq, price_id, price_snapshot, amount_cents, currency, status, period_start_at, period_end_at, paid_at)
    SELECT md5('obl'||g)::uuid, md5('sub'||g)::uuid, 1, $2::uuid, $3::jsonb, 9900000, 'COP', 'PAID', s.coverage_ends_at - interval '1 month', s.coverage_ends_at, s.coverage_ends_at - interval '1 month'
    FROM generate_series(1,$1) g JOIN subscriptions s ON s.id = md5('sub'||g)::uuid`, [n, c.priceId, snap])
  await q('INSERT INTO provider_transactions (id, provider, provider_tx_id, reference, status, amount_cents, currency, finalized_at) SELECT md5(\'ptx\'||g)::uuid, \'fake\', \'seed-\'||g, \'SEED-\'||g, \'APPROVED\', 9900000, \'COP\', now() - interval \'20 days\' FROM generate_series(1,$1) g', [n])
  await q(`INSERT INTO payment_applications (id, obligation_id, provider_transaction_id, subscription_id, period_start_at, period_end_at, applied_at)
    SELECT md5('app'||g)::uuid, md5('obl'||g)::uuid, md5('ptx'||g)::uuid, md5('sub'||g)::uuid, o.period_start_at, o.period_end_at, o.paid_at FROM generate_series(1,$1) g JOIN obligations o ON o.id = md5('obl'||g)::uuid`, [n])
  await q(`INSERT INTO payment_receipts (store_id, application_id, amount_cents, currency, provider, provider_tx_id, period_start_at, period_end_at, issued_at)
    SELECT md5('store'||g)::uuid, md5('app'||g)::uuid, 9900000, 'COP', 'fake', 'seed-'||g, a.period_start_at, a.period_end_at, a.applied_at FROM generate_series(1,$1) g JOIN payment_applications a ON a.id = md5('app'||g)::uuid`, [n])
  await q(`INSERT INTO payment_attempts (obligation_id, store_id, provider, reference, status, amount_cents, currency, expires_at, last_provider_tx_id)
    SELECT md5('obl'||g)::uuid, md5('store'||g)::uuid, 'fake', 'SEED-'||g, 'APPROVED', 9900000, 'COP', now() - interval '20 days', 'seed-'||g FROM generate_series(1,$1) g`, [n])
  // Pending lifecycle tasks (status check at the cut-off + reminders) and finished history (3 per store).
  await q('INSERT INTO due_tasks (kind, subject_id, run_at) SELECT \'SUBSCRIPTION_STATUS\', md5(\'store\'||g)::uuid::text, s.coverage_ends_at FROM generate_series(1,$1) g JOIN subscriptions s ON s.id = md5(\'sub\'||g)::uuid', [n])
  await q('INSERT INTO due_tasks (kind, subject_id, run_at, done_at) SELECT \'REMINDER\', md5(\'store\'||g)::uuid::text, now() - ((k * 7) || \' days\')::interval, now() FROM generate_series(1,$1) g, generate_series(1,3) k', [n])
  await q('INSERT INTO audit_log (actor_type, action, subject_type, subject_id) SELECT \'SYSTEM\', \'seed\', \'store\', md5(\'store\'||g)::uuid::text FROM generate_series(1,$1) g, generate_series(1,3) k', [n])
  await q('ANALYZE')
  const [[d]] = await c.app.query('SELECT count(*)::int AS n FROM due_tasks WHERE done_at IS NULL AND failed_at IS NULL AND run_at <= now()') as [[{ n: number }], unknown]
  return { dueTasks: d.n, ms: Math.round(performance.now() - t0) }
}

const deviceToken = (c: Ctx, g: number): string => {
  const now = Math.floor(Date.now() / 1000)
  return signJws({ alg: 'EdDSA' }, { iss: insId(g), aud: 'billing', jti: randomUUID(), iat: now, exp: now + 120 }, c.devicePriv)
}

const permitPhase = async (c: Ctx, n: number): Promise<Record<string, unknown>> => {
  const pick = (): number => 1 + Math.floor(Math.random() * n)
  const call = async (g: number): Promise<void> => {
    const r = await fetch(`${c.base}/api/v1/billing/device/entitlement`, { headers: { authorization: `Bearer ${deviceToken(c, g)}` } })
    if (r.status !== 200) throw new Error(`status ${r.status}`)
    await r.arrayBuffer()
  }
  for (let i = 0; i < 50; i++) await call(pick()) // warm-up (JIT, pool)
  c.capture = []
  await call(pick())
  const statements = c.capture.length
  c.capture = null
  const seq = await runPool(Array.from({ length: 1000 }, pick), 1, call)
  const conc = await observe(c.app, c.mon, async () => await runPool(Array.from({ length: 4000 }, pick), CONCURRENCY, call))
  return {
    sqlStatementsPerPermit: statements,
    sequential: { ...stats(seq.lat), errors: seq.errors, rps: +(seq.lat.length / (seq.ms / 1000)).toFixed(0) },
    concurrent: { concurrency: CONCURRENCY, ...stats(conc.result.lat), errors: conc.result.errors, rps: +(conc.result.lat.length / (conc.result.ms / 1000)).toFixed(0), pool: conc.pool, locks: conc.locks, memory: conc.memory }
  }
}

const expiryPhase = async (c: Ctx, due: number): Promise<Record<string, unknown>> => {
  const workers = 4
  const o = await observe(c.app, c.mon, async () => {
    const t0 = performance.now()
    let processed = 0; let failed = 0; const batchLat: number[] = []
    await Promise.all(Array.from({ length: workers }, async () => {
      for (;;) {
        const s = performance.now()
        const r = await c.services.scheduler.runOnce(200)
        batchLat.push(performance.now() - s)
        processed += r.tasks; failed += r.failed
        if (r.tasks === 0 && r.outbox === 0) return
      }
    }))
    return { processed, failed, ms: performance.now() - t0, batchLat }
  })
  const [[left]] = await c.app.query('SELECT count(*)::int AS n FROM due_tasks WHERE done_at IS NULL AND failed_at IS NULL AND run_at <= now()') as [[{ n: number }], unknown]
  const [[suspended]] = await c.app.query('SELECT count(*)::int AS n FROM subscriptions WHERE status = \'SUSPENDED\'') as [[{ n: number }], unknown]
  return { workers, dueAtStart: due, processed: o.result.processed, failed: o.result.failed, remainingDue: left.n, suspended: suspended.n, seconds: +(o.result.ms / 1000).toFixed(2), tasksPerSecond: +(o.result.processed / (o.result.ms / 1000)).toFixed(0), batchOf200: stats(o.result.batchLat), pool: o.pool, locks: o.locks, memory: o.memory }
}

const paymentsPhase = async (c: Ctx, n: number): Promise<Record<string, unknown>> => {
  const k = Math.min(1000, Math.floor(n / 10))
  const stores = Array.from({ length: k }, (_, i) => i + 1).filter(g => g % 10 !== 0).slice(0, k) // active subscriptions
  const refs = new Map<number, { reference: string, amount: number }>()
  const checkout = await observe(c.app, c.mon, async () => await runPool(stores, CONCURRENCY, async g => {
    const r = await c.services.checkout.startCheckout(md5uuid(`owner${g}`), md5uuid(`store${g}`), { priceId: c.priceId })
    refs.set(g, { reference: String(r.checkout.params.reference), amount: r.amountCents })
  }))
  const txs = stores.map(g => c.gateway.pay(refs.get(g)?.reference ?? '', refs.get(g)?.amount ?? 0, 'APPROVED', new Date()).providerTxId)
  c.capture = []
  await c.services.payments.syncTransaction('fake', txs[0])
  const statements = c.capture.length
  const captured = c.capture
  c.capture = null
  const apply = await observe(c.app, c.mon, async () => await runPool(txs.slice(1), CONCURRENCY, async id => { await c.services.payments.syncTransaction('fake', id) }))
  // Same approvals delivered again concurrently (duplicates): must all be no-ops.
  const dup = await observe(c.app, c.mon, async () => await runPool([...txs, ...txs], CONCURRENCY, async id => {
    const out = await c.services.payments.syncTransaction('fake', id)
    if (out !== 'ALREADY_APPLIED') throw new Error(out)
  }))
  const [[apps]] = await c.app.query('SELECT count(*)::int AS n FROM payment_applications a JOIN provider_transactions t ON t.id = a.provider_transaction_id WHERE t.provider_tx_id LIKE \'fake-%\'') as [[{ n: number }], unknown]
  return {
    payments: stores.length,
    checkout: { ...stats(checkout.result.lat), errors: checkout.result.errors, pool: checkout.pool, locks: checkout.locks },
    apply: { sqlStatementsPerApproval: statements, ...stats(apply.result.lat), errors: apply.result.errors, perSecond: +(apply.result.lat.length / (apply.result.ms / 1000)).toFixed(0), pool: apply.pool, locks: apply.locks, memory: apply.memory },
    duplicateDeliveries: { deliveries: txs.length * 2, ...stats(dup.result.lat), nonNoop: dup.result.errors, locks: dup.locks },
    applicationsCreated: apps.n,
    exactlyOnce: apps.n === stores.length,
    capturedApplySql: captured
  }
}

/** EXPLAIN (ANALYZE, BUFFERS) of the statements the hot paths really send (captured from the ORM). */
const explainPhase = async (c: Ctx, n: number): Promise<Array<Record<string, unknown>>> => {
  const statements = new Set<string>()
  c.capture = []
  const g = 2 + Math.floor(Math.random() * (n - 2))
  await fetch(`${c.base}/api/v1/billing/device/entitlement`, { headers: { authorization: `Bearer ${deviceToken(c, g)}` } })
  await c.services.repo.claimDueTasks(new Date(), 200, 1)
  await c.services.repo.findAttemptByReference('fake', `SEED-${g}`)
  await c.services.repo.listReceipts(md5uuid(`store${g}`))
  for (const s of c.capture) {
    const sql = s.trim().replace(/;$/, '')
    if (/^(SELECT|UPDATE)/i.test(sql) && !/\$\d/.test(sql)) statements.add(sql)
  }
  c.capture = null
  const out: Array<Record<string, unknown>> = []
  for (const sql of statements) {
    await c.mon.query('BEGIN')
    try {
      const [rows] = await c.mon.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`)
      const plan = (rows as Array<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown>, 'Execution Time': number }> }>)[0]['QUERY PLAN'][0]
      const nodes: string[] = []
      const walk = (p: Record<string, unknown>): void => { nodes.push(`${String(p['Node Type'])}${p['Index Name'] !== undefined ? `(${String(p['Index Name'])})` : p['Relation Name'] !== undefined ? `(${String(p['Relation Name'])})` : ''}`); for (const ch of (p.Plans as Array<Record<string, unknown>> | undefined) ?? []) walk(ch) }
      walk(plan.Plan)
      out.push({ sql: sql.slice(0, 160), executionMs: plan['Execution Time'], nodes, seqScan: nodes.some(x => x.startsWith('Seq Scan')) })
    } finally { await c.mon.query('ROLLBACK') }
  }
  return out
}

const runScale = async (n: number): Promise<Record<string, unknown>> => {
  const bin = pgBin()
  const dir = mkdtempSync(path.join(tmpdir(), 'billing-bench-'))
  const data = path.join(dir, 'data')
  const port = await freePort()
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore' })
  // Default durability settings (fsync, synchronous_commit on): numbers include real commit cost.
  execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-l', path.join(dir, 'pg.log'), '-w', '-o', `-p ${port} -k ${dir} -c listen_addresses=127.0.0.1 -c max_connections=100`, 'start'], { stdio: 'ignore' })
  execFileSync(path.join(bin, 'createdb'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'bench', 'billing'], { stdio: 'ignore' })
  const c = await setup(`postgres://bench@127.0.0.1:${port}/billing`)
  try {
    const seeded = await seed(c, n)
    process.stderr.write(`[${n}] seeded in ${seeded.ms} ms, due tasks ${seeded.dueTasks}\n`)
    const explain = await explainPhase(c, n)
    const permits = await permitPhase(c, n)
    process.stderr.write(`[${n}] permits done\n`)
    const expiry = await expiryPhase(c, seeded.dueTasks)
    process.stderr.write(`[${n}] expiry done\n`)
    const payments = await paymentsPhase(c, n)
    process.stderr.write(`[${n}] payments done\n`)
    const [[size]] = await c.app.query('SELECT pg_database_size(current_database())::bigint AS b') as [[{ b: string }], unknown]
    const { capturedApplySql, ...paymentsOut } = payments
    return { subscriptions: n, seed: seeded, databaseMB: mb(Number(size.b)), permits, expiry, payments: paymentsOut, explain, applySql: (capturedApplySql as string[]).map(s => s.slice(0, 120)) }
  } finally {
    await new Promise<void>(resolve => c.server.close(() => { resolve() }))
    await c.app.close(); await c.mon.close()
    execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' })
    rmSync(dir, { recursive: true, force: true })
  }
}

const main = async (): Promise<void> => {
  const results: Array<Record<string, unknown>> = []
  for (const n of SCALES) results.push(await runScale(n))
  const env = { node: process.version, cpus: cpus().length, cpuModel: cpus()[0]?.model, memoryGB: Math.round(totalmem() / 1073741824), poolMax: POOL_MAX, concurrency: CONCURRENCY, postgres: execFileSync(path.join(pgBin(), 'postgres'), ['--version'], { encoding: 'utf8' }).trim(), at: new Date().toISOString() }
  writeFileSync(OUT, JSON.stringify({ env, results }, null, 2))
  process.stdout.write(`${OUT}\n`)
}

main().catch(e => { process.stderr.write(`${(e as Error).stack ?? String(e)}\n`); process.exit(1) })
