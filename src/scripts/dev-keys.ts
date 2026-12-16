/**
 * Generates LOCAL development keys under .secrets/ (git- and docker-ignored). Never use these in
 * production: production keys are created and stored in the secret manager of the platform.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = join(process.cwd(), '.secrets')
if (existsSync(join(dir, 'entitlement-ed25519.pem'))) {
  process.stdout.write('.secrets already contains keys; delete them first to regenerate.\n')
  process.exit(0)
}
mkdirSync(dir, { recursive: true, mode: 0o700 })
const write = (name: string, data: string): void => { writeFileSync(join(dir, name), data, { mode: 0o600 }) }

const sign = generateKeyPairSync('ed25519')
write('entitlement-ed25519.pem', sign.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())

// Local stand-in for auth-broker-service: only its public key is read by the API.
const broker = generateKeyPairSync('rsa', { modulusLength: 2048 })
write('dev-broker-private.pem', broker.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
write('dev-broker-public.pem', broker.publicKey.export({ type: 'spki', format: 'pem' }).toString())

const adminToken = randomBytes(32).toString('base64url')
write('dev-admin-token.txt', `${adminToken}\n`)
const lines = [
  'ENTITLEMENT_SIGNING_KEY_PATH=.secrets/entitlement-ed25519.pem',
  'IDENTITY_BROKER_PUBLIC_KEY_PATH=.secrets/dev-broker-public.pem',
  `OWNER_SESSION_SECRET=${randomBytes(48).toString('base64url')}`,
  `ADMIN_API_TOKEN_SHA256=${createHash('sha256').update(adminToken).digest('hex')}`
]
write('dev.env', `${lines.join('\n')}\n`)
process.stdout.write('Development keys written to .secrets/ (copy .secrets/dev.env values into your local .env).\n')
