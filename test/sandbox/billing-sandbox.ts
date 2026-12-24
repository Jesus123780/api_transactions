/**
 * Sandbox LOCAL de billing para probar clientes (parqueadero, POS) de punta a punta sin servicios reales:
 * - PostgreSQL desechable en .sandbox/pg (loopback, sin contraseña).
 * - Llaves de desarrollo en .sandbox/keys (firma Ed25519 de permisos y broker RSA simulado).
 * - Proveedor de pago falso con una página local para aprobar o rechazar (webhook firmado real).
 * - Broker de identidad simulado con el mismo contrato que auth-broker-service (sin Google).
 * - Catálogo PARKING (Esencial, Completo, prueba) sembrado de forma idempotente.
 * Nunca se ejecuta con NODE_ENV=production ni contra una base compartida.
 *
 * Uso: npm run sandbox [-- --reset]
 *
 * Modo Wompi (npm run sandbox:wompi): mismo sandbox con el proveedor real en su ambiente de pruebas, en
 * .sandbox-wompi y con otra base. Solo acepta llaves *_test_*. Variables:
 * - WOMPI_KEYS_FILE: archivo con llave_publica, llave_priv, eventos e integridad.
 * - SANDBOX_PUBLIC_URL (opcional): URL https de un túnel, para recibir el webhook y el retorno del navegador.
 *   Sin ella el resultado se consulta por referencia cada 5 s.
 * - SANDBOX_IDENTITY_ISSUER y SANDBOX_IDENTITY_PUBLIC_KEY_PATH (opcionales): confiar en el broker real (Google).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { createLogger } from '../../src/shared/logger'
import { createSequelize } from '../../src/shared/db/sequelize'
import { createMigrator } from '../../src/shared/db/migrator'
import { createApp } from '../../src/server'
import { buildBilling } from '../../src/modules/billing/main/container'
import { Ed25519EntitlementSigner } from '../../src/modules/billing/infrastructure/signing/ed25519-signer'
import { BrokerAssertionVerifier, HmacOwnerSessions } from '../../src/modules/billing/infrastructure/identity/broker-identity'
import { wompiSandboxProvider } from './wompi-keys'
import { FakeGateway } from '../../src/modules/billing/infrastructure/payments/fake/fake-provider'
import { type PaymentProvider } from '../../src/modules/billing/application/ports/services'

if (process.env.NODE_ENV === 'production') { process.stderr.write('sandbox: no se ejecuta en producción\n'); process.exit(1) }

const HOST = '127.0.0.1'
const WOMPI = process.env.SANDBOX_PROVIDER === 'wompi'
const PORT = Number(process.env.SANDBOX_PORT ?? 4900)
const BROKER_PORT = Number(process.env.SANDBOX_BROKER_PORT ?? 4901)
const PG_PORT = Number(process.env.SANDBOX_PG_PORT ?? (WOMPI ? 54330 : 54329))
const ROOT = path.resolve(process.cwd(), WOMPI ? '.sandbox-wompi' : '.sandbox')
const BASE = `http://${HOST}:${PORT}`
const BILLING_URL = `${BASE}/api/v1/billing`
const BROKER_URL = `http://${HOST}:${BROKER_PORT}`
const ADMIN = 'sandbox'
const PUBLIC_URL = process.env.SANDBOX_PUBLIC_URL?.replace(/\/+$/, '')

const esc = (v: string): string => v.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
const page = (title: string, body: string): string => `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f5f7;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:2rem;border-radius:1rem;box-shadow:0 1px 4px #0002;max-width:30rem;width:100%}
.tag{display:inline-block;background:#fde68a;border-radius:.4rem;padding:.1rem .5rem;font-size:.75rem;font-weight:600}
button{font:inherit;padding:.6rem 1rem;border-radius:.5rem;border:0;cursor:pointer;margin-right:.5rem}
.ok{background:#16a34a;color:#fff}.ko{background:#dc2626;color:#fff}input{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.5rem 0 1rem}</style>
</head><body><main><span class="tag">SANDBOX · sin dinero real</span>${body}</main></body></html>`

/* ------------------------------------------------------------ PostgreSQL local */
const pgBin = (): string => {
  for (const c of [process.env.PG_BIN, '/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/opt/postgresql@16/bin', '/usr/lib/postgresql/17/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    if (c !== undefined && existsSync(path.join(c, 'initdb'))) return c
  }
  const r = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' })
  if (r.status === 0) return r.stdout.trim()
  throw new Error('No se encontraron los binarios de PostgreSQL (define PG_BIN)')
}

const startPostgres = (): { url: string, stop: () => void } => {
  const bin = pgBin()
  const data = path.join(ROOT, 'pg')
  const fresh = !existsSync(path.join(data, 'PG_VERSION'))
  if (fresh) execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore' })
  const running = spawnSync(path.join(bin, 'pg_ctl'), ['-D', data, 'status'], { stdio: 'ignore' }).status === 0
  if (!running) {
    execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, '-l', path.join(ROOT, 'pg.log'), '-w', '-o', `-p ${PG_PORT} -k ${ROOT} -c listen_addresses=${HOST}`, 'start'], { stdio: 'ignore' })
  }
  if (fresh) execFileSync(path.join(bin, 'createdb'), ['-h', HOST, '-p', String(PG_PORT), '-U', 'postgres', 'billing_sandbox'], { stdio: 'ignore' })
  return {
    url: `postgres://postgres@${HOST}:${PG_PORT}/billing_sandbox`,
    stop: () => { spawnSync(path.join(bin, 'pg_ctl'), ['-D', data, '-m', 'fast', 'stop'], { stdio: 'ignore' }) }
  }
}

/* ------------------------------------------------------------ llaves de desarrollo */
const keys = (): { entitlement: string, brokerPublic: string, brokerPrivate: string, adminToken: string, sessionSecret: string } => {
  const dir = path.join(ROOT, 'keys')
  const file = (n: string): string => path.join(dir, n)
  if (!existsSync(file('entitlement-ed25519.pem'))) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const w = (n: string, d: string): void => { writeFileSync(file(n), d, { mode: 0o600 }) }
    w('entitlement-ed25519.pem', generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    const broker = generateKeyPairSync('rsa', { modulusLength: 2048 })
    w('broker-private.pem', broker.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    w('broker-public.pem', broker.publicKey.export({ type: 'spki', format: 'pem' }).toString())
    w('admin-token.txt', randomBytes(32).toString('base64url'))
    w('session-secret.txt', randomBytes(48).toString('base64url'))
  }
  return {
    entitlement: file('entitlement-ed25519.pem'),
    brokerPublic: file('broker-public.pem'),
    brokerPrivate: readFileSync(file('broker-private.pem'), 'utf8'),
    adminToken: readFileSync(file('admin-token.txt'), 'utf8').trim(),
    sessionSecret: readFileSync(file('session-secret.txt'), 'utf8').trim()
  }
}

/* ------------------------------------------------------------ broker simulado (contrato de auth-broker-service) */
interface BrokerTx { installationId: string, nonce: string, callbackUrl: string, callbackSecret: string, state: string, expiresAt: number }

const brokerApp = (privateKeyPem: string): express.Express => {
  const txs = new Map<string, BrokerTx>()
  const app = express()
  app.use(express.json({ limit: '8kb' }))
  app.use(express.urlencoded({ extended: false, limit: '8kb' }))

  app.post('/api/v1/transactions', (req, res) => {
    const b = req.body as Record<string, unknown>
    const str = (k: string): string => { const v = b[k]; return typeof v === 'string' ? v : '' }
    const callback = str('callbackUrl')
    if (!/^[0-9a-f-]{36}$/i.test(str('transactionId')) || !/^[0-9a-f-]{36}$/i.test(str('installationId')) ||
        !/^[A-Za-z0-9_-]{40,100}$/.test(str('nonce')) || !/^[A-Za-z0-9_-]{40,100}$/.test(str('callbackSecret')) ||
        !/^http:\/\/127\.0\.0\.1:\d+\/auth-broker-callback$/.test(callback)) {
      res.status(400).json({ error: 'invalid_request' }); return
    }
    const state = randomBytes(16).toString('base64url')
    txs.set(str('transactionId'), { installationId: str('installationId'), nonce: str('nonce'), callbackUrl: callback, callbackSecret: str('callbackSecret'), state, expiresAt: Date.now() + 600_000 })
    res.status(201).json({ transactionId: str('transactionId'), authorizationUrl: `${BROKER_URL}/authorize/${str('transactionId')}?state=${state}` })
  })

  app.get('/authorize/:tx', (req, res) => {
    const tx = txs.get(req.params.tx)
    if (tx === undefined || tx.expiresAt < Date.now() || req.query.state !== tx.state) { res.status(404).send(page('Broker', '<p>Transacción vencida.</p>')); return }
    res.send(page('Iniciar sesión (simulado)', `<h1>Iniciar sesión (simulado)</h1>
<p>Reemplaza a Google en el sandbox. Escribe el correo del dueño del negocio.</p>
<form method="post"><input type="hidden" name="state" value="${esc(tx.state)}">
<label>Correo<input name="email" type="email" required value="dueno@sandbox.test"></label>
<button class="ok">Continuar</button></form>`))
  })

  app.post('/authorize/:tx', (req, res) => {
    const tx = txs.get(req.params.tx)
    const body = req.body as { state?: string, email?: string }
    if (tx === undefined || tx.expiresAt < Date.now() || body.state !== tx.state) { res.status(404).send(page('Broker', '<p>Transacción vencida.</p>')); return }
    txs.delete(req.params.tx)
    const email = String(body.email ?? '').trim().toLowerCase().slice(0, 120)
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      iss: BROKER_URL,
      aud: tx.installationId,
      sub: `sandbox-${createHash('sha256').update(email).digest('hex').slice(0, 24)}`,
      email,
      email_verified: true,
      name: email.split('@')[0],
      transaction_id: req.params.tx,
      nonce: tx.nonce,
      jti: randomUUID(),
      iat: now,
      exp: now + 60
    }
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`
    const assertion = `${input}.${sign('sha256', Buffer.from(input), privateKeyPem).toString('base64url')}`
    // Igual que el broker real: form POST del navegador al callback del servidor local.
    res.setHeader('Content-Security-Policy', 'default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; form-action http://127.0.0.1:*')
    res.send(page('Volviendo…', `<p>Volviendo a la aplicación…</p>
<form id="f" method="post" action="${esc(tx.callbackUrl)}">
<input type="hidden" name="transactionId" value="${esc(req.params.tx)}"><input type="hidden" name="status" value="success">
<input type="hidden" name="callbackSecret" value="${esc(tx.callbackSecret)}"><input type="hidden" name="assertion" value="${esc(assertion)}">
<button class="ok">Continuar</button></form><script>document.getElementById('f').submit()</script>`))
  })
  return app
}

/* ------------------------------------------------------------ catálogos */
const PARKING = { product: 'PARKING', features: ['module.parking', 'module.wash'] } as const
const PLANS = [
  { ...PARKING, code: 'parking-esencial', name: 'Esencial', limits: { maxModules: 1, maxTablets: 1, maxRegisters: 1 }, prices: [['parking-esencial-m', 1, 4_900_000, 'Mensual'], ['parking-esencial-a', 12, 49_000_000, 'Anual']] },
  { ...PARKING, code: 'parking-completo', name: 'Completo', limits: { maxModules: 2, maxTablets: 5, maxRegisters: 1 }, prices: [['parking-completo-m', 1, 8_900_000, 'Mensual'], ['parking-completo-a', 12, 89_000_000, 'Anual']] },
  { ...PARKING, code: 'parking-trial', name: 'Prueba', limits: { maxModules: 2, maxTablets: 5, maxRegisters: 1 }, prices: [] },
  { product: 'POS', features: [], code: 'pos-todo-incluido', name: 'Todo incluido', limits: {}, prices: [['pos-mensual', 1, 2_990_000, 'Mensual'], ['pos-anual', 12, 29_900_000, 'Anual']] }
] as const

const main = async (): Promise<void> => {
  if (process.argv.includes('--reset')) rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true, mode: 0o700 })
  const pg = startPostgres()
  const k = keys()
  const logger = createLogger('info')
  const clock = { now: () => new Date() }
  const sequelize = createSequelize({ url: pg.url, ssl: 'disable', poolMax: 5 })
  const applied = await createMigrator(sequelize).up()
  if (applied.length > 0) process.stdout.write(`migraciones aplicadas: ${applied.map(m => m.name).join(', ')}\n`)

  // Pago falso: la URL de checkout apunta a una página local que aprueba o rechaza y envía el webhook firmado.
  const gateway = new FakeGateway()
  const base = gateway.provider()
  const fake: PaymentProvider = {
    ...base,
    checkout: {
      createCheckout: async (r) => {
        if (base.checkout === undefined) throw new Error('fake provider without checkout')
        const s = await base.checkout.createCheckout(r)
        return { ...s, url: `${BASE}/sandbox/pay?reference=${encodeURIComponent(r.reference)}&amount=${r.amountCents}&currency=${r.currency}` }
      }
    }
  }

  // Wompi rechaza (403) un redirect-url local: sin túnel se omite y la página final es la de Wompi.
  const references = new Map<string, number>()
  const wompi = WOMPI ? wompiSandboxProvider() : null
  const real: PaymentProvider | null = wompi === null
    ? null
    : {
        ...wompi,
        checkout: {
          createCheckout: async (r) => {
            const s = await wompi.checkout.createCheckout(r)
            references.set(r.reference, r.expiresAt.getTime())
            if (PUBLIC_URL !== undefined || s.url === null) return s
            const url = new URL(s.url)
            url.searchParams.delete('redirect-url')
            const { 'redirect-url': _omitted, ...params } = s.params
            return { ...s, url: url.toString(), params }
          }
        }
      }

  const identityIssuer = process.env.SANDBOX_IDENTITY_ISSUER ?? BROKER_URL
  const billing = buildBilling({
    sequelize,
    clock,
    logger,
    config: { issuer: BASE, portalAudience: 'billing-portal-sandbox', checkoutRedirectUrl: `${PUBLIC_URL ?? BASE}/sandbox/return`, defaultProvider: WOMPI ? 'wompi' : 'fake', portalUrl: null },
    signer: Ed25519EntitlementSigner.fromFiles(k.entitlement, 'sandbox-1', undefined),
    identity: BrokerAssertionVerifier.fromFile(identityIssuer, process.env.SANDBOX_IDENTITY_PUBLIC_KEY_PATH ?? k.brokerPublic, clock),
    sessions: new HmacOwnerSessions(k.sessionSecret, 900, BASE, clock),
    providers: [real ?? fake],
    manualProviderEnabled: true
  })

  // Siembra idempotente de los catálogos PARKING y POS (docs/billing/POS-CATALOG.md).
  for (const p of PLANS) {
    if (await billing.repo.findPlanByCode(p.code) !== null) continue
    const plan = await billing.catalog.createPlan(ADMIN, { code: p.code, name: p.name, product: p.product, limits: { ...p.limits }, features: [...p.features] })
    for (const [code, months, amountCents, label] of p.prices) {
      const price = await billing.catalog.createPrice(ADMIN, { planId: plan.id, code, interval: { unit: 'MONTH', count: months }, amountCents, currency: 'COP', label })
      await billing.catalog.setPriceStatus(ADMIN, price.id, 'PUBLISHED')
    }
  }
  // ENFORCE por defecto (producción aún arranca en OBSERVE): así el sandbox muestra los bloqueos reales.
  const enforcement = process.env.SANDBOX_ENFORCEMENT === 'OBSERVE' ? 'OBSERVE' : 'ENFORCE'
  await billing.catalog.updateSettings(ADMIN, { trialDays: Number(process.env.SANDBOX_TRIAL_DAYS ?? 15), trialDaysByProduct: { POS: 5 }, trialPlanCodeByProduct: { PARKING: 'parking-trial' }, enforcementModeDefault: enforcement })

  // Páginas del pago simulado: se montan con el punto de extensión de createApp (antes del 404).
  const sandbox = express.Router()
  const payPage: express.RequestHandler = (req, res) => {
    const reference = String(req.query.reference ?? '')
    const amount = Number(req.query.amount ?? 0)
    res.send(page('Pago simulado', `<h1>Pago simulado</h1><p>Referencia <code>${esc(reference)}</code></p>
<p style="font-size:1.5rem;font-weight:700">${esc(new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(amount / 100))}</p>
<form method="post"><input type="hidden" name="reference" value="${esc(reference)}"><input type="hidden" name="amount" value="${amount}">
<button class="ok" name="status" value="APPROVED">Aprobar</button><button class="ko" name="status" value="DECLINED">Rechazar</button></form>`))
  }
  const approve = async (req: express.Request, res: express.Response): Promise<void> => {
    const body = req.body as { reference?: string, amount?: string, status?: string }
    const status = body.status === 'APPROVED' ? 'APPROVED' : 'DECLINED'
    const tx = gateway.pay(String(body.reference ?? ''), Number(body.amount ?? 0), status, new Date())
    const event = gateway.event(tx)
    const r = await fetch(`${BILLING_URL}/webhooks/fake`, { method: 'POST', headers: { 'content-type': 'application/json', ...event.headers }, body: event.body })
    await billing.scheduler.runOnce(50)
    res.send(page('Pago simulado', `<h1>${status === 'APPROVED' ? 'Pago aprobado' : 'Pago rechazado'}</h1><p>Webhook: HTTP ${r.status}. Vuelve a la aplicación del parqueadero.</p>`))
  }
  if (!WOMPI) {
    sandbox.get('/sandbox/pay', payPage)
    sandbox.post('/sandbox/pay', (req, res, next) => { void approve(req, res).catch(next) })
  }
  sandbox.get('/sandbox/return', (_req, res) => { res.send(page('Pago', '<p>Vuelve a la aplicación para ver el resultado.</p>')) })
  const app = createApp({ billing, adminTokenSha256: createHash('sha256').update(k.adminToken).digest('hex'), logger, corsOrigins: [], trustProxy: false, legacyRouter: sandbox, docsEnabled: true })

  const server = app.listen(PORT, HOST)
  const brokerServer = brokerApp(k.brokerPrivate).listen(BROKER_PORT, HOST)
  await new Promise(resolve => server.once('listening', resolve))

  const jwks = await (await fetch(`${BILLING_URL}/jwks`)).json()
  writeFileSync(path.join(ROOT, 'jwks.json'), JSON.stringify(jwks))
  const env = [
    `PARKING_BILLING_URL=${BILLING_URL}`,
    `PARKING_BILLING_ISSUER=${BASE}`,
    `PARKING_BILLING_JWKS=${path.join(ROOT, 'jwks.json')}`,
    `PARKING_BROKER_URL=${BROKER_URL}`
  ]
  writeFileSync(path.join(ROOT, 'parking.env'), `${env.join('\n')}\n`)
  writeFileSync(path.join(ROOT, 'pos.env'), `${[
    `POS_BILLING_URL=${BILLING_URL}`,
    `POS_BILLING_ISSUER=${BASE}`,
    `POS_BILLING_JWKS=${path.join(ROOT, 'jwks.json')}`,
    'POS_LICENSING_MODE=ENFORCE'
  ].join('\n')}\n`)
  process.stdout.write(`\nSandbox de billing listo (${WOMPI ? `Wompi pruebas; ${PUBLIC_URL === undefined ? 'sin webhook, consulta por referencia' : `eventos en ${PUBLIC_URL}/api/v1/billing/webhooks/wompi`}` : 'pago simulado'})\n  API:    ${BILLING_URL}\n  Broker: ${BROKER_URL}\n  Admin:  Bearer $(cat ${path.join(ROOT, 'keys', 'admin-token.txt')})\n  Variables para el parqueadero: ${path.join(ROOT, 'parking.env')}\n  Variables para el POS: ${path.join(ROOT, 'pos.env')}\n\n`)

  // Sustituye al webhook sin túnel. La aplicación del pago es la misma (exactamente una vez).
  const poll = async (): Promise<void> => {
    if (real === null) return
    for (const [reference, expiresAt] of references) {
      for (const t of await real.query.findByReference?.(reference) ?? []) {
        await billing.payments.applyProviderTransaction('wompi', t)
        if (t.status !== 'PENDING') references.delete(reference)
      }
      // Media hora más que el enlace: un pago pendiente puede terminar después.
      if (Date.now() > expiresAt + 30 * 60_000) references.delete(reference)
    }
  }
  let polling = false
  const pollTimer = setInterval(() => {
    if (polling) return
    polling = true
    poll().catch(e => { logger.error('wompi poll failed', { error: e }) }).finally(() => { polling = false })
  }, 5000)
  const timer = setInterval(() => { billing.scheduler.runOnce(100).catch(e => { logger.error('worker tick failed', { error: e }) }) }, 5000)
  const stop = (): void => {
    clearInterval(timer)
    clearInterval(pollTimer)
    brokerServer.close()
    server.close(() => { void sequelize.close().finally(() => { pg.stop(); process.exit(0) }) })
    setTimeout(() => { pg.stop(); process.exit(1) }, 10_000).unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch(e => { process.stderr.write(`sandbox: ${(e as Error).stack ?? String(e)}\n`); process.exit(1) })
