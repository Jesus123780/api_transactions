import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createWompiProvider, type WompiConfig } from '../../src/modules/billing/infrastructure/payments/wompi/wompi-provider'
import { type PaymentProvider } from '../../src/modules/billing/application/ports/services'

const FIELDS = { publicKey: ['llave_publica', 'pub_test_'], privateKey: ['llave_priv', 'prv_test_'], eventsSecret: ['eventos', 'test_events_'], integritySecret: ['integridad', 'test_integrity_'] } as const

/** Llaves de PRUEBA de Wompi leídas de un archivo local. Rechaza las de producción; los errores nunca incluyen valores. */
export const readWompiSandboxConfig = (): WompiConfig => {
  const file = path.resolve(process.env.WOMPI_KEYS_FILE ?? '../front-admin-storev2/wompi_keys.md')
  if (!existsSync(file)) throw new Error(`No existe el archivo de llaves de Wompi (${file}); define WOMPI_KEYS_FILE`)
  const text = readFileSync(file, 'utf8')
  const read = ([label, prefix]: readonly [string, string]): string => {
    const value = new RegExp(`^${label}:[ \\t]*(\\S+)`, 'm').exec(text)?.[1]
    if (value === undefined || !value.startsWith(prefix)) throw new Error(`«${label}» falta o no es una llave de pruebas (${prefix}…)`)
    return value
  }
  return {
    environment: 'sandbox',
    apiBase: 'https://sandbox.wompi.co/v1',
    checkoutUrl: 'https://checkout.wompi.co/p/',
    publicKey: read(FIELDS.publicKey),
    privateKey: read(FIELDS.privateKey),
    eventsSecret: read(FIELDS.eventsSecret),
    integritySecret: read(FIELDS.integritySecret),
    timeoutMs: 15_000
  }
}

export const wompiSandboxProvider = (): PaymentProvider => createWompiProvider(readWompiSandboxConfig())
