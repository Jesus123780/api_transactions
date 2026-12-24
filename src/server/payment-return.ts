import { type RequestHandler } from 'express'

/**
 * Page the provider sends the buyer back to (CHECKOUT_REDIRECT_URL). It never states a result: the query string is
 * untrusted and only the webhook or reconciliation credits a payment. Static: nothing from the request is echoed.
 */
const PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Estamos confirmando tu pago</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f5f7;color:#1f2328;display:grid;place-items:center;min-height:100vh;margin:0;padding:1rem;box-sizing:border-box}main{background:#fff;padding:2rem;border-radius:1rem;box-shadow:0 1px 4px #0002;max-width:28rem}h1{font-size:1.4rem;margin:0 0 .75rem}p{line-height:1.5;margin:0 0 .75rem}</style></head>
<body><main><h1>Estamos confirmando tu pago</h1><p>Ya puedes cerrar esta página y volver a la caja. El resultado aparece allí, normalmente en menos de un minuto.</p><p>Si el pago fue aprobado y tu plan no se activa, no pagues de nuevo: guarda el comprobante y contacta a soporte.</p></main></body></html>`

export const paymentReturnPage: RequestHandler = (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.type('html').send(PAGE)
}
