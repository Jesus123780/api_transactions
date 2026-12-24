/**
 * Prueba de punta a punta contra el sandbox REAL de Wompi (sin dinero). Requiere `npm run sandbox:wompi` activo.
 * Actúa como la caja (identidad simulada, prueba, checkout) y como el comprador: paga por la API de Wompi con la
 * referencia, la firma y el vencimiento del propio checkout, que es lo que envía la página de pago.
 *
 * Uso: npm run sandbox:wompi:check
 */
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { readWompiSandboxConfig } from './wompi-keys'

const BILLING = `http://127.0.0.1:${process.env.SANDBOX_PORT ?? 4900}/api/v1/billing`
const BROKER = `http://127.0.0.1:${process.env.SANDBOX_BROKER_PORT ?? 4901}`
const wompi = readWompiSandboxConfig()
type Json = Record<string, any>

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
const step = (text: string): void => { process.stdout.write(`  ok  ${text}\n`) }

const call = async (url: string, o: { method?: string, bearer?: string, body?: unknown, headers?: Record<string, string> } = {}): Promise<Json> => {
  const res = await fetch(url, {
    method: o.method ?? 'GET',
    headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.bearer !== undefined ? { authorization: `Bearer ${o.bearer}` } : {}), ...o.headers },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined,
    signal: AbortSignal.timeout(20_000)
  })
  const json = await res.json() as Json
  if (!res.ok) throw new Error(`${o.method ?? 'GET'} ${new URL(url).pathname}: HTTP ${res.status} ${JSON.stringify(json.error ?? null)}`)
  return json
}

/** Inicio de sesión en el broker simulado: devuelve la aserción firmada. */
const assertionFor = async (installationId: string): Promise<string> => {
  const transactionId = randomUUID()
  const started = await call(`${BROKER}/api/v1/transactions`, {
    method: 'POST',
    body: { transactionId, installationId, nonce: randomBytes(32).toString('base64url'), callbackSecret: randomBytes(32).toString('base64url'), callbackUrl: 'http://127.0.0.1:1/auth-broker-callback' }
  })
  const url = new URL(String(started.authorizationUrl))
  const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ state: url.searchParams.get('state') ?? '', email: `check-${installationId}@sandbox.test` }) })
  const assertion = /name="assertion" value="([^"]+)"/.exec(await res.text())?.[1]
  assert(assertion !== undefined, 'el broker simulado no devolvió la aserción')
  return assertion
}

const payWithCard = async (params: Json, card: string): Promise<string> => {
  const merchant = await call(`${wompi.apiBase}/merchants/info`, { headers: { 'x-merchant-public-key': wompi.publicKey } })
  const token = await call(`${wompi.apiBase}/tokens/cards`, { method: 'POST', bearer: wompi.publicKey, body: { number: card, cvc: '123', exp_month: '08', exp_year: '32', card_holder: 'Prueba Sandbox' } })
  const tx = await call(`${wompi.apiBase}/transactions`, {
    method: 'POST',
    bearer: wompi.publicKey,
    body: {
      acceptance_token: merchant.data.presigned_acceptance.acceptance_token,
      accept_personal_auth: merchant.data.presigned_personal_data_auth.acceptance_token,
      amount_in_cents: params['amount-in-cents'],
      currency: params.currency,
      reference: params.reference,
      signature: params['signature:integrity'],
      expiration_time: params['expiration-time'],
      customer_email: 'comprador@example.com',
      payment_method: { type: 'CARD', token: token.data.id, installments: 1 }
    }
  })
  return String(tx.data.id)
}

const main = async (): Promise<void> => {
  const installationId = randomUUID()
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const jws = (aud: string, extra: Json = {}): string => {
    const now = Math.floor(Date.now() / 1000)
    const input = `${b64({ alg: 'EdDSA', typ: 'JWT' })}.${b64({ iss: installationId, aud, jti: randomUUID(), iat: now, exp: now + 120, ...extra })}`
    return `${input}.${sign(null, Buffer.from(input), privateKey).toString('base64url')}`
  }

  const { prices } = await call(`${BILLING}/plans?product=POS`)
  const monthly = (prices as Json[]).find(p => p.interval.unit === 'MONTH' && p.interval.count === 1)
  const annual = (prices as Json[]).find(p => p.interval.count === 12)
  assert(monthly !== undefined && annual !== undefined, 'faltan los precios del POS')
  step(`catálogo POS: ${String(monthly.amountCents / 100)} mensual, ${String(annual.amountCents / 100)} anual`)

  const assertion = await assertionFor(installationId)
  const { sub } = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString()) as { sub: string }
  const { storeId } = await call(`${BILLING}/installations/enroll`, {
    method: 'POST',
    body: { assertion, installationId, devicePublicKey: publicKey.export({ type: 'spki', format: 'pem' }), deviceProof: jws('billing-enroll', { sub }), product: 'POS', store: { localStoreId: `check-${installationId.slice(0, 8)}`, name: 'Comercio de prueba' } }
  })
  const { trial } = await call(`${BILLING}/device/trial`, { method: 'POST', bearer: jws('billing'), body: {} })
  assert.equal(Math.round((Date.parse(trial.endsAt) - Date.parse(trial.startedAt)) / 86_400_000), 5)
  step('caja inscrita y prueba de 5 días activa')

  const { code } = await call(`${BILLING}/device/portal-link`, { method: 'POST', bearer: jws('billing'), body: { scope: 'PAY' } })
  const { token } = await call(`${BILLING}/auth/portal-link/exchange`, { method: 'POST', body: { code } })
  const checkout = async (): Promise<Json> => await call(`${BILLING}/owner/stores/${String(storeId)}/checkout`, { method: 'POST', bearer: token, headers: { 'idempotency-key': randomUUID() }, body: { priceId: monthly.priceId } })
  const settled = async (attemptId: string): Promise<Json> => {
    for (let i = 0; i < 30; i++) {
      const a = await call(`${BILLING}/owner/checkout-attempts/${attemptId}`, { bearer: token })
      if (!['CREATED', 'PENDING'].includes(a.status)) return a
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
    throw new Error('el intento no llegó a un estado final en 60 s')
  }

  const first = await checkout()
  const page = await fetch(first.checkout.url)
  assert.equal(page.status, 200, `la página de pago respondió ${page.status}`)
  step('Wompi abre la URL de pago')

  await payWithCard(first.checkout.params, '4111111111111111')
  const declined = await settled(first.attemptId)
  assert.equal(declined.status, 'DECLINED')
  assert.equal(declined.coverageEndsAt, null)
  step('pago rechazado: sin cobertura')

  const second = await checkout()
  assert.notEqual(second.attemptId, first.attemptId)
  assert.equal(second.obligationId, first.obligationId)
  await payWithCard(second.checkout.params, '4242424242424242')
  const approved = await settled(second.attemptId)
  assert.deepEqual([approved.status, approved.obligationStatus], ['APPROVED', 'PAID'])
  step(`reintento aprobado sobre la misma obligación: cobertura hasta ${String(approved.coverageEndsAt)}`)

  // El sondeo o el webhook repetidos no acreditan dos veces.
  await new Promise(resolve => setTimeout(resolve, 7000))
  const { receipts } = await call(`${BILLING}/owner/stores/${String(storeId)}/receipts`, { bearer: token })
  assert.equal(receipts.length, 1)
  const { claims } = await call(`${BILLING}/device/entitlement`, { bearer: jws('billing') })
  assert.deepEqual([claims.allowed, claims.mode], [true, 'ENFORCE'])
  step(`un solo recibo; permiso de la caja: ${String(claims.status)}`)
}

main().then(() => { process.stdout.write('Sandbox de Wompi verificado\n') }).catch(e => { process.stderr.write(`FALLO: ${(e as Error).message}\n`); process.exit(1) })
